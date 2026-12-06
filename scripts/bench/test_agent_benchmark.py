import json
import unittest
from pathlib import Path
import shutil
import tempfile
from agent_benchmark_measure import measure
from agent_benchmark_local import publish_snapshots
from agent_benchmark_migration import prepare_migration
from agent_benchmark_queries import CANDIDATES, write_variants, endpoint_inventory, LIFETIME
from agent_benchmark_measure import output_hash, summarize
from agent_benchmark_evidence import boundary_evidence


class MeasurementTests(unittest.TestCase):
    def test_ranked_results_preserve_order(self):
        rows = [{"rank": 1, "cost": 0.5}, {"rank": 2, "cost": 0.25}]
        self.assertNotEqual(
            output_hash("agent_sessions_browser", rows),
            output_hash("agent_sessions_browser", rows[::-1]),
        )
        self.assertEqual(
            output_hash("agent_priced_usage", rows),
            output_hash("agent_priced_usage", rows[::-1]),
        )
        self.assertNotEqual(
            output_hash("agent_priced_usage", rows),
            output_hash("agent_priced_usage", rows + rows[:1]),
        )

    def test_parity_compares_values_without_float_tolerance(self):
        self.assertNotEqual(
            output_hash("agent_usage_summary", [{"cost": 0.123456}]),
            output_hash("agent_usage_summary", [{"cost": 0.123457}]),
        )
        self.assertEqual(
            output_hash("agent_usage_summary", [{"a": 1, "b": 2}]),
            output_hash("agent_usage_summary", [{"b": 2, "a": 1}]),
        )

    def test_ten_run_tail_is_maximum_and_even_median_is_average(self):
        samples = [
            {"wall_ms": n, "db_ms": n / 2, "rows_read": 100 - n, "bytes_read": 1000 + n}
            for n in range(1, 11)
        ]
        result = summarize(samples)
        self.assertEqual(
            result,
            {
                "median_ms": 5.5,
                "p95_ms": 10,
                "median_db_ms": 2.75,
                "rows_read": 99,
                "bytes_read": 1010,
            },
        )


class RunnerContractTests(unittest.TestCase):
    def test_copy_chunks_publish_one_manifest_after_every_job(self):
        root = Path(__file__).resolve().parents[2]
        days = [f"2026-10-{day:02d}" for day in range(1, 32)] + ["2026-11-01"]

        class Client:
            def __init__(self):
                self.events = []

            def query(self, sql):
                return {"data": [{"OrgId": "benchmark-org", "days": days}]}

            def pipe_run(self, pipe, kind, params, mode):
                self.events.append(("start", params))
                return {"job": {"job_id": pipe}}

            def wait_for_job(self, job_id, **_):
                self.events.append(("finish", job_id))

            def _req(self, path, method, data, headers):
                self.events.append(("manifest", json.loads(data)))
                return {"successful_rows": 1}

        client = Client()
        jobs = publish_snapshots(client, root)
        self.assertEqual(
            [(job["days"], job["copy_attempt"]) for job in jobs],
            [(31, 16)] * 9 + [(1, 17)] * 9,
        )
        self.assertEqual(
            [event[0] for event in client.events], ["start", "finish"] * 18 + ["manifest"]
        )
        manifest = client.events[-1][1]
        self.assertEqual(manifest["SnapshotDays"], days)
        self.assertEqual(manifest["SnapshotGeneration"], 1)

    def test_no_deployable_benchmark_resources_at_any_depth(self):
        bench = Path(__file__).resolve().parent
        resources = list(bench.rglob("*.pipe")) + list(bench.rglob("*.datasource"))
        self.assertEqual(
            resources, [], "Generate Tinybird resources in a temporary project"
        )
        with self.assertRaises(ValueError):
            write_variants(bench.parents[1], bench.parents[1], [])

    def test_last_reader_migration_preserves_lifetime_pipes(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as private:
            shadow = Path(private) / "shadow"
            migrated = Path(private) / "migrated"
            write_variants(root, shadow, CANDIDATES)
            shutil.copy(root / "tinybird.config.json", shadow)
            targets = prepare_migration(root, migrated, shadow)

            expected_retained = {
                "agent_session_summaries_snapshots",
                "agent_session_signals_snapshots",
                "agent_session_file_signals_snapshots",
            }
            self.assertEqual(len(targets), 9)
            for name, target in targets.items():
                self.assertTrue(target["readers_before"], name)
                retained = name in expected_retained
                self.assertEqual(bool(target["readers_after"]), retained, name)
                self.assertEqual(
                    (migrated / "datasources" / f"{name}.datasource").exists(), retained
                )
                self.assertEqual((migrated / "copies" / f"repair_{name}.pipe").exists(), retained)
            self.assertEqual(
                targets["agent_usage_hourly_snapshots"]["readers_before"],
                ["agent_priced_coverage", "agent_usage_breakdown", "agent_usage_summary", "agent_usage_timeseries"],
            )
            for endpoint in LIFETIME:
                relative = Path("pipes") / f"{endpoint}.pipe"
                self.assertEqual((root / relative).read_bytes(), (migrated / relative).read_bytes())

    def test_shadow_queries_keep_org_and_day_bounds_on_final(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as private:
            shadow = Path(private)
            write_variants(root, shadow, CANDIDATES)
            for endpoint in CANDIDATES:
                source_pipes = list((shadow / "pipes").glob(f"bench_direct_{endpoint}_*.pipe"))
                self.assertTrue(source_pipes, endpoint)
                for pipe in source_pipes:
                    sql = pipe.read_text()
                    self.assertIn(" FINAL", sql)
                    self.assertIn("OrgId = {{ String(org_id, '') }}", sql)
                    self.assertIn("toDate(EventAt) >= greatest(", sql)
                    self.assertIn("addYears(today(), -1)", sql)
                    self.assertIn("toDate(EventAt) <= least(", sql)
            repo_directory = shadow / "pipes/bench_direct_agent_repo_directory_repositories.pipe"
            self.assertIn("toDate(EventAt) <= least(today(), today())", repo_directory.read_text())

    def test_future_facts_fail_before_measurement(self):
        class Client:
            def rows(self, sql):
                return [{"end_day_rows": 1, "after_end_rows": 1, "future_rows": 1}]

        with self.assertRaisesRegex(RuntimeError, "future events"):
            boundary_evidence(
                Client(),
                {"agent_message_fact_versions": "synthetic_messages"},
                1791598920000,
            )

    def test_missing_end_day_facts_fail_before_measurement(self):
        class Client:
            def rows(self, sql):
                return [{"end_day_rows": 0, "after_end_rows": 0, "future_rows": 0}]

        with self.assertRaisesRegex(RuntimeError, "missing end-day facts"):
            boundary_evidence(
                Client(),
                {"agent_message_fact_versions": "synthetic_messages"},
                1791598920000,
            )

    def test_inventory_and_all_parameter_sets_are_measured(self):
        root = Path(__file__).resolve().parents[2]
        endpoints = endpoint_inventory(root)
        self.assertEqual(len(endpoints), 18)
        self.assertEqual(len(LIFETIME), 6)
        self.assertTrue(
            {"agent_file_attention_top_files", "agent_file_attention_top_directories"}
            <= LIFETIME
        )

        class Client:
            def pipe_data(self, path, params):
                return {
                    "statistics": {"elapsed": 0.01, "rows_read": 10, "bytes_read": 100},
                    "data": [{"synthetic_cost": 1}],
                }

        with tempfile.TemporaryDirectory() as private:
            records = measure(
                Client(), endpoints, 1791598920000, 10, Path(private) / "out.json"
            )
        self.assertEqual(len(records), 54)
        self.assertEqual(
            {(r["days"], r["retention_days"]) for r in records},
            {(7, 7), (7, 30), (30, 30)},
        )
        for record in records:
            self.assertTrue(record["passed"])
            self.assertEqual(len(record["samples"]["direct"]), 10)
            self.assertEqual(
                record["parity_examples"]["current"], [{"synthetic_cost": 1}]
            )
            self.assertEqual("two_stage" in record, record["endpoint"] in LIFETIME)


if __name__ == "__main__":
    unittest.main()

"""Concurrent Tinybird dev reads through the sandbox credential gateway."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import tempfile
import time

from agent_benchmark_measure import output_hash, summarize
from agent_benchmark_queries import CANDIDATES, write_variants

SUMMARY = CANDIDATES[0]
CLOUD_ORGS = ("benchmark-org", "benchmark-org-2", "benchmark-org-3", "benchmark-org-4")
CLOUD_WINDOWS = ("7/7", "7/30", "30/30")


def direct_summary_sql(root, params):
    from tinybird.datafile.parse_pipe import parse_pipe
    from tinybird.sql_template import render_sql_template

    def render(pipe):
        nodes = parse_pipe(str(pipe)).datafile.nodes
        if len(nodes) != 1:
            raise ValueError(f"Expected a single node in {pipe.name}")
        return render_sql_template(nodes[0]["sql"].strip().removeprefix("%"), params)[0]

    with tempfile.TemporaryDirectory(prefix="snapshot-cloud-") as folder:
        project = Path(folder)
        write_variants(root, project, [SUMMARY])
        name = f"bench_direct_{SUMMARY}"
        source = name + "_usage_hourly"
        endpoint_sql = render(project / "pipes" / f"{name}.pipe")
        source_sql = render(project / "pipes" / f"{source}.pipe")
        return endpoint_sql.replace(f"FROM {source}", f"FROM ({source_sql})")


def read(path, params, sql=None):
    command = ["sbx-tinybird", "dev"]
    if sql is None:
        command += ["endpoint", "data", path, "--format", "json"]
        command += [part for key, val in params.items() for part in (f"--{key}", val)]
    else:
        command += ["--output", "json", "sql", "--rows-limit", "1"]
    started = time.perf_counter()
    completed = subprocess.run(
        command, input=sql or "", capture_output=True, text=True, timeout=30, check=False
    )
    if completed.returncode:
        raise RuntimeError(f"Tinybird dev {path} command exited {completed.returncode}")
    response = json.loads(completed.stdout)
    stats = response["statistics"]
    return response, {
        "wall_ms": (time.perf_counter() - started) * 1000,
        "db_ms": stats["elapsed"] * 1000,
        "rows_read": stats["rows_read"],
        "bytes_read": stats["bytes_read"],
    }


def measure_cloud(root, output, runs, workers, shadow_endpoints, org, window):
    days, retention = (int(part) for part in window.split("/"))
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    end_ms = int(end.timestamp() * 1000)
    params = {
        "org_id": org,
        "start_time_ms": str(end_ms - days * 86_400_000),
        "end_time_ms": str(end_ms),
        "retention_days": str(retention),
    }
    direct_sql = None if shadow_endpoints else direct_summary_sql(root, params)
    calls = [(endpoint, endpoint, None) for endpoint in CANDIDATES]
    if shadow_endpoints:
        calls += [(endpoint, f"bench_direct_{endpoint}", None) for endpoint in CANDIDATES]
    else:
        calls.append((SUMMARY, f"bench_direct_{SUMMARY}", direct_sql))
    samples = {path: [] for _, path, _ in calls}
    outputs = {path: [] for _, path, _ in calls}
    source_messages = 0
    with ThreadPoolExecutor(max_workers=workers) as executor:
        for i in range(runs + 1):
            ordered = calls if i % 2 == 0 else reversed(calls)
            futures = [
                (endpoint, path, executor.submit(read, path, params, sql))
                for endpoint, path, sql in ordered
            ]
            for endpoint, path, future in futures:
                response, stats = future.result()
                if path == SUMMARY:
                    source_messages = max(
                        source_messages, int(response["data"][0]["message_count"])
                    )
                if i:
                    samples[path].append(stats)
                    outputs[path].append(
                        {
                            "rows": len(response["data"]),
                            "hash": output_hash(endpoint, response["data"]),
                            "columns": response["meta"],
                        }
                    )

    records = {}
    for endpoint, path, sql in calls:
        stats = summarize(samples[path])
        stable = all(row == outputs[path][0] for row in outputs[path])
        baseline_bytes = max(row["bytes_read"] for row in samples[endpoint])
        records[path] = {
            "transport": "tb sql" if sql else "endpoint data",
            "stats": stats,
            "samples": samples[path],
            "outputs": outputs[path],
            "stable": stable,
            "exact_parity": (
                None if path == endpoint else stable and outputs[path] == outputs[endpoint]
            ),
            "within_budget": (
                stats["median_ms"] <= 1000
                and stats["p95_ms"] <= 2000
                and stats["bytes_read"] <= baseline_bytes * 3
            ),
        }
    evidence = {
        "params": params,
        "workers": workers,
        "runs": runs,
        "published_summary_message_count": source_messages,
        "paired_endpoint_reads": shadow_endpoints,
        "records": records,
    }
    output.write_text(json.dumps(evidence, indent=2) + "\n")

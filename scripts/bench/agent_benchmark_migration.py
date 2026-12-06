"""Verify that removing a snapshot's last reader leaves a working Tinybird project."""

import hashlib
import json
from pathlib import Path
import re
import shutil

from agent_benchmark_measure import output_hash
from agent_benchmark_queries import CANDIDATES, LIFETIME, snapshot_copies


def snapshot_readers(project: Path, published: str) -> list[str]:
    target = published.removesuffix("_published") + "_snapshots"
    return sorted(
        pipe.stem
        for pipe in project.rglob("*.pipe")
        if pipe.stem != published
        and re.search(
            rf"\b(?:FROM|JOIN)\s+`?(?:{published}|{target})\b",
            pipe.read_text(),
            re.I,
        )
    )


def prepare_migration(root: Path, project: Path, shadow: Path) -> dict:
    """Build a disposable project with the shadow SQL at the existing endpoint names."""
    if project.exists() or project.resolve().is_relative_to(root.resolve()):
        raise ValueError("Migration needs a new disposable project outside the repository")
    copies = snapshot_copies(root)
    for folder in ("datasources", "pipes", "copies"):
        shutil.copytree(root / folder, project / folder)
    shutil.copy(shadow / "tinybird.config.json", project)

    materializations = {
        name: snapshot_readers(root / "materializations", name) for name in copies
    }
    before = {
        name: sorted(snapshot_readers(project, name) + materializations[name])
        for name in copies
    }
    for name in CANDIDATES:
        pipe = shadow / "pipes" / f"bench_direct_{name}.pipe"
        shutil.copyfile(pipe, project / "pipes" / f"{name}.pipe")
        for node in pipe.parent.glob(f"{pipe.stem}_*.pipe"):
            shutil.copy(node, project / "pipes")

    targets = {}
    reconciliation = project / "pipes/agent_snapshot_copy_intent_jobs.pipe"
    reconcile_sql = reconciliation.read_text()
    for published, copy in copies.items():
        after = sorted(snapshot_readers(project, published) + materializations[published])
        datasource = copy.stem.removeprefix("repair_")
        targets[datasource] = {"readers_before": before[published], "readers_after": after}
        if not after:
            (project / "pipes" / f"{published}.pipe").unlink()
            (project / "datasources" / f"{datasource}.datasource").unlink()
            (project / "copies" / copy.name).unlink()
    allowed = re.search(
        r"        \[\n(.*?)        \] AS allowed_targets", reconcile_sql, re.S
    )
    if not allowed or set(re.findall(r"'(\w+)'", allowed[1])) != targets.keys():
        raise ValueError("Copy reconciliation targets differ from the snapshot inventory")
    retained = ",\n".join(
        f"            '{name}'"
        for name, target in targets.items()
        if target["readers_after"]
    )
    reconciliation.write_text(reconcile_sql.replace(allowed[1], retained + "\n"))
    return targets


def stable_result(endpoint, response):
    return {
        "rows": len(response["data"]),
        "data_sha256": output_hash(endpoint, response["data"]),
        "output_columns": response["meta"],
    }


def candidate_probes(end_ms):
    day = 86_400_000
    repo = "benchmark-repo-0-" + hashlib.sha256(b"0").hexdigest()
    base = dict(
        org_id="benchmark-org",
        start_time_ms=str(end_ms - 7 * day),
        end_time_ms=str(end_ms),
        retention_days="30",
    )
    filters = {
        "agent_usage_summary": dict(
            sources="claude", models="claude-sonnet-4-5", repos=repo
        ),
        "agent_usage_breakdown": dict(dimension="model", sources="claude", limit="4"),
        "agent_usage_timeseries": dict(
            granularity="day", timezone="America/Los_Angeles", group_by="model", repos=repo
        ),
        "agent_priced_coverage": dict(source="claude", repo_fingerprint=repo),
        "agent_repo_directory": dict(repos=repo, limit="1", offset="0"),
        "agent_context_health": dict(dimension="source", sources="claude", limit="5"),
        "agent_failure_leaderboard": dict(
            sources="claude", repo_fingerprint=repo, limit="5"
        ),
        "agent_tool_period_delta": dict(sources="claude", repo_fingerprint=repo, limit="5"),
        "agent_notable_changes": dict(dimension="repo", repos=repo, limit="5"),
    }
    for endpoint in CANDIDATES:
        yield endpoint, "7/30", base
        yield endpoint, "filters", base | filters[endpoint]
        yield endpoint, "smaller_org", base | {"org_id": "benchmark-org-2"}
    yield "agent_usage_timeseries", "daily_rollup", base | {
        "start_time_ms": str(end_ms - 45 * day),
        "group_by": "source",
    }
    yield "agent_usage_summary", "reversed", base | {
        "start_time_ms": base["end_time_ms"],
        "end_time_ms": base["start_time_ms"],
    }
    yield "agent_repo_directory", "newer_activity_outside_window", base | {
        "end_time_ms": str(end_ms - day),
        "repos": repo,
    }
    for endpoint in sorted(LIFETIME):
        yield endpoint, "lifetime", base | {"repo_fingerprint": repo}


def verify_migration(client, rebuild, root, project, end_ms, output):
    probes = list(candidate_probes(end_ms))
    before = []
    for endpoint, _, params in probes:
        published = stable_result(endpoint, client.pipe_data(endpoint, params=params))
        direct = None
        if endpoint in CANDIDATES:
            direct = stable_result(
                endpoint, client.pipe_data(f"bench_direct_{endpoint}", params=params)
            )
        before.append((published, direct))

    migrated = project.with_name("migrated-project")
    targets = prepare_migration(root, migrated, project)
    rebuild(migrated)
    remaining = {table["name"] for table in client.datasources()}
    remaining_pipes = {pipe["name"] for pipe in client.pipes()}
    for target, evidence in targets.items():
        published = target.removesuffix("_snapshots") + "_published"
        evidence["present_after_build"] = {
            "datasource": target in remaining,
            "published_pipe": published in remaining_pipes,
            "copy_pipe": f"repair_{target}" in remaining_pipes,
        }

    records = []
    for (endpoint, case, params), (published, direct) in zip(probes, before, strict=True):
        after = stable_result(endpoint, client.pipe_data(endpoint, params=params))
        records.append(
            {
                "endpoint": endpoint,
                "case": case,
                "current": published,
                "direct": direct,
                "after": after,
                "published_parity": published == after,
                "shadow_parity": None if direct is None else direct == after,
            }
        )
    evidence = {"targets": targets, "records": records}
    output.write_text(json.dumps(evidence, indent=2) + "\n")
    if any(
        bool(target["readers_after"]) != present
        for target in targets.values()
        for present in target["present_after_build"].values()
    ):
        raise RuntimeError("Migration project has unexpected snapshot resources")
    if any(
        not result["published_parity"] or result["shadow_parity"] is False
        for result in records
    ):
        raise RuntimeError("Migration parity failed; see the comparison artifact")

#!/usr/bin/env python3
"""Shared PreToolUse guard for Claude Code and Codex hooks.

Exits 0 to allow and 2 (with a concise stderr reason) to deny.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sys
from pathlib import PurePosixPath

SEGMENT_SPLIT_RE = re.compile(r"\s*(?:&&|\|\||;|\||\n)\s*")
ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
NON_DEPLOY_COMMANDS = {"git", "rg", "grep", "egrep", "fgrep", "ag"}

CONVEX_DEPLOY_RE = re.compile(r"\bconvex(?:@[^\s]+)?\s+deploy\b")
CONVEX_PROD_ENV_MUTATION_RE = re.compile(
    r"\bconvex(?:@[^\s]+)?\s+env\s+(?:set|remove)\b"
)
PROD_FLAG_RE = re.compile(r"(?:^|\s)--prod(?:\s|$)")
DEPLOY_PROD_SCRIPT_RE = re.compile(r"\bdeploy:prod\b")
WRANGLER_OR_OPENNEXT_RE = re.compile(r"\b(?:wrangler|opennextjs-cloudflare)\b")
WRANGLER_SECRET_MUTATION_RE = re.compile(r"\bwrangler\b.*\bsecret\s+(?:put|bulk|delete)\b")
DEPLOY_SUBCOMMAND_RE = re.compile(r"\bdeploy\b")
ENV_PRODUCTION_RE = re.compile(r"(?:^|\s)(?:--env|-e)(?:=|\s+)production(?:\s|$)")
ENV_NON_PROD_WEB_RE = re.compile(
    r"(?:^|\s)(?:--env|-e)(?:=|\s+)(?:development|preview|verify)(?:\s|$)"
)
ANY_ENV_FLAG_RE = re.compile(r"(?:^|\s)(?:--env|-e)(?:=|\s+)\S+")
OPENNEXT_RE = re.compile(r"\bopennextjs-cloudflare\b")
WEB_DIR_RE = re.compile(r"(?:^|[/\s'\"=])apps/web(?:[/\s'\"]|$)")

LOCKFILES = {
    "bun.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
}
EXACT_SECRET_FILENAMES = {
    ".credentials",
    ".netrc",
    ".npmrc",
    ".tinyb",
    "aws_credentials",
    "credentials.json",
    "google-credentials.json",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "id_rsa",
}
SECRET_EXTENSIONS = (".pem", ".p12", ".pfx", ".key")
SAFE_TEMPLATE_SUFFIXES = (".example", ".sample", ".template")
SENSITIVE_DIRS = {".ssh", ".aws", ".azure"}


def _tokenize(segment: str) -> list[str]:
    try:
        return shlex.split(segment)
    except ValueError:
        return segment.split()


def _first_executable(tokens: list[str]) -> str | None:
    for token in tokens:
        if token in {"env", "command", "builtin", "time", "nohup"}:
            continue
        if ENV_ASSIGN_RE.match(token):
            continue
        return os.path.basename(token)
    return None


def _update_cwd(current_dir: str, tokens: list[str]) -> str:
    if len(tokens) < 2 or os.path.basename(tokens[0]) != "cd":
        return current_dir
    target = tokens[1]
    if target == "-":
        return current_dir
    return os.path.normpath(os.path.join(current_dir, target)).replace("\\", "/")


def check_bash_command(command: str, cwd: str | None = None) -> str | None:
    """Return a denial reason if command attempts a manual production deploy, else None."""
    lowered = command.lower()
    segments = [seg.strip() for seg in SEGMENT_SPLIT_RE.split(lowered) if seg.strip()]
    current_dir = (cwd or "").replace("\\", "/").rstrip("/")

    for segment in segments:
        tokens = _tokenize(segment)
        exe = _first_executable(tokens)
        if exe == "cd":
            current_dir = _update_cwd(current_dir, tokens)
            continue
        if exe in NON_DEPLOY_COMMANDS:
            continue

        if CONVEX_DEPLOY_RE.search(segment):
            return (
                "Blocked: manual production Convex deploy (`convex deploy`). "
                "Production deploys require explicit approval and run via GitHub Actions "
                "on merge to main; use `bunx convex dev --once` for dev."
            )

        if CONVEX_PROD_ENV_MUTATION_RE.search(segment) and PROD_FLAG_RE.search(segment):
            return (
                "Blocked: production Convex env mutation (`--prod`). "
                "Production environment mutations require explicit approval."
            )

        if WRANGLER_SECRET_MUTATION_RE.search(segment) and ENV_PRODUCTION_RE.search(segment):
            return (
                "Blocked: production Wrangler secret mutation (`--env production`). "
                "Production secret changes require explicit approval."
            )

        if DEPLOY_PROD_SCRIPT_RE.search(segment):
            return (
                "Blocked: manual production deploy (`deploy:prod`). "
                "Production deploys require explicit approval and run via GitHub Actions "
                "on merge to main; use `bun run deploy:dev` for dev."
            )

        if WRANGLER_OR_OPENNEXT_RE.search(segment) and DEPLOY_SUBCOMMAND_RE.search(segment):
            if ENV_PRODUCTION_RE.search(segment):
                return (
                    "Blocked: manual production Worker deploy (`--env production`). "
                    "Production deploys require explicit approval and run via GitHub Actions "
                    "on merge to main; use `bun run deploy:dev` for dev."
                )

            if OPENNEXT_RE.search(segment) and not ENV_NON_PROD_WEB_RE.search(segment):
                return (
                    "Blocked: unflagged `opennextjs-cloudflare deploy` targets production "
                    "(`trace-flow-web` in apps/web/wrangler.jsonc). Pass `--env development` "
                    "or run `bun run deploy:dev` for dev."
                )

            segment_targets_web = current_dir.endswith("/apps/web") or bool(
                WEB_DIR_RE.search(segment)
            )
            if segment_targets_web and not ANY_ENV_FLAG_RE.search(segment):
                return (
                    "Blocked: unflagged `wrangler deploy` for `apps/web` targets production "
                    "(`trace-flow-web`). Pass `--env development` or run `bun run deploy:dev`."
                )

    return None


def check_file_path(file_path: str) -> str | None:
    """Return a denial reason if file_path targets a lockfile, .git internals, or secrets."""
    normalized = file_path.strip().replace("\\", "/")
    if not normalized:
        return None

    path = PurePosixPath(normalized.lower())
    parts = [part for part in path.parts if part not in {"", "/"}]
    name = path.name

    if name in LOCKFILES:
        return (
            f"Blocked: direct access to lockfile `{name}`. "
            "Use `bun install` to manage lockfiles instead of reading or editing them directly."
        )

    if ".git" in parts:
        return (
            f"Blocked: direct access to `.git` internals (`{file_path}`). "
            "Use `git` commands instead."
        )

    for idx, part in enumerate(parts[:-1]):
        if part in SENSITIVE_DIRS:
            return (
                f"Blocked: access to credential directory `{part}/` (`{file_path}`) "
                "is denied to keep secrets out of model context."
            )
        if part == ".config" and idx + 1 < len(parts) - 1 and parts[idx + 1] == "gcloud":
            return (
                f"Blocked: access to gcloud credentials (`{file_path}`) "
                "is denied to keep secrets out of model context."
            )

    if name.endswith(SAFE_TEMPLATE_SUFFIXES):
        return None

    is_dotenv = name == ".env" or name.startswith(".env.")
    is_dev_vars = name == ".dev.vars" or name.startswith(".dev.vars.")
    is_secret_file = (
        is_dotenv
        or is_dev_vars
        or name in EXACT_SECRET_FILENAMES
        or name.endswith(SECRET_EXTENSIONS)
    )
    if is_secret_file:
        return (
            f"Blocked: access to secret/credential file `{file_path}` is denied "
            "to keep credentials out of model context."
        )

    return None


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in {"bash", "file"}:
        sys.stderr.write("Usage: hook_guard.py <bash|file>\n")
        return 1

    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError:
        return 0

    if not isinstance(payload, dict):
        return 0

    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        return 0

    if argv[1] == "bash":
        command = str(tool_input.get("command") or "")
        reason = check_bash_command(command, cwd=os.getcwd())
    else:
        file_path = str(tool_input.get("file_path") or "")
        reason = check_file_path(file_path)

    if reason:
        sys.stderr.write(f"{reason}\n")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

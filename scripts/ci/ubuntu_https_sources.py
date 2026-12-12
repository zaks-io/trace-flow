#!/usr/bin/env python3
"""Upgrade official Ubuntu APT source URLs to HTTPS without changing mirrors."""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Literal
from urllib.parse import urlsplit

SourceKind = Literal["list", "sources", "mirror"]

URL_PATTERN = re.compile(r"\bhttps?://[^\s#]+", re.IGNORECASE)
MIRROR_FILE_PATTERN = re.compile(r"\bmirror\+file:([^\s#]+)", re.IGNORECASE)
BLACKSMITH_MIRRORS = "blacksmith-ubuntu-mirrors.txt"
KNOWN_MIRROR_FILES = (
    BLACKSMITH_MIRRORS,
    "apt-mirrors.txt",
)


@dataclass(frozen=True)
class UpgradeResult:
    files_changed: int
    replacements: int
    official_uris: int


def is_official_ubuntu_host(host: str) -> bool:
    normalized = host.lower()
    return normalized in {
        "archive.ubuntu.com",
        "security.ubuntu.com",
        "ports.ubuntu.com",
    } or normalized.endswith(".archive.ubuntu.com")


def classify_source_lines(text: str, kind: SourceKind) -> list[tuple[str, bool]]:
    classified: list[tuple[str, bool]] = []
    in_uris_field = False
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        if kind == "list":
            eligible = re.match(r"deb(?:-src)?\s", stripped) is not None
        elif kind == "sources":
            if not line.strip():
                in_uris_field = False
                eligible = False
            elif line[:1].isspace():
                eligible = in_uris_field
            elif re.match(r"[A-Za-z][A-Za-z0-9-]*:", line):
                in_uris_field = line.lower().startswith("uris:")
                eligible = in_uris_field
            else:
                eligible = False
        else:
            eligible = bool(stripped) and not stripped.startswith("#")
        classified.append((line, eligible))
    return classified


def upgrade_source_text(text: str, kind: SourceKind) -> tuple[str, int, int]:
    replacements = 0
    official_uris = 0

    def upgrade_url(match: re.Match[str]) -> str:
        nonlocal replacements, official_uris
        uri = match.group(0)
        try:
            parsed = urlsplit(uri)
            hostname = parsed.hostname
            port = parsed.port
        except ValueError:
            raise RuntimeError("invalid APT source authority") from None
        if not hostname or not is_official_ubuntu_host(hostname):
            return uri
        if parsed.username is not None or parsed.password is not None or port is not None:
            raise RuntimeError("unsupported official Ubuntu source authority")
        official_uris += 1
        if parsed.scheme.lower() == "http":
            replacements += 1
            return "https://" + uri[7:]
        return uri

    def upgrade_active_line(line: str) -> str:
        active, marker, comment = line.partition("#")
        return URL_PATTERN.sub(upgrade_url, active) + marker + comment

    upgraded_lines: list[str] = []
    for line, eligible in classify_source_lines(text, kind):
        upgraded_lines.append(upgrade_active_line(line) if eligible else line)
    return "".join(upgraded_lines), replacements, official_uris


def _missing_mirror_message(rel_name: str) -> str:
    if rel_name == BLACKSMITH_MIRRORS:
        return "referenced Blacksmith Ubuntu mirror configuration is missing"
    return f"referenced Ubuntu APT mirror configuration is missing: {rel_name}"


def _resolve_apt_mirror_target(raw_target: str, apt_root: Path) -> tuple[Path, str] | None:
    if raw_target.startswith("///"):
        normalized = raw_target[2:]
    elif raw_target.startswith("//"):
        raise RuntimeError("unsupported Ubuntu mirror path")
    else:
        normalized = raw_target
    if normalized == "/etc/apt":
        raise RuntimeError("unsupported Ubuntu mirror path")
    if not normalized.startswith("/etc/apt/"):
        return None
    relative_str = normalized.removeprefix("/etc/apt/")
    rel = Path(relative_str)
    if not relative_str or rel.is_absolute() or ".." in rel.parts or "\\" in relative_str:
        raise RuntimeError("unsupported Ubuntu mirror path")
    return apt_root / rel, rel.as_posix()


def discover_source_files(apt_root: Path) -> list[tuple[Path, SourceKind]]:
    files: list[tuple[Path, SourceKind]] = []
    traditional = apt_root / "sources.list"
    if traditional.is_file():
        files.append((traditional, "list"))
    source_directory = apt_root / "sources.list.d"
    if source_directory.is_dir():
        files.extend((path, "list") for path in sorted(source_directory.glob("*.list")))
        files.extend((path, "sources") for path in sorted(source_directory.glob("*.sources")))

    apt_root_resolved = apt_root.resolve()
    seen_mirrors: set[Path] = set()

    def add_mirror(candidate: Path, rel_name: str, *, required: bool) -> None:
        if candidate.exists() or candidate.is_symlink():
            resolved = candidate.resolve()
            if not resolved.is_relative_to(apt_root_resolved):
                raise RuntimeError("unsupported Ubuntu mirror path")
            if not candidate.is_file():
                if required:
                    raise RuntimeError(_missing_mirror_message(rel_name))
                return
            if resolved not in seen_mirrors:
                seen_mirrors.add(resolved)
                files.append((candidate, "mirror"))
        elif required:
            raise RuntimeError(_missing_mirror_message(rel_name))

    # Inspect eligible source lines for mirror+file:/etc/apt/... references used by
    # both GitHub-hosted runners (/etc/apt/apt-mirrors.txt) and Blacksmith runners.
    for path, kind in list(files):
        if kind not in {"list", "sources"}:
            continue
        text = path.read_text(encoding="utf-8")
        for line, eligible in classify_source_lines(text, kind):
            if not eligible:
                continue
            active = line.partition("#")[0]
            for match in MIRROR_FILE_PATTERN.finditer(active):
                resolved_target = _resolve_apt_mirror_target(match.group(1), apt_root)
                if resolved_target is None:
                    continue
                candidate, rel_name = resolved_target
                add_mirror(candidate, rel_name, required=True)

    for mirror_name in KNOWN_MIRROR_FILES:
        add_mirror(apt_root / mirror_name, mirror_name, required=False)

    return files


def upgrade_source_files(files: Iterable[tuple[Path, SourceKind]]) -> UpgradeResult:
    prepared: list[tuple[Path, SourceKind, str, str]] = []
    replacements = 0
    official_uris = 0
    for path, kind in files:
        original = path.read_bytes().decode("utf-8")
        upgraded, file_replacements, file_official_uris = upgrade_source_text(original, kind)
        prepared.append((path, kind, original, upgraded))
        replacements += file_replacements
        official_uris += file_official_uris
    if not prepared:
        raise RuntimeError("Ubuntu APT source configuration is missing")
    if official_uris == 0:
        raise RuntimeError("Ubuntu APT source configuration has no recognized official source")

    files_changed = 0
    for path, kind, original, upgraded in prepared:
        if upgraded == original:
            continue
        path.write_bytes(upgraded.encode("utf-8"))
        if path.read_bytes().decode("utf-8") != upgraded:
            raise RuntimeError(f"Ubuntu APT source update did not persist: {path}")
        _, remaining_replacements, _ = upgrade_source_text(upgraded, kind)
        if remaining_replacements:
            raise RuntimeError(f"Ubuntu APT source update was incomplete: {path}")
        files_changed += 1
    return UpgradeResult(files_changed, replacements, official_uris)


def main() -> int:
    if len(sys.argv) != 1:
        raise RuntimeError("ubuntu_https_sources.py accepts no arguments")
    result = upgrade_source_files(discover_source_files(Path("/etc/apt")))
    print(
        f"Ubuntu APT HTTPS sources verified: {result.official_uris} official URIs, "
        f"{result.replacements} upgraded across {result.files_changed} files"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

from __future__ import annotations

import json
import os
import re
import subprocess
from collections.abc import Sequence
from pathlib import Path

from stay_watch.publication import journal_path
from stay_watch.redaction import term_pattern

SKIP_DIRS = {".git", "__pycache__", ".pytest_cache", ".venv", "node_modules"}
TEXT_FILES = {".html", ".css", ".js", ".cjs", ".json", ".webmanifest", ".md", ".txt", ".py", ".yml", ".sh"}


class PublicFilesError(Exception):
    pass


def check_public(root: Path, terms: Sequence[str]) -> list[str]:
    root = root.resolve()
    if journal_path(root / "docs" / "data").exists():
        return ["incomplete scan publication, recovery required"]
    pattern = term_pattern(terms)
    if pattern is None:
        return ["no hotel terms configured"]
    findings: list[str] = []
    try:
        paths = _files(root)
    except OSError:
        return ["could not enumerate public files"]
    for path in paths:
        findings.extend(_scan_file(path, root, pattern))
    return findings


def check_tree(root: Path, terms: Sequence[str]) -> list[str]:
    """Scan one directory tree. Used on the docs that were just written."""
    root = Path(root)
    pattern = term_pattern(terms)
    if pattern is None:
        return ["no hotel terms configured"]
    if not root.is_dir():
        return []
    findings: list[str] = []
    try:
        paths = _walk(root)
    except OSError:
        return ["could not enumerate public files"]
    for path in paths:
        findings.extend(_scan_file(path, root, pattern))
    return findings


def _scan_file(path: Path, root: Path, pattern) -> list[str]:
    try:
        text = _read(path)
    except OSError:
        return [f"{path.relative_to(root).as_posix()}: could not read public file"]
    if text is None:
        if path.suffix.lower() in TEXT_FILES:
            return [f"{path.relative_to(root).as_posix()}: could not read public text"]
        return []
    match = pattern.search(text)
    if not match and path.suffix.lower() in (".json", ".webmanifest") and "\\" in text:
        # Inspect escaped keys and values as the dashboard will read them.
        for token in re.finditer(r'"(?:[^"\\\r\n]|\\.)*"', text):
            if "\\" not in token.group():
                continue
            try:
                decoded = json.loads(token.group())
            except json.JSONDecodeError:
                continue
            if pattern.search(decoded):
                match = token
                break
    if not match:
        return []
    number = text.count("\n", 0, match.start()) + 1
    return [f"{path.relative_to(root).as_posix()}:{number}: hotel term found"]


def _files(root: Path) -> list[Path]:
    found: dict[Path, None] = {}
    docs = root / "docs"
    if docs.is_dir():
        for path in _walk(docs):
            found[path.resolve()] = None
    tracked = _git_tracked(root)
    if tracked is None:
        for path in _walk(root):
            found[path.resolve()] = None
    else:
        for path in tracked:
            if path.is_file():
                found[path.resolve()] = None
    return [path for path in found]


def _walk(root: Path) -> list[Path]:
    def unreadable(error: OSError) -> None:
        raise error

    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, onerror=unreadable):
        dirnames[:] = [name for name in dirnames if name not in SKIP_DIRS]
        for name in filenames:
            files.append(Path(dirpath) / name)
    return files


def _git_tracked(root: Path) -> list[Path] | None:
    try:
        proc = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z"],
            capture_output=True,
            check=False,
        )
    except FileNotFoundError:
        return None
    if proc.returncode != 0:
        return None
    paths: list[Path] = []
    for rel in proc.stdout.split(b"\0"):
        if not rel:
            continue
        paths.append(root / rel.decode("utf-8", "surrogateescape"))
    return paths


def _read(path: Path) -> str | None:
    data = path.read_bytes()
    if b"\0" in data:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None

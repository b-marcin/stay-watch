"""Publish one scan as a recoverable group of files. The workflow serializes writers."""

from __future__ import annotations

import os
from contextlib import contextmanager
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from uuid import uuid4


class StoreError(Exception):
    """A data file is unreadable, inconsistent or unsafe to publish."""


FILES = ("state.json", "history.json", "latest.json")


def replace_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def journal_path(data: Path) -> Path:
    return data.parent.parent / f".{data.parent.name}-scan-rollback"


def recover(data: Path) -> None:
    """A surviving journal means the previous generation is still authoritative."""
    journal = journal_path(data)
    if not journal.is_dir():
        return
    for name in FILES:
        if (journal / name).is_file():
            replace_bytes(data / name, (journal / name).read_bytes())
        else:
            (data / name).unlink(missing_ok=True)
    _retire(journal)


def _retire(journal: Path) -> None:
    # Renaming is the commit point. A crash during cleanup must never trigger rollback.
    with TemporaryDirectory(dir=journal.parent, ignore_cleanup_errors=True) as temp:
        journal.rename(Path(temp) / "old")


@contextmanager
def stage(data: Path):
    data.mkdir(parents=True, exist_ok=True)
    journal = journal_path(data)
    with TemporaryDirectory(dir=journal.parent, ignore_cleanup_errors=True) as temp:
        root = Path(temp)
        candidate = root / "new"
        candidate.mkdir()
        yield candidate
        backup = root / "old"
        backup.mkdir()
        for name in FILES:
            if (data / name).is_file():
                copyfile(data / name, backup / name)
        backup.rename(journal)
        try:
            for name in FILES:
                if (candidate / name).is_file():
                    (candidate / name).replace(data / name)
            journal.rename(backup)
        except BaseException:
            recover(data)
            raise

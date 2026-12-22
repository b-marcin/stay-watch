"""Read and write the three data files. publication.py makes a group of writes recoverable."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from pathlib import Path

from stay_watch import publication
from stay_watch.history import validate_history
from stay_watch.publication import StoreError
from stay_watch.redaction import redact, term_pattern
from stay_watch.snapshot import validate_latest
from stay_watch.state import parse_state


class Store:
    def __init__(self, docs: Path, terms: Sequence[str], *, checkpoint: Callable[[], None] | None = None):
        self.docs = Path(docs)
        self.data = self.docs / "data"
        self.terms = tuple(terms)
        self.checkpoint = checkpoint or (lambda: None)
        self._destination = self.data
        publication.recover(self.data)

    @contextmanager
    def publishing(self):
        with publication.stage(self.data) as destination:
            self._destination = destination
            try:
                yield destination
            finally:
                self._destination = self.data

    def load_latest(self) -> dict | None:
        raw = self._read("latest.json")
        return None if raw is None else validate_latest(_decode("latest.json", raw))

    def load_history(self, *, expected_revision: str | None = None) -> dict:
        raw = self._read("history.json")
        if expected_revision is not None:
            if raw is None:
                raise StoreError("history.json referenced by latest.json is missing")
            if hashlib.sha256(raw).hexdigest() != expected_revision:
                raise StoreError("history.json does not match latest.json")
        return {} if raw is None else validate_history(_decode("history.json", raw))

    def load_state(self) -> dict:
        raw = self._read("state.json")
        return parse_state({} if raw is None else _decode("state.json", raw))

    def save_latest(self, payload: dict) -> None:
        public = redact(payload, self.terms)
        if any(payload.get(key) != public.get(key) for key in ("config_revision", "history_revision")):
            raise StoreError("refusing to alter an identity in latest.json")
        for section in ("searches", "tracked"):
            for row, shown in zip(payload.get(section, []), public.get(section, [])):
                if any(row.get(key) != shown.get(key) for key in ("id", "codes", "history_key")):
                    raise StoreError("refusing to alter an identity in latest.json")
        self._write("latest.json", public)

    def save_history(self, payload: dict) -> str:
        return hashlib.sha256(self._write("history.json", redact(payload, self.terms))).hexdigest()

    def save_state(self, payload: dict) -> None:
        self._write("state.json", payload)

    def _read(self, name: str) -> bytes | None:
        try:
            return (self.data / name).read_bytes()
        except FileNotFoundError:
            return None

    def _write(self, name: str, payload: dict) -> bytes:
        text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        pattern = term_pattern(self.terms)
        if pattern and pattern.search(text):
            raise StoreError(f"refusing to alter an identity or publish a hotel term in {name}")
        data = text.encode("utf-8")
        publication.replace_bytes(self._destination / name, data)
        return data


def _decode(name: str, raw: bytes) -> object:
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise StoreError(f"docs/data/{name} is not valid JSON") from exc

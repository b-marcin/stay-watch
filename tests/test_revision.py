import hashlib
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pytest

from stay_watch.config import load_secrets, load_watch
from stay_watch.profitroom import FixtureClient
from stay_watch.service import execute_scan
from stay_watch.store import Store


def test_checkout_preserves_the_bytes_used_to_verify_dashboard_files(tmp_path):
    root = Path(__file__).resolve().parents[1]
    (tmp_path / ".gitattributes").write_bytes((root / ".gitattributes").read_bytes())
    git = ["git", "-C", str(tmp_path), "-c", "core.autocrlf=true"]
    subprocess.run([*git, "init", "-q"], check=True)
    for path in ("docs/config.json", "docs/data/history.json"):
        raw = b'{"version":2}\n'
        blob = subprocess.check_output([*git, "hash-object", "-w", "--stdin"], input=raw).strip().decode()
        assert subprocess.check_output([*git, "cat-file", "--filters", f"--path={path}", blob]) == raw


@pytest.mark.parametrize('newline', ['\n', '\r\n'])
def test_config_revision_matches_git_blob_identity(tmp_path, newline):
    raw = ('{\n  "version": 2,\n  "description": "Zażółć"\n}\n').replace('\n', newline).encode('utf-8')
    path = tmp_path / 'config.json'
    path.write_bytes(raw)
    git_revision = subprocess.run(
        ['git', 'hash-object', '--stdin'], input=raw, capture_output=True, check=True,
    ).stdout.decode('ascii').strip()

    assert load_watch(path).revision == git_revision


def test_config_with_a_utf8_bom_keeps_its_original_blob_revision(tmp_path):
    raw = '{"version":2}'.encode('utf-8-sig')
    path = tmp_path / 'config.json'
    path.write_bytes(raw)
    revision = subprocess.check_output(['git', 'hash-object', '--stdin'], input=raw).decode().strip()
    assert load_watch(path).revision == revision


def test_scan_publishes_the_configuration_it_evaluated(tmp_path):
    path = tmp_path / 'config.json'
    path.write_text(
        '{"version":2,"searches":[{"id":"trip","from":"2026-12-04","to":"2026-12-06"}]}',
        encoding='utf-8',
    )
    config = load_watch(path)
    secrets = load_secrets({'HOTEL_SLUG': 'examplehotel', 'HOTEL_NAME_TERMS': 'Example Hotel', 'DRY_RUN': '1'})
    store = Store(tmp_path / 'docs', secrets.terms)
    client = FixtureClient(Path(__file__).parent / 'fixtures')

    execute_scan(config, secrets, store, client, datetime(2026, 11, 11, tzinfo=timezone.utc))

    assert store.load_latest()['config_revision'] == config.revision
    history = (store.data / 'history.json').read_bytes()
    assert store.load_latest()['history_revision'] == hashlib.sha256(history).hexdigest()

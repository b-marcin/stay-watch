"""Exercise the actual Actions publisher against a disposable file-only origin."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from stay_watch.publication import FILES, journal_path
from stay_watch.store import Store

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ".github/scripts/publish-data.sh"


def test_an_interrupted_publication_is_restored_on_the_next_open(tmp_path):
    docs = tmp_path / "docs"
    data = docs / "data"
    data.mkdir(parents=True)
    journal = journal_path(data)
    journal.mkdir()
    for name in FILES:
        if name != "history.json":
            (journal / name).write_bytes(b"{}\n")
        (data / name).write_bytes(b'{"new":true}\n')
    store = Store(docs, ())
    assert store.load_latest() == {}
    assert store.load_state()["alerts_sent"] == {}
    assert not (data / "history.json").exists()
    assert not journal.exists()
    assert Store(docs, ()).load_latest() == {}


def test_publisher_checkpoints_and_conflicts(tmp_path):
    git = shutil.which("git")
    if not git:
        pytest.skip("Git required for workflow integration test")
    bash = Path(git).parents[1] / "bin/bash.exe" if os.name == "nt" else shutil.which("bash")
    if not bash or not Path(bash).is_file():
        pytest.skip("Git Bash required for workflow integration test")
    env = {
        **os.environ,
        "GIT_ALLOW_PROTOCOL": "file",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_TERMINAL_PROMPT": "0",
        "GITHUB_REF_NAME": "main",
        "HOTEL_SLUG": "forbidden-slug",
        "HOTEL_NAME_TERMS": "Unpublished Hotel",
        "PYTHONPATH": str(ROOT),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PATH": str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"],
    }
    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
        env.pop(key, None)
    worker = tmp_path / "worker"
    origin = tmp_path / "origin.git"
    editor = tmp_path / "editor"
    worker.mkdir()

    def run(*args, cwd=worker, success=True):
        proc = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, timeout=60)
        assert (proc.returncode == 0) == success, proc.stdout + proc.stderr
        return proc.stdout

    run(git, "init", "-b", "main")
    (worker / SCRIPT).parent.mkdir(parents=True)
    shutil.copyfile(ROOT / SCRIPT, worker / SCRIPT)
    data = worker / "docs/data"
    data.mkdir(parents=True)
    (worker / "docs/config.json").write_text('{"version":2}\n')
    run(git, "add", ".")
    run(git, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", "initial")
    run(git, "clone", "--bare", ".", str(origin))
    run(git, "remote", "add", "origin", str(origin))
    run(git, "clone", str(origin), str(editor))
    for name in FILES:
        (data / name).write_text("{}\n")
    state = data / "state.json"
    state.write_text('{"unconfirmed_notice":"failure"}\n')
    run(bash, SCRIPT, "before-mail")
    assert json.loads(run(git, "show", "main:docs/data/state.json", cwd=origin)) == {"unconfirmed_notice": "failure"}
    state.write_text("{}\n")
    run(bash, SCRIPT)
    assert json.loads(run(git, "show", "main:docs/data/state.json", cwd=origin)) == {}
    run(git, "pull", "--ff-only", cwd=editor)
    (editor / "docs/config.json").write_text('{"version":2,"searches":[]}\n')
    run(git, "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-am", "edit", cwd=editor)
    run(git, "push", cwd=editor)
    state.write_text('{"unconfirmed_notice":"recovery"}\n')
    run(bash, SCRIPT, "before-mail", success=False)
    assert json.loads(run(git, "show", "main:docs/data/state.json", cwd=origin)) == {}
    state.write_text('{"note":"Unpublished Hotel"}\n')
    run(bash, SCRIPT, success=False)
    assert json.loads(run(git, "show", "main:docs/data/state.json", cwd=origin)) == {}

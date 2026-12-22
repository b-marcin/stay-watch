import json
import os
import shutil
import subprocess
import sys

import pytest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from stay_watch.config import load_secrets, load_watch
from stay_watch.guard import PublicFilesError
from stay_watch.model import history_group
from stay_watch.profitroom import FixtureClient
from stay_watch.service import execute_scan, execute_search
from stay_watch.store import Store
from tests.support import make_search

REPO = Path(__file__).resolve().parents[1]
FIXTURES = REPO / "tests" / "fixtures"
PY = sys.executable


def _env(extra=None):
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["HOTEL_SLUG"] = "examplehotel"
    env["HOTEL_NAME_TERMS"] = "Example Hotel"
    env["DRY_RUN"] = "1"
    env["ALERT_TO"] = "guest@example.com"
    env.pop("STAY_WATCH_NOW", None)
    env.pop("SMTP_PASSWORD", None)
    git_cmd = Path(r"C:\Program Files\Git\cmd")
    if git_cmd.is_dir():
        env["PATH"] = str(git_cmd) + os.pathsep + env.get("PATH", "")
    if extra:
        env.update(extra)
    return env


def run_cli(tmp_path, args, extra_env=None):
    command = list(args)
    if command and command[0] in {"scan", "search"} and "--now" not in command:
        command = [command[0], "--now", "2026-11-09T10:00:00+01:00", *command[1:]]
    if command and command[0] == "scan" and "--config" not in command:
        command.extend(["--config", "config.json"])
    return subprocess.run(
        [PY, "-m", "stay_watch", *command],
        cwd=tmp_path,
        env=_env(extra_env),
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


def write_watch(tmp_path, text):
    (tmp_path / "config.json").write_text(text, encoding="utf-8")


ALERT_CONFIG = """
{
  "version": 2,
  "digest": {"weekday": "mon"},
  "searches": [
    {
      "id": "winter-weekends",
      "name": "Winter at Example Hotel",
      "from": "2026-12-01",
      "to": "2026-12-08",
      "alert": {"under": 1300, "again_cheaper_by": 0}
    }
  ]
}
"""

QUIET_CONFIG = """
{
  "version": 2,
  "digest": {"weekday": "mon"},
  "searches": [
    {
      "id": "winter-weekends",
      "name": "Winter weekends",
      "from": "2026-12-01",
      "to": "2026-12-08",
      "alert": {"under": 1}
    }
  ]
}
"""


def test_scan_redacts_public_files_and_emails_the_deep_link(tmp_path):
    write_watch(tmp_path, ALERT_CONFIG)
    first = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)])
    assert first.returncode == 0, first.stderr
    assert "1 270 zł" in first.stdout
    assert "Example Hotel" in first.stdout
    assert (
        "https://booking.profitroom.com/pl/examplehotel/pricelist/rooms?"
        "check-in=2026-12-04&check-out=2026-12-06&r1_adults=2&currency=PLN"
    ) in first.stdout
    assert "1 stay under 1 300 zł: Fri 4 Dec → Sun 6 Dec 1 270 zł" in first.stdout
    assert "Weekly digest" not in first.stdout
    assert "under 1 300 zł" in first.stdout

    latest_path = tmp_path / "docs" / "data" / "latest.json"
    history_path = tmp_path / "docs" / "data" / "history.json"
    latest_text = latest_path.read_text(encoding="utf-8")
    history_text = history_path.read_text(encoding="utf-8")
    for text in (latest_text, history_text):
        assert "Example Hotel" not in text
        assert "examplehotel" not in text.casefold()
        assert "profitroom" not in text.casefold()
    latest = json.loads(latest_text)
    assert latest["searches"][0]["name"] == "Winter at the hotel"
    stay = next(item for item in latest["searches"][0]["stays"] if item["price"] == 127_000)
    assert stay["offer_name"] == "Oferta bezzwrotna"
    assert stay["room_name"] == "Standard Room"
    assert stay["meal_plan"] == "breakfast"
    assert stay["cancel"] == "non-refundable"
    assert stay["alert_match"] is True
    assert "matched_rules" not in stay
    assert latest["searches"][0]["alert"]["under"] == 1300
    assert "alerts" not in latest["searches"][0]
    history = json.loads(history_text)
    series = next(iter(history.values()))
    assert series["2026-12-04_2026-12-06"][0][1] == 127_000
    assert len(series["2026-12-04_2026-12-06"]) == 1

    second = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)])
    assert second.returncode == 0, second.stderr
    assert "booking.profitroom.com" in second.stdout  # A preview never acknowledges an alert.
    assert len(json.loads(history_path.read_text(encoding="utf-8"))[next(iter(history))]["2026-12-04_2026-12-06"]) == 1

    git = shutil.which("git") or r"C:\Program Files\Git\cmd\git.exe"
    subprocess.run([git, "init"], cwd=tmp_path, check=True, capture_output=True)
    clear = run_cli(tmp_path, ["check-public"])
    assert clear.returncode == 0, clear.stdout + clear.stderr
    (tmp_path / "docs" / "plant.txt").write_text("see Example Hotel\n", encoding="utf-8")
    planted = run_cli(tmp_path, ["check-public"])
    assert planted.returncode != 0
    assert "docs/plant.txt:1:" in planted.stdout


def test_a_scan_on_a_digest_weekday_sends_no_digest(tmp_path):
    write_watch(tmp_path, QUIET_CONFIG)
    monday = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)])
    assert monday.returncode == 0, monday.stderr
    assert "Weekly digest" not in monday.stdout
    assert "Subject:" not in monday.stdout
    assert "under 1 zł" not in monday.stdout
    state = json.loads((tmp_path / "docs" / "data" / "state.json").read_text(encoding="utf-8"))
    assert "last_digest_date" not in state
    next_week = run_cli(
        tmp_path,
        ["scan", "--now", "2026-11-16T10:00:00+01:00", "--fixtures", str(FIXTURES)],
    )
    assert next_week.returncode == 0, next_week.stderr
    assert "Weekly digest" not in next_week.stdout


def test_expired_history_is_pruned_after_a_search_is_removed(tmp_path):
    write_watch(tmp_path, QUIET_CONFIG)
    args = ["scan", "--fixtures", str(FIXTURES)]
    first = run_cli(tmp_path, args)
    assert first.returncode == 0, first.stderr
    store = Store(tmp_path / "docs", [])
    group = history_group(2, ())
    remaining = "2026-12-05_2026-12-07"
    original_rows = store.load_history()[group][remaining]

    write_watch(tmp_path, '{"version": 2, "searches": []}')
    on_check_in = run_cli(tmp_path, [*args, "--now", "2026-12-05T10:00:00+01:00"])
    assert on_check_in.returncode == 0, on_check_in.stderr
    assert store.load_history() == {group: {remaining: original_rows}}

    after_check_in = run_cli(tmp_path, [*args, "--now", "2026-12-06T10:00:00+01:00"])
    assert after_check_in.returncode == 0, after_check_in.stderr
    assert store.load_history() == {}


def test_now_flag_sets_the_scan_clock_and_ignores_the_old_env_hook(tmp_path):
    from stay_watch.clock import now_warsaw

    write_watch(tmp_path, QUIET_CONFIG)
    previous = os.environ.get("STAY_WATCH_NOW")
    os.environ["STAY_WATCH_NOW"] = "2001-01-01T00:00:00+01:00"
    try:
        assert now_warsaw().year != 2001
    finally:
        if previous is None:
            os.environ.pop("STAY_WATCH_NOW", None)
        else:
            os.environ["STAY_WATCH_NOW"] = previous

    stamped = run_cli(
        tmp_path,
        ["scan", "--now", "2026-11-16T10:00:00+01:00", "--fixtures", str(FIXTURES)],
        {"STAY_WATCH_NOW": "2001-01-01T00:00:00+01:00"},
    )
    assert stamped.returncode == 0, stamped.stderr
    latest = json.loads((tmp_path / "docs" / "data" / "latest.json").read_text(encoding="utf-8"))
    assert latest["scanned_at"] == "2026-11-16T10:00:00+01:00"

    naive = run_cli(
        tmp_path,
        ["scan", "--now", "2026-11-09T10:00:00", "--fixtures", str(FIXTURES)],
    )
    assert naive.returncode == 0, naive.stderr
    scanned_at = json.loads((tmp_path / "docs" / "data" / "latest.json").read_text(encoding="utf-8"))["scanned_at"]
    assert scanned_at.startswith("2026-11-09T10:00:00")
    assert scanned_at != "2026-11-09T10:00:00"


def test_scan_converts_an_explicit_offset_before_filtering_warsaw_check_ins(tmp_path, monkeypatch):
    from stay_watch import cli

    write_watch(tmp_path, QUIET_CONFIG)
    monkeypatch.setattr(cli, "ZoneInfo", lambda _: timezone(timedelta(hours=1)))
    monkeypatch.setenv("HOTEL_SLUG", "examplehotel")
    monkeypatch.setenv("HOTEL_NAME_TERMS", "Example Hotel")
    monkeypatch.setenv("DRY_RUN", "1")
    assert cli.main([
        "scan", "--now", "2026-12-04T23:30:00Z", "--fixtures", str(FIXTURES),
        "--config", str(tmp_path / "config.json"), "--docs", str(tmp_path / "docs"),
    ]) == 0
    latest = json.loads((tmp_path / "docs" / "data" / "latest.json").read_text(encoding="utf-8"))
    assert latest["scanned_at"] == "2026-12-05T00:30:00+01:00"
    assert [row["check_in"] for row in latest["searches"][0]["stays"]] == ["2026-12-05"]


def test_invalid_fixture_catalog_is_a_cli_input_error(tmp_path):
    fixture_dir = tmp_path / "fixtures"
    fixture_dir.mkdir()
    (fixture_dir / "offers.json").write_text("not JSON", encoding="utf-8")
    (fixture_dir / "rooms.json").write_text("[]", encoding="utf-8")
    proc = run_cli(tmp_path, ["search", "--from", "2026-12-01", "--to", "2026-12-08", "--fixtures", str(fixture_dir)])
    assert proc.returncode == 2
    assert "fixtures" in proc.stderr.lower()
    assert "Traceback" not in proc.stderr


def _empty_fixtures(tmp_path):
    empty = tmp_path / "empty-fixtures"
    empty.mkdir()
    shutil.copy(FIXTURES / "offers.json", empty / "offers.json")
    shutil.copy(FIXTURES / "rooms.json", empty / "rooms.json")
    docs = tmp_path / "docs" / "data"
    docs.mkdir(parents=True)
    (docs / "latest.json").write_text(
        json.dumps({"searches": [{"stays": [{"price": 100}]}]}),
        encoding="utf-8",
    )
    (docs / "state.json").write_text('{"seen_prices": true}', encoding="utf-8")
    return empty, docs


def test_small_sellout_is_written_and_is_not_a_failure(tmp_path):
    write_watch(tmp_path, QUIET_CONFIG.replace('"weekday": "mon"', '"weekday": "off"'))
    empty, docs = _empty_fixtures(tmp_path)
    proc = run_cli(tmp_path, ["scan", "--fixtures", str(empty)])
    assert proc.returncode == 0, proc.stderr
    assert "Stay Watch is failing" not in proc.stdout
    latest = json.loads((docs / "latest.json").read_text(encoding="utf-8"))
    stays = latest["searches"][0]["stays"]
    assert stays
    assert all(stay["price"] is None for stay in stays)
    state = json.loads((docs / "state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 0


def test_wide_empty_feed_marks_last_success_unavailable(tmp_path):
    write_watch(
        tmp_path,
        QUIET_CONFIG.replace('"weekday": "mon"', '"weekday": "off"').replace('"to": "2026-12-08"', '"to": "2027-02-01"'),
    )
    empty, docs = _empty_fixtures(tmp_path)
    outputs = []
    for run in range(1, 4):
        proc = run_cli(tmp_path, ["scan", "--fixtures", str(empty)])
        assert proc.returncode == 1
        assert "zero proposals" in proc.stderr
        outputs.append(proc.stdout)
        latest = json.loads((docs / "latest.json").read_text(encoding="utf-8"))
        stays = latest["searches"][0]["stays"]
        assert stays == [{"price": 100}]
        assert latest["last_attempt"]["status"] == "unavailable"
        state = json.loads((docs / "state.json").read_text(encoding="utf-8"))
        assert state["consecutive_failures"] == run
    assert "Stay Watch is failing" not in outputs[0]
    assert "Stay Watch is failing" not in outputs[1]
    assert "Stay Watch is failing" in outputs[2]

    recovered = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)])
    assert recovered.returncode == 0, recovered.stderr
    assert "Stay Watch recovered" in recovered.stdout
    state = json.loads((docs / "state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 0
    latest = json.loads((docs / "latest.json").read_text(encoding="utf-8"))
    prices = [stay["price"] for stay in latest["searches"][0]["stays"]]
    assert 127_000 in prices


def test_actions_search_prints_a_count_and_not_the_names(tmp_path):
    proc = run_cli(
        tmp_path,
        [
            "search",
            "--from",
            "2026-12-01",
            "--to",
            "2026-12-08",
            "--fixtures",
            str(FIXTURES),
        ],
        {"GITHUB_ACTIONS": "true"},
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "search ok: 2 stays"
    assert "Oferta" not in proc.stdout
    assert "Example" not in proc.stdout


def test_actions_dry_run_keeps_the_message_and_booking_link_out_of_logs(tmp_path):
    write_watch(tmp_path, ALERT_CONFIG)
    proc = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)], {"GITHUB_ACTIONS": "true"})
    assert proc.returncode == 0, proc.stderr
    assert "1 alerts" in proc.stdout
    assert "example" not in (proc.stdout + proc.stderr).casefold()
    assert "booking.profitroom.com" not in proc.stdout


def test_actions_search_marks_the_count_when_it_emails(monkeypatch, capsys):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    sent = []
    monkeypatch.setattr("stay_watch.service.deliver", lambda secrets, message: sent.append(message["Subject"]))
    secrets = load_secrets({"HOTEL_SLUG": "examplehotel", "DRY_RUN": "1", "ALERT_TO": "guest@example.com"})
    execute_search(make_search(window_end=date(2026, 12, 8)), secrets, FixtureClient(FIXTURES), True, date(2026, 11, 9))
    assert sent
    assert capsys.readouterr().out.strip() == "search ok: 2 stays, emailed"


def test_search_prints_a_table_and_does_not_touch_the_store(tmp_path):
    proc = run_cli(
        tmp_path,
        [
            "search",
            "--from",
            "2026-12-01",
            "--to",
            "2026-12-08",
            "--must-include",
            "sob",
            "--fixtures",
            str(FIXTURES),
            "--email",
        ],
    )
    assert proc.returncode == 0, proc.stderr
    assert "1 270 zł" in proc.stdout
    assert "Oferta bezzwrotna" in proc.stdout
    assert "booking.profitroom.com/pl/examplehotel/" in proc.stdout
    assert not (tmp_path / "docs").exists()


PAST_TOML = """
{
  "version": 2,
  "searches": [
    {
      "id": "old",
      "name": "Old weekends",
      "from": "2026-01-01",
      "to": "2026-02-01",
      "alert": {"under": 1300}
    }
  ]
}
"""


def test_past_window_finishes_with_no_stays_and_is_not_a_failure(tmp_path, capsys):
    write_watch(tmp_path, PAST_TOML)
    data = tmp_path / "docs" / "data"
    data.mkdir(parents=True)
    (data / "latest.json").write_text(
        json.dumps({"searches": [{"stays": [{"price": 100}]}]}),
        encoding="utf-8",
    )
    secrets = load_secrets(
        {
            "HOTEL_SLUG": "examplehotel",
            "HOTEL_NAME_TERMS": "Example Hotel",
            "DRY_RUN": "1",
            "ALERT_TO": "guest@example.com",
        }
    )
    fetched = []

    class Client:
        skipped_proposals = 0

        def catalog(self):
            raise AssertionError("an empty scan must not require the booking feed")

        def quotes(self, stay, adults, codes):
            fetched.append(stay.key)
            raise AssertionError("a past stay was fetched")

    now = datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))
    execute_scan(load_watch(tmp_path / "config.json"), secrets, Store(tmp_path / "docs", secrets.terms), Client(), now)
    assert fetched == []
    assert "scan failed" not in capsys.readouterr().out
    state = json.loads((data / "state.json").read_text(encoding="utf-8"))
    assert state["consecutive_failures"] == 0
    latest = json.loads((data / "latest.json").read_text(encoding="utf-8"))
    assert latest["searches"][0]["stays"] == []


def test_search_of_a_past_window_prints_no_stays(capsys):
    secrets = load_secrets({"HOTEL_SLUG": "examplehotel", "DRY_RUN": "1", "ALERT_TO": "guest@example.com"})

    class Client:
        def catalog(self):
            raise AssertionError("an empty search must not require the booking feed")

        def quotes(self, stay, adults, codes):
            raise AssertionError("a past stay was fetched")

    execute_search(
        make_search(window_start=date(2026, 1, 1), window_end=date(2026, 2, 1)),
        secrets,
        Client(),
        False,
        date(2026, 11, 9),
    )
    assert capsys.readouterr().out == "No stays in this window.\n"


@pytest.mark.parametrize(("damaged", "error"), [
    (b'{"alerts_sent":{"winter-weekends":{"2026-12-04_2026-12-06":127000}}', "not valid JSON"),
    (b'null', "must be an object"),
    (b'[]', "must be an object"),
])
def test_a_failed_scan_preserves_unreadable_alert_state(tmp_path, damaged, error):
    write_watch(tmp_path, ALERT_CONFIG)
    data = tmp_path / "docs" / "data"
    data.mkdir(parents=True)
    path = data / "state.json"
    path.write_bytes(damaged)

    failed = run_cli(tmp_path, ["scan", "--fixtures", str(FIXTURES)])
    assert failed.returncode == 1
    assert "state.json" in failed.stderr and error in failed.stderr
    assert path.read_bytes() == damaged
    assert "Subject:" not in failed.stdout


def _secrets():
    return load_secrets(
        {
            "HOTEL_SLUG": "examplehotel",
            "HOTEL_NAME_TERMS": "Example Hotel",
            "DRY_RUN": "1",
            "ALERT_TO": "guest@example.com",
        }
    )


def _monday():
    return datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))


def test_a_public_name_blocks_email(tmp_path, monkeypatch):
    write_watch(tmp_path, ALERT_CONFIG)
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "leak.txt").write_text("Example Hotel\n", encoding="utf-8")
    calls = []
    monkeypatch.setattr("stay_watch.service.deliver", lambda *args, **kwargs: calls.append("sent"))
    with pytest.raises(PublicFilesError):
        execute_scan(load_watch(tmp_path / "config.json"), _secrets(), Store(tmp_path / "docs", _secrets().terms), FixtureClient(FIXTURES), _monday())
    assert calls == []


def test_monday_alert_does_not_send_a_digest(tmp_path, monkeypatch):
    write_watch(tmp_path, ALERT_CONFIG)
    calls = []
    monkeypatch.setattr("stay_watch.service.deliver", lambda secrets, message: calls.append(str(message["Subject"])))
    execute_scan(load_watch(tmp_path / "config.json"), _secrets(), Store(tmp_path / "docs", _secrets().terms), FixtureClient(FIXTURES), _monday())
    assert calls == ["1 stay under 1 300 zł: Fri 4 Dec → Sun 6 Dec 1 270 zł"]
    state = json.loads((tmp_path / "docs" / "data" / "state.json").read_text(encoding="utf-8"))
    assert state["alerts_sent"] == {}
    assert "last_digest_date" not in state

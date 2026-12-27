from datetime import date, datetime, timedelta

import pytest

from stay_watch.cli import main
from stay_watch.plan import candidate_stays, scan_is_due
from tests.support import make_search


BEFORE = date(2026, 11, 9)


def keys(search):
    return [stay.key for stay in candidate_stays(search, BEFORE)]


def test_two_nights_including_saturday_are_friday_and_saturday_checkins():
    search = make_search(window_start=date(2026, 12, 1), window_end=date(2027, 1, 1))
    assert keys(search) == [
        "2026-12-04_2026-12-06",
        "2026-12-05_2026-12-07",
        "2026-12-11_2026-12-13",
        "2026-12-12_2026-12-14",
        "2026-12-18_2026-12-20",
        "2026-12-19_2026-12-21",
        "2026-12-25_2026-12-27",
        "2026-12-26_2026-12-28",
    ]


def test_three_nights_including_saturday_are_thu_fri_sat_checkins():
    search = make_search(
        window_start=date(2026, 12, 1),
        window_end=date(2026, 12, 15),
        nights=3,
    )
    assert keys(search) == [
        "2026-12-03_2026-12-06",
        "2026-12-04_2026-12-07",
        "2026-12-05_2026-12-08",
        "2026-12-10_2026-12-13",
        "2026-12-11_2026-12-14",
        "2026-12-12_2026-12-15",
    ]


def test_window_edges_drop_stays_that_start_too_early_or_end_too_late():
    late_start = make_search(window_start=date(2026, 12, 4), window_end=date(2026, 12, 15), nights=3)
    assert "2026-12-03_2026-12-06" not in keys(late_start)
    assert keys(late_start)[0] == "2026-12-04_2026-12-07"

    early_end = make_search(window_start=date(2026, 12, 1), window_end=date(2026, 12, 14), nights=3)
    found = keys(early_end)
    assert "2026-12-12_2026-12-15" not in found
    assert found[-1] == "2026-12-11_2026-12-14"

    only_friday = make_search(window_start=date(2026, 12, 4), window_end=date(2026, 12, 6))
    assert keys(only_friday) == ["2026-12-04_2026-12-06"]


def test_today_keeps_that_check_in_and_drops_earlier_ones():
    search = make_search(
        window_start=date(2026, 12, 1),
        window_end=date(2026, 12, 8),
        nights=2,
        must_include=frozenset(),
    )
    found = [stay.check_in for stay in candidate_stays(search, date(2026, 12, 4))]
    assert found[0] == date(2026, 12, 4)
    assert date(2026, 12, 3) not in found
    assert found[-1] == date(2026, 12, 6)


def test_a_window_that_is_already_over_has_no_stays():
    search = make_search(window_start=date(2026, 12, 1), window_end=date(2026, 12, 8))
    assert candidate_stays(search, date(2026, 12, 20)) == []


def test_a_stay_longer_than_the_calendar_cannot_fit_in_the_window():
    assert candidate_stays(make_search(nights=1_000_000_000), BEFORE) == []


def test_empty_must_include_keeps_every_check_in():
    search = make_search(
        window_start=date(2026, 12, 4),
        window_end=date(2026, 12, 7),
        nights=1,
        must_include=frozenset(),
    )
    assert keys(search) == [
        "2026-12-04_2026-12-05",
        "2026-12-05_2026-12-06",
        "2026-12-06_2026-12-07",
    ]


NOON = datetime.fromisoformat("2026-12-22T12:00:00+01:00")


@pytest.mark.parametrize(("scanned", "failed", "due"), [
    (None, None, True),
    (timedelta(hours=1), None, False),
    (timedelta(hours=3), None, True),
    (timedelta(hours=9), timedelta(hours=1), False),
    (timedelta(hours=9), timedelta(hours=3), True),
    (None, timedelta(hours=1), False),
])
def test_scheduled_scans_are_spaced_after_the_last_success_or_failure(scanned, failed, due):
    latest = {"scanned_at": scanned and (NOON - scanned).isoformat()}
    if failed:
        latest["last_attempt"] = {"status": "unavailable", "at": (NOON - failed).isoformat()}
    assert scan_is_due(latest, NOON) is due


def test_the_due_command_writes_a_workflow_output_without_any_secret(tmp_path, capsys):
    args = ["due", "--docs", str(tmp_path / "docs"), "--now", NOON.isoformat()]
    assert main(args) == 0
    assert capsys.readouterr().out == "scan=true\n"


@pytest.mark.parametrize("attempt", [
    "invalid", {"at": "not a timestamp"}, {"at": "2026-12-22T11:00:00"},
    {"status": "unavailable", "at": "2026-12-22T11:00:00+00:60"},
    {"status": "unavailable", "at": "20261222T110000+0100"},
    {"at": "2027-12-22T11:00:00+01:00"},
])
def test_unusable_attempts_do_not_break_scheduling_or_mask_a_recent_scan(attempt):
    latest = {"last_attempt": attempt}
    assert scan_is_due(latest, NOON)
    latest["scanned_at"] = (NOON - timedelta(hours=1)).isoformat()
    assert not scan_is_due(latest, NOON)

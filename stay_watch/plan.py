from __future__ import annotations

from datetime import date, datetime, timedelta

from stay_watch.model import Search, Stay


# GitHub drops most scheduled runs, so the workflow asks every hour and this
# spaces the scans that do start to about one every three hours.
SCAN_SPACING = timedelta(minutes=150)


def scan_is_due(latest: dict | None, now: datetime) -> bool:
    """True unless a scan succeeded or failed within SCAN_SPACING."""
    latest = latest or {}
    failure = latest.get("last_attempt")
    for at in (latest.get("scanned_at"), failure.get("at") if isinstance(failure, dict) else None):
        if not isinstance(at, str):
            continue
        try:
            attempt = datetime.fromisoformat(at)
        except ValueError:
            continue
        if attempt.tzinfo is not None and timedelta(0) <= now - attempt < SCAN_SPACING:
            return False
    return True


def candidate_stays(search: Search, today: date) -> list[Stay]:
    """Check-ins from the window start through window_end minus nights.

    Check-ins before today's Warsaw date are left out, because the booking
    feed rejects them. A check-in on today is kept.
    window_end is the latest check-out. An empty must_include keeps every
    check-in still in range.
    """
    start = max(search.window_start, today)
    if not 1 <= search.nights <= (search.window_end - start).days:
        return []
    last_check_in = search.window_end - timedelta(days=search.nights)
    stays: list[Stay] = []
    day = start
    while day <= last_check_in:
        stay = Stay(day, day + timedelta(days=search.nights))
        if all(stay.covers_weekday(weekday) for weekday in search.must_include):
            stays.append(stay)
        day += timedelta(days=1)
    return stays

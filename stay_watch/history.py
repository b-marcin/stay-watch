"""Price history: one change-only series per history key and stay."""

from __future__ import annotations

from datetime import date, datetime

from stay_watch.publication import StoreError


def check_in_of(stay_key: str) -> date | None:
    try:
        return date.fromisoformat(stay_key.split("_", 1)[0])
    except ValueError:
        return None


def valid_timestamp(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return datetime.fromisoformat(value).tzinfo is not None
    except ValueError:
        return False


def _valid_point(row: object) -> bool:
    return (
        isinstance(row, list) and len(row) == 4 and valid_timestamp(row[0])
        and (row[1] is None or (type(row[1]) is int and row[1] >= 0))
        and all(value is None or isinstance(value, str) for value in row[2:])
    )


def validate_history(history: object) -> dict:
    if not isinstance(history, dict):
        raise StoreError("history.json must be an object")
    for group in history.values():
        if not isinstance(group, dict):
            raise StoreError("history.json: invalid group")
        for rows in group.values():
            if not isinstance(rows, list) or not all(_valid_point(row) for row in rows):
                raise StoreError("history.json: invalid price series")
            times = [datetime.fromisoformat(row[0]) for row in rows]
            if any(a > b for a, b in zip(times, times[1:])):
                raise StoreError("history.json: price series out of order")
    return history


def advance_history(history: dict, groups: dict[str, dict], now: datetime) -> dict:
    updated = history.copy()
    timestamp = now.isoformat(timespec="seconds")
    for group in dict.fromkeys([*history, *groups]):
        observations = groups.get(group, {}).values()
        for key, _, price, *_ in observations:
            rows = history.get(group, {}).get(key)
            if rows and rows[-1][1] != price and datetime.fromisoformat(rows[-1][0]) > now:
                raise StoreError("history.json: new price predates the last observation")
        _update_group(updated, group, observations, timestamp, now.date())
    return updated


def _update_group(history: dict, group: str, observations, timestamp: str, today: date) -> None:
    bucket = history.get(group, {}).copy()
    for stay_key, check_in, price, offer_name, room_name in observations:
        if check_in < today:
            continue
        rows = list(bucket.get(stay_key) or [])
        if not rows or rows[-1][1] != price:
            rows.append([timestamp, price, offer_name, room_name])
        bucket[stay_key] = rows
    for stay_key in list(bucket):
        check_in = check_in_of(stay_key)
        if check_in is not None and check_in < today:
            del bucket[stay_key]
    if bucket:
        history[group] = bucket
    else:
        history.pop(group, None)


def last_recorded_price(rows: list) -> int | None:
    return rows[-1][1] if rows else None


def trend_baseline(rows: list, current: int | None) -> int | None:
    """The most recent earlier price that a reader would compare the current one with."""
    numeric = [row[1] for row in rows if row[1] is not None]
    if current is None or not numeric:
        return None
    if last_recorded_price(rows) != current:
        return numeric[-1]
    return numeric[-2] if len(numeric) >= 2 else None

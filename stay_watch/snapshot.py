"""latest.json: the public result of one scan. docs/data/SCHEMA.md describes it."""

from __future__ import annotations

from datetime import datetime

from stay_watch.alerts import qualifies
from stay_watch.config import WEEKDAY_NAMES
from stay_watch.history import last_recorded_price, trend_baseline
from stay_watch.model import Catalog, PriceAlert, Search, StayResult, TrackedTrip
from stay_watch.publication import StoreError
from stay_watch.rank import per_night
from stay_watch.render import describe, display_name


def alert_payload(alert: PriceAlert | None) -> dict | None:
    if alert is None:
        return None
    return {
        "under": alert.under // 100,
        "again_cheaper_by": alert.again_cheaper_by // 100,
        "require": {
            "recent_low": alert.recent_low,
            "discounted": alert.discounted,
            "drop_pct": alert.drop_pct,
        },
    }


def describe_quote(catalog: Catalog, result: StayResult) -> dict:
    quote = result.best
    offer_name, room_name, meal, cancel = describe(result, catalog) if quote else (None,) * 4
    return {
        "price": quote and quote.price,
        "per_night": quote and per_night(quote.price, result.stay.nights),
        "recent_lowest": quote and quote.recent_lowest,
        "original": quote and quote.original,
        "rooms_left": quote and quote.rooms_left,
        "offer_name": offer_name,
        "room_name": room_name,
        "meal_plan": meal,
        "cancel": cancel,
    }


def _stay_payload(result: StayResult, catalog: Catalog, rows: list) -> dict:
    """The fields a search row and a tracked trip have in common."""
    return {
        "key": result.stay.key,
        "check_in": result.stay.check_in.isoformat(),
        "check_out": result.stay.check_out.isoformat(),
        "nights": result.stay.nights,
        "sold_out": result.best is None,
        "offer_count": result.offer_count,
        "previous_price": trend_baseline(rows, result.best and result.best.price),
        **describe_quote(catalog, result),
    }


def _search_payload(
    search: Search, results: list[StayResult], catalog: Catalog, history: dict, scanned_at: datetime,
) -> dict:
    stays = []
    for result in results:
        rows = history.get(search.history_key, {}).get(result.stay.key, [])
        matched = search.alert is not None and qualifies(search.alert, result, last_recorded_price(rows))
        stays.append({**_stay_payload(result, catalog, rows), "alert_match": matched})
    return {
        "id": search.id,
        "name": display_name(search, scanned_at.date()),
        "custom_name": search.name is not None,
        "window_start": search.window_start.isoformat(),
        "window_end": search.window_end.isoformat(),
        "nights": search.nights,
        "must_include": [WEEKDAY_NAMES[day] for day in sorted(search.must_include)],
        "adults": search.adults,
        "top": search.top,
        "codes": list(search.codes),
        "history_key": search.history_key,
        "alert": alert_payload(search.alert),
        "stays": stays,
    }


def _tracked_payload(
    trip: TrackedTrip, result: StayResult, catalog: Catalog, history: dict, memory: dict,
) -> dict:
    rows = history.get(trip.history_key, {}).get(trip.stay.key, [])
    return {
        "id": trip.id,
        "adults": trip.adults,
        "codes": list(trip.codes),
        "added": trip.added.isoformat(),
        "history_key": trip.history_key,
        **_stay_payload(result, catalog, rows),
        "first_price": memory["first_price"],
        "lowest_seen": memory["lowest_seen"],
    }


def build_latest(
    searches: list[tuple[Search, list[StayResult]]],
    catalog: Catalog,
    history: dict,
    scanned_at: datetime,
    tracked: list[tuple[TrackedTrip, StayResult]] = (),
    tracked_state: dict | None = None,
    *,
    config_revision: str | None = None,
) -> dict:
    """history holds the series from before this scan, so changes compare with the previous one."""
    return {
        "scanned_at": scanned_at.isoformat(timespec="seconds"),
        "config_revision": config_revision,
        "searches": [_search_payload(search, results, catalog, history, scanned_at) for search, results in searches],
        "tracked": [
            _tracked_payload(trip, result, catalog, history, tracked_state[trip.id]) for trip, result in tracked
        ],
    }


def validate_latest(latest: object) -> dict:
    if not isinstance(latest, dict):
        raise StoreError("latest.json must be an object")
    for key in ("searches", "tracked"):
        rows = latest.get(key, [])
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise StoreError(f"latest.json: invalid {key}")
    for search in latest.get("searches", []):
        stays = search.get("stays", [])
        if not isinstance(stays, list) or not all(isinstance(stay, dict) for stay in stays):
            raise StoreError("latest.json: invalid stays")
    if latest.get("scanned_at") and not latest.get("history_revision"):
        raise StoreError("latest.json: missing history_revision")
    if latest.get("history_revision") and not latest.get("scanned_at"):
        raise StoreError("latest.json: missing scanned_at")
    return latest

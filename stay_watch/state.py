"""The scanner's private memory between runs, as stored in state.json."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Collection
from datetime import date

from stay_watch.history import check_in_of
from stay_watch.model import Search
from stay_watch.publication import StoreError


def default_state() -> dict:
    return {
        "alerts_sent": {},
        "unconfirmed_alerts": {},
        "alert_baselines": {},
        "tracked": {},
        "consecutive_failures": 0,
        "seen_prices": False,
    }


def _price(value: object) -> bool:
    return type(value) is int and 0 <= value <= 2**53 - 1


def parse_state(loaded: object) -> dict:
    if not isinstance(loaded, dict):
        raise StoreError("docs/data/state.json must be an object")
    state = default_state() | loaded
    try:
        state["consecutive_failures"] = max(0, int(state["consecutive_failures"] or 0))
    except (ValueError, TypeError, OverflowError):
        state["consecutive_failures"] = 0
    for key in ("seen_prices", "failure_notice_pending", "recovery_notice_pending"):
        if key in state and type(state[key]) is not bool:
            raise StoreError(f"state.json: invalid {key}")
    if "unconfirmed_notice" in state and state["unconfirmed_notice"] not in ("failure", "recovery"):
        raise StoreError("state.json: invalid unconfirmed_notice")
    for key in ("alerts_sent", "unconfirmed_alerts", "alert_baselines", "tracked"):
        buckets = state[key]
        if not isinstance(buckets, dict) or not all(isinstance(bucket, dict) for bucket in buckets.values()):
            raise StoreError(f"state.json: invalid {key}")
    for key in ("alerts_sent", "unconfirmed_alerts"):
        if not all(_price(price) for bucket in state[key].values() for price in bucket.values()):
            raise StoreError("state.json: invalid remembered price")
    for bucket in state["alert_baselines"].values():
        if not all(price is None or _price(price) for price in bucket.values()):
            raise StoreError("state.json: invalid comparison price")
    for entry in state["tracked"].values():
        for field in ("first_price", "last_seen_price", "lowest_seen"):
            if entry.get(field) is not None and not _price(entry[field]):
                raise StoreError(f"state.json: invalid tracked {field}")
    return state


def alert_baseline_key(search: Search) -> str:
    alert = search.alert
    context = [
        search.id,
        search.window_start.isoformat(),
        search.window_end.isoformat(),
        search.nights,
        sorted(search.must_include),
        search.adults,
        search.codes,
        search.offer_filter,
        search.room_filter,
        alert and [alert.under, alert.again_cheaper_by, alert.recent_low, alert.discounted, alert.drop_pct],
    ]
    # The prefix keeps a digest from starting with a hotel term.
    return "0x" + hashlib.sha256(json.dumps(context).encode("utf-8")).hexdigest()


def prune_prices(prices: dict, today: date, keep: Collection[str] | None = None) -> dict:
    """Forget stays whose check-in has passed and, when keep is given, searches outside it."""
    kept = {}
    for search_id, stays in prices.items():
        if keep is not None and search_id not in keep:
            continue
        current = {key: price for key, price in stays.items() if (check_in_of(key) or today) >= today}
        if current:
            kept[search_id] = current
    return kept

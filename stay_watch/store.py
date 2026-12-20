from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path

from stay_watch import publication
from stay_watch.alerts import qualifies
from stay_watch.config import WEEKDAY_NAMES
from stay_watch.model import (
    Catalog,
    PriceAlert,
    Search,
    StayResult,
    TrackedTrip,
)
from stay_watch.rank import per_night
from stay_watch.render import describe, display_name


class StoreError(Exception):
    pass


def term_pattern(terms: Sequence[str]) -> re.Pattern[str] | None:
    """Each term is a stem. It matches the word it starts, plus that word's ending.

    Words in a multi-word term may be split by any whitespace, including NBSP.
    """
    parts: list[str] = []
    cleaned = sorted({term.strip() for term in terms if term and term.strip()}, key=len, reverse=True)
    for term in cleaned:
        words = [word for word in re.split(r"\s+", term) if word]
        if not words:
            continue
        body = r"\s+".join(re.escape(word) + r"[^\W\d_]*" for word in words)
        parts.append(r"(?<![\w])" + body)
    if not parts:
        return None
    return re.compile("|".join(parts), re.IGNORECASE)


def redact(value: object, terms: Sequence[str]) -> object:
    pattern = term_pattern(terms)
    if pattern is None:
        return value
    return _redact(value, pattern)


def _redact(value: object, pattern: re.Pattern[str]) -> object:
    if isinstance(value, str):
        return pattern.sub("the hotel", value)
    if isinstance(value, list):
        return [_redact(item, pattern) for item in value]
    if isinstance(value, dict):
        return {key: _redact(item, pattern) for key, item in value.items()}
    return value


def history_group(
    adults: int,
    codes: tuple[str, ...],
    offer_filter: tuple[str, ...] = (),
    room_filter: tuple[str, ...] = (),
) -> str:
    # Keep unambiguous deployed keys. A joined list cannot distinguish one
    # value containing a delimiter from two values. Never reuse that old series.
    groups = (codes, offer_filter, room_filter)
    if any(len(group) > 1 or any("," in item or ";" in item for item in group) for group in groups):
        encoded = json.dumps([adults, *groups], separators=(",", ":")).encode()
        return "v2:" + hashlib.sha256(encoded).hexdigest()
    return (
        f"adults={adults};codes={','.join(codes)};"
        f"offers={','.join(offer_filter)};rooms={','.join(room_filter)}"
    )


def default_state() -> dict:
    return {
        "alerts_sent": {},
        "alert_baselines": {},
        "tracked": {},
        "consecutive_failures": 0,
    }


def alert_baseline_key(search: Search) -> str:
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
        _alert_context(search.alert),
    ]
    return "0x" + hashlib.sha256(json.dumps(context).encode("utf-8")).hexdigest()


def prune_alert_baselines(baselines: dict, today: date, searches: Sequence[Search] | None) -> dict:
    if not isinstance(baselines, dict):
        return {}
    known = None if searches is None else {alert_baseline_key(search) for search in searches}
    kept: dict = {}
    for context, prices in baselines.items():
        if (known is not None and context not in known) or not isinstance(prices, dict):
            continue
        current = {}
        for stay_key, price in prices.items():
            check_in = check_in_of(str(stay_key))
            if check_in is not None and check_in >= today and (price is None or type(price) is int):
                current[stay_key] = price
        if current:
            kept[context] = current
    return kept


def check_in_of(stay_key: str) -> date | None:
    try:
        return date.fromisoformat(stay_key.split("_", 1)[0])
    except ValueError:
        return None


def flatten_alerts_sent(sent: object) -> dict:
    """Collapse a rule-bucket map to one price per stay, the lowest one stored."""
    if not isinstance(sent, dict):
        raise StoreError("state.json: alerts_sent must be an object")
    flat: dict = {}
    for search_id, bucket in sent.items():
        if not isinstance(bucket, dict):
            raise StoreError("state.json: invalid alerts_sent search bucket")
        stays: dict[str, int] = {}
        for key, value in bucket.items():
            if isinstance(value, dict):
                for stay_key, price in value.items():
                    _keep_lower(stays, stay_key, price)
            else:
                _keep_lower(stays, key, value)
        if stays:
            flat[str(search_id)] = stays
    return flat


def _keep_lower(stays: dict[str, int], stay_key: object, price: object) -> None:
    if type(price) is not int or price < 0:
        raise StoreError("state.json: invalid remembered price")
    key = str(stay_key)
    current = stays.get(key)
    if current is None or price < current:
        stays[key] = price


def _alert_context(alert: PriceAlert | None) -> list | None:
    if alert is None:
        return None
    return [alert.under, alert.again_cheaper_by, alert.recent_low, alert.discounted, alert.drop_pct]


def prune_alerts_sent(
    sent: dict, today: date, searches: Sequence[Search] | None, *, keep_muted: bool = False,
) -> dict:
    """Keep uncertain deliveries until check-in, even if a search is muted or removed and restored."""
    sent = flatten_alerts_sent(sent)
    known: dict[str, Search] | None = None
    if searches is not None:
        known = {search.id: search for search in searches}
    kept: dict = {}
    for search_id, stays in sent.items():
        if not keep_muted and known is not None and (search_id not in known or known[search_id].alert is None):
            continue
        if not isinstance(stays, dict):
            continue
        kept_stays = {}
        for stay_key, price in stays.items():
            check_in = check_in_of(str(stay_key))
            if check_in is not None and check_in < today:
                continue
            kept_stays[stay_key] = price
        if kept_stays:
            kept[search_id] = kept_stays
    return kept


def prune_tracked_state(tracked_state: dict, today: date, trips: Sequence[TrackedTrip] | None) -> dict:
    """Drop trips removed from the config, and trips whose check-in has passed."""
    if not isinstance(tracked_state, dict):
        return {}
    known = None if trips is None else {trip.id for trip in trips}
    kept: dict = {}
    for trip_id, entry in tracked_state.items():
        if not isinstance(entry, dict):
            continue
        if known is not None and trip_id not in known:
            continue
        check_in = check_in_of(str(trip_id))
        if check_in is not None and check_in < today:
            continue
        kept[trip_id] = entry
    return kept


def update_history(
    history: dict,
    group: str,
    observations: list[tuple[str, date, int | None, str | None, str | None]],
    timestamp: str,
    today: date,
) -> dict:
    updated = history.copy()
    _update_group(updated, group, observations, timestamp, today)
    return updated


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
    if not rows:
        return None
    price = rows[-1][1]
    return price if isinstance(price, int) else None


def trend_baseline(rows: list, current: int | None) -> int | None:
    numeric = [row[1] for row in rows if isinstance(row, list) and len(row) > 1 and isinstance(row[1], int)]
    if current is None or not numeric:
        return None
    if last_recorded_price(rows) != current:
        return numeric[-1]
    if len(numeric) >= 2:
        return numeric[-2]
    return None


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
    if quote is None:
        return {
            "price": None,
            "per_night": None,
            "recent_lowest": None,
            "original": None,
            "rooms_left": None,
            "offer_name": None,
            "room_name": None,
            "meal_plan": None,
            "cancel": None,
        }
    offer_name, room_name, meal, cancel = describe(result, catalog)
    return {
        "price": quote.price,
        "per_night": per_night(quote.price, result.stay.nights),
        "recent_lowest": quote.recent_lowest,
        "original": quote.original,
        "rooms_left": quote.rooms_left,
        "offer_name": offer_name,
        "room_name": room_name,
        "meal_plan": meal,
        "cancel": cancel,
    }


def build_latest(
    searches: list[tuple[Search, list[StayResult]]],
    catalog: Catalog,
    history: dict,
    scanned_at: datetime,
    tracked: list[tuple[TrackedTrip, StayResult]] | None = None,
    tracked_state: dict | None = None,
    *,
    config_revision: str | None = None,
) -> dict:
    payload_searches = []
    for search, results in searches:
        group = history_group(search.adults, search.codes, search.offer_filter, search.room_filter)
        bucket = history.get(group) if isinstance(history.get(group), dict) else {}
        stays = []
        for result in results:
            rows = bucket.get(result.stay.key) or []
            current = None if result.best is None else result.best.price
            previous = last_recorded_price(rows)
            stays.append(
                {
                    "key": result.stay.key,
                    "check_in": result.stay.check_in.isoformat(),
                    "check_out": result.stay.check_out.isoformat(),
                    "nights": result.stay.nights,
                    "sold_out": result.best is None,
                    "offer_count": result.offer_count,
                    "previous_price": trend_baseline(rows, current),
                    "alert_match": bool(search.alert is not None and qualifies(search.alert, result, previous)),
                    **describe_quote(catalog, result),
                }
            )
        payload_searches.append(
            {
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
                "history_key": group,
                "alert": alert_payload(search.alert),
                "stays": stays,
            }
        )
    return {
        "scanned_at": scanned_at.isoformat(timespec="seconds"),
        "config_revision": config_revision,
        "searches": payload_searches,
        "tracked": [_tracked_payload(item, catalog, history, tracked_state or {}) for item in tracked or []],
    }


def _tracked_payload(
    item: tuple[TrackedTrip, StayResult],
    catalog: Catalog,
    history: dict,
    tracked_state: dict,
) -> dict:
    trip, result = item
    group = history_group(trip.adults, trip.codes)
    bucket = history.get(group) if isinstance(history.get(group), dict) else {}
    rows = bucket.get(result.stay.key) or []
    current = None if result.best is None else result.best.price
    entry = tracked_state.get(trip.id) if isinstance(tracked_state.get(trip.id), dict) else {}
    return {
        "id": trip.id,
        "key": result.stay.key,
        "check_in": result.stay.check_in.isoformat(),
        "check_out": result.stay.check_out.isoformat(),
        "nights": result.stay.nights,
        "adults": trip.adults,
        "codes": list(trip.codes),
        "added": trip.added.isoformat(),
        "history_key": group,
        "sold_out": result.best is None,
        "offer_count": result.offer_count,
        **describe_quote(catalog, result),
        "previous_price": trend_baseline(rows, current),
        "first_price": entry.get("first_price"),
        "lowest_seen": entry.get("lowest_seen", current),
    }


def had_availability(latest: dict | None) -> bool:
    if not isinstance(latest, dict):
        return False
    for search in latest.get("searches") or []:
        if not isinstance(search, dict):
            continue
        for stay in search.get("stays") or []:
            if isinstance(stay, dict) and isinstance(stay.get("price"), int):
                return True
    for trip in latest.get("tracked") or []:
        if isinstance(trip, dict) and isinstance(trip.get("price"), int):
            return True
    return False


def _valid_timestamp(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return datetime.fromisoformat(value).tzinfo is not None
    except ValueError:
        return False


def _valid_point(row: object) -> bool:
    return (
        isinstance(row, list) and len(row) == 4 and _valid_timestamp(row[0])
        and (row[1] is None or (type(row[1]) is int and row[1] >= 0))
        and all(value is None or isinstance(value, str) for value in row[2:])
    )


def verify_legacy_history(history: dict, latest: dict) -> None:
    """Without a file revision, check each available comparison against the published scan."""
    if not _valid_timestamp(latest.get("scanned_at")):
        return
    scanned = datetime.fromisoformat(latest["scanned_at"])

    def check(group, stay):
        if not isinstance(group, str) or not isinstance(stay.get("key"), str):
            return
        rows = history.get(group, {}).get(stay["key"])
        if rows and (rows[-1][1] != stay.get("price") or datetime.fromisoformat(rows[-1][0]) > scanned):
            raise StoreError("history.json: last observation disagrees with latest.json")

    for search in latest.get("searches", []):
        for stay in search.get("stays", []):
            check(search.get("history_key"), stay)
    for trip in latest.get("tracked", []):
        check(trip.get("history_key"), trip)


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
        if not (self.data / "latest.json").is_file():
            return None
        latest = self._read("latest.json")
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
        return latest

    def load_history(self, *, expected_revision: str | None = None) -> dict:
        history = self._read("history.json", missing={}, expected_revision=expected_revision)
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

    def load_state(self) -> dict:
        loaded = self._read("state.json", missing={})
        if not isinstance(loaded, dict):
            raise StoreError("docs/data/state.json must be an object")
        state = default_state()
        state.update(loaded)
        try:
            state["consecutive_failures"] = max(0, int(state["consecutive_failures"] or 0))
        except (ValueError, TypeError, OverflowError):
            state["consecutive_failures"] = 0
        state["alerts_sent"] = flatten_alerts_sent(state["alerts_sent"])
        if "unconfirmed_alerts" in state:
            uncertain = flatten_alerts_sent(state.pop("unconfirmed_alerts"))
            if uncertain:
                state["unconfirmed_alerts"] = uncertain
        state.pop("last_digest_date", None)
        for key in ("seen_prices", "failure_notice_pending", "recovery_notice_pending"):
            if key in state and type(state[key]) is not bool:
                raise StoreError(f"state.json: invalid {key}")
        if "unconfirmed_notice" in state and state["unconfirmed_notice"] not in ("failure", "recovery"):
            raise StoreError("state.json: invalid unconfirmed_notice")
        for key in ("alert_baselines", "tracked"):
            if not isinstance(state[key], dict) or not all(isinstance(v, dict) for v in state[key].values()):
                raise StoreError(f"state.json: invalid {key}")
        for prices in state["alert_baselines"].values():
            if any(p is not None and (type(p) is not int or p < 0) for p in prices.values()):
                raise StoreError("state.json: invalid comparison price")
        for item in state["tracked"].values():
            for field in ("first_price", "last_seen_price", "lowest_seen"):
                price = item.get(field)
                if price is not None and (type(price) is not int or price < 0):
                    raise StoreError(f"state.json: invalid tracked {field}")
        return state

    def save_latest(self, payload: dict) -> None:
        self._write("latest.json", payload)

    def save_history(self, payload: dict) -> str:
        data = self._write("history.json", payload)
        return hashlib.sha256(data).hexdigest()

    def save_state(
        self,
        payload: dict,
        *,
        today: date | None = None,
        searches: Sequence[Search] | None = None,
        tracked: Sequence[TrackedTrip] | None = None,
    ) -> None:
        if today is not None:
            payload = payload.copy()
            if "unconfirmed_alerts" in payload:
                payload["unconfirmed_alerts"] = prune_alerts_sent(
                    payload["unconfirmed_alerts"], today, searches, keep_muted=True,
                )
            if isinstance(payload.get("alerts_sent"), dict):
                payload["alerts_sent"] = prune_alerts_sent(payload["alerts_sent"], today, searches)
            if isinstance(payload.get("alert_baselines"), dict):
                payload["alert_baselines"] = prune_alert_baselines(payload["alert_baselines"], today, searches)
            if isinstance(payload.get("tracked"), dict) or tracked is not None:
                raw = payload.get("tracked")
                payload["tracked"] = prune_tracked_state(raw if isinstance(raw, dict) else {}, today, tracked)
        self._write("state.json", payload)

    def _read(self, name: str, *, missing: dict | None = None, expected_revision: str | None = None) -> dict | None:
        path = self.data / name
        try:
            raw = path.read_bytes()
            if expected_revision is not None and hashlib.sha256(raw).hexdigest() != expected_revision:
                raise StoreError(f"{name} does not match latest.json")
            return json.loads(raw.decode("utf-8"))
        except FileNotFoundError:
            if expected_revision is not None:
                raise StoreError(f"{name} referenced by latest.json is missing") from None
            return missing
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise StoreError(f"docs/data/{name} is not valid JSON") from exc

    def _write(self, name: str, payload: dict) -> bytes:
        clean = payload if name == "state.json" else redact(payload, self.terms)
        if name == "latest.json":
            for section in ("searches", "tracked"):
                for row, public in zip(payload.get(section, []), clean.get(section, [])):
                    if any(row.get(k) != public.get(k) for k in ("id", "codes", "history_key")):
                        raise StoreError("refusing to alter an identity in latest.json")
        text = json.dumps(clean, ensure_ascii=False, indent=2) + "\n"
        pattern = term_pattern(self.terms)
        if pattern and pattern.search(text):
            raise StoreError(f"refusing to alter an identity or publish a hotel term in {name}")
        data = text.encode("utf-8")
        publication.replace_bytes(self._destination / name, data)
        return data

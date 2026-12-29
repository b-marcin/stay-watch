from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from abc import ABC, abstractmethod
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
from http.client import HTTPException
from pathlib import Path

from stay_watch.model import Catalog, OfferInfo, Quote, Stay

USER_AGENT = "stay-watch/1.0"
PAUSE_SECONDS = 1.0
ATTEMPTS = 3


class ProfitroomError(Exception):
    pass


@dataclass(frozen=True)
class HttpResult:
    status: int
    body: bytes


def urllib_fetcher(url: str) -> HttpResult:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return HttpResult(response.status, response.read())
    except urllib.error.HTTPError as exc:
        body = exc.read() if exc.fp is not None else b""
        return HttpResult(exc.code, body)


def availability_url(slug: str, stay: Stay, adults: int, codes: tuple[str, ...]) -> str:
    pairs = [
        ("checkIn", stay.check_in.isoformat()),
        ("checkOut", stay.check_out.isoformat()),
        ("occupancy[0][adults]", str(adults)),
        ("lang", "pl"),
        ("currency", "PLN"),
    ]
    for index, code in enumerate(codes):
        pairs.append((f"codes[{index}]", code))
    query = "&".join(
        f"{urllib.parse.quote(key, safe='[]')}={urllib.parse.quote(str(value), safe='')}"
        for key, value in pairs
    )
    safe_slug = urllib.parse.quote(slug, safe="")
    return f"https://booking.profitroom.com/api/{safe_slug}/availability?{query}"


def _money(value: object, field: str) -> int:
    if isinstance(value, dict):
        if "amount" not in value:
            raise ProfitroomError(f"missing {field} amount")
        currency = value.get("currency", "PLN")
        if not isinstance(currency, str) or currency.strip().upper() != "PLN":
            raise ProfitroomError(f"{field} is not in PLN")
        value = value["amount"]
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal, str)):
        raise ProfitroomError(f"bad {field}")
    if isinstance(value, str) and "_" in value:
        # Decimal silently strips underscores, even in malformed amounts like "_0".
        raise ProfitroomError(f"bad {field}")
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount < 0:
            raise ProfitroomError(f"bad {field}")
        grosze = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) * 100
        if grosze > 2**53 - 1:  # The dashboard requires a safe integer in grosze.
            raise ProfitroomError(f"bad {field}")
        return int(grosze)
    except (ArithmeticError, ValueError) as exc:
        raise ProfitroomError(f"bad {field}") from exc


def _optional_money(value: object, field: str) -> int | None:
    if value is None:
        return None
    return _money(value, field)


def _as_int(value: object) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, Decimal):
        if value.is_finite() and value.copy_abs() <= 2**53 - 1 and value == value.to_integral_value():
            return int(value)
        return None
    if isinstance(value, float):
        return int(value) if value.is_integer() else None
    if isinstance(value, str) and "_" not in value:
        try:
            return int(value)
        except ValueError:
            return None
    return None


def _matches_occupancy(source: dict, adults: int | None) -> bool:
    if adults is None or "occupancy" not in source:
        return True
    party = source["occupancy"]
    return (
        isinstance(party, dict)
        and _as_int(party.get("adults")) == adults
        and party.get("children") in (None, [], 0)
    )


def _parse_quote(item: object, stay: Stay, adults: int | None) -> Quote | None:
    if not isinstance(item, dict):
        return None
    proposal = item.get("proposal")
    if not isinstance(proposal, dict) or not _matches_occupancy(proposal, adults):
        return None
    offer_id = _as_int(proposal.get("OfferID"))
    room_id = _as_int(proposal.get("RoomID"))
    profile_id = _as_int(proposal.get("profileId"))
    if offer_id is None or room_id is None or profile_id is None:
        return None
    if "price" not in proposal or proposal.get("price") is None:
        return None
    try:
        price = _money(proposal["price"], "price")
        recent_lowest = _optional_money(proposal.get("recentLowestPrice"), "recentLowestPrice")
        original = _optional_money(proposal.get("originalPrice"), "originalPrice")
    except ProfitroomError:
        return None
    raw_stay = proposal.get("stay")
    if "stay" in proposal and (
        not isinstance(raw_stay, dict)
        or raw_stay.get("from") != stay.check_in.isoformat()
        or raw_stay.get("to") != stay.check_out.isoformat()
    ):
        return None
    if "roomCount" not in item or item.get("roomCount") is None:
        rooms_left = None
    else:
        rooms_left = _as_int(item.get("roomCount"))
        if rooms_left is None or rooms_left < 0:
            return None
    return Quote(
        stay=stay,
        offer_id=offer_id,
        room_id=room_id,
        price=price,
        recent_lowest=recent_lowest,
        original=original,
        rooms_left=rooms_left,
        profile_id=profile_id,
    )


def parse_availability(payload: object, stay: Stay, adults: int | None = None) -> tuple[list[Quote], int]:
    if not isinstance(payload, list):
        raise ProfitroomError("availability response is not a list")
    quotes: list[Quote] = []
    skipped = 0
    matched_party = False
    saw_proposal = False
    for block in payload:
        if not isinstance(block, dict) or not isinstance(block.get("proposals"), list):
            raise ProfitroomError("availability entry has no proposals")
        if not _matches_occupancy(block, adults):
            skipped += len(block["proposals"])
            continue
        matched_party = True
        for item in block["proposals"]:
            saw_proposal = True
            quote = _parse_quote(item, stay, adults)
            if quote is None:
                skipped += 1
            else:
                quotes.append(quote)
    if payload and not matched_party:
        raise ProfitroomError("availability response is for a different party")
    if saw_proposal and not quotes:
        raise ProfitroomError(f"no valid quotes ({skipped} proposals skipped)")
    return quotes, skipped


def _name_from_translations(translations: object) -> str | None:
    by_locale: dict[str, str] = {}
    if not isinstance(translations, list):
        return None
    for block in translations:
        if not isinstance(block, dict) or not isinstance(block.get("messages"), list):
            continue
        locale = block.get("locale")
        for message in block["messages"]:
            if (
                isinstance(message, dict)
                and message.get("fieldName") == "name"
                and isinstance(message.get("value"), str)
                and message["value"].strip()
            ):
                by_locale[str(locale)] = message["value"].strip()
                break
    return by_locale.get("pl") or by_locale.get("en")


def meal_plan_label(code: object) -> str:
    number = _as_int(code)
    if number == 19:
        return "breakfast"
    if number == 20:
        return "half board"
    return f"other (code {number})"


def cancel_label(profile: dict) -> str:
    kind = profile.get("type")
    if isinstance(kind, str) and kind.strip().lower() == "nonref":
        return "non-refundable"
    params = profile.get("params")
    if isinstance(params, dict):
        cancel_time = _as_int(params.get("cancelTime"))
        cancel_unit = params.get("cancelUnit")
        if cancel_time is not None and cancel_time >= 0 and isinstance(cancel_unit, str) and cancel_unit.strip():
            return f"free until {cancel_time} {cancel_unit.strip()} before"
        if "cancelTime" in params or "cancelUnit" in params:
            return "cancellation terms unavailable"
    if not isinstance(kind, str) or kind.strip().lower() in ("", "elastic"):
        return "cancellation terms unavailable"
    return "no free cancellation"


def parse_offers(payload: object) -> dict[int, OfferInfo]:
    if not isinstance(payload, list):
        raise ProfitroomError("offers response is not a list")
    offers: dict[int, OfferInfo] = {}
    for item in payload:
        if not isinstance(item, dict) or "id" not in item:
            raise ProfitroomError("offer is missing an id")
        offer_id = _as_int(item["id"])
        if offer_id is None:
            raise ProfitroomError("offer id is not an integer")
        name = _name_from_translations(item.get("translations")) or f"offer {offer_id}"
        attributes = item.get("attributes") if isinstance(item.get("attributes"), dict) else {}
        profiles = item.get("profiles") if isinstance(item.get("profiles"), list) else []
        labels: dict[int, str] = {}
        for profile in profiles:
            if not isinstance(profile, dict) or "profileId" not in profile:
                continue
            profile_id = _as_int(profile["profileId"])
            if profile_id is None:
                continue
            label = cancel_label(profile)
            if profile_id in labels and labels[profile_id] != label:
                label = "cancellation terms unavailable"
            labels[profile_id] = label
        offers[offer_id] = OfferInfo(
            name=name,
            meal_plan_label=meal_plan_label(attributes.get("mealPlanType")),
            cancel_label="cancellation terms unavailable",
            profile_cancels=tuple(labels.items()),
        )
    return offers


def parse_rooms(payload: object) -> dict[int, str]:
    if not isinstance(payload, list):
        raise ProfitroomError("rooms response is not a list")
    rooms: dict[int, str] = {}
    for item in payload:
        if not isinstance(item, dict) or "id" not in item:
            raise ProfitroomError("room is missing an id")
        room_id = _as_int(item["id"])
        if room_id is None:
            raise ProfitroomError("room id is not an integer")
        gallery = item.get("gallery") if isinstance(item.get("gallery"), dict) else {}
        title = gallery.get("title")
        name = _name_from_translations(item.get("translations"))
        if not name and isinstance(title, str):
            name = title.strip()
        rooms[room_id] = name or f"room {room_id}"
    return rooms


def _is_timeout(exc: BaseException) -> bool:
    # urllib wraps failures to connect, but not failures while reading.
    return isinstance(getattr(exc, "reason", exc), TimeoutError)


class FeedClient(ABC):
    """Parses what a source returns. scan.collect asks for each stay once."""

    skipped_proposals = 0

    @abstractmethod
    def _offers(self) -> object: ...

    @abstractmethod
    def _rooms(self) -> object: ...

    @abstractmethod
    def _availability(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> object: ...

    def catalog(self) -> Catalog:
        # Every scan or one-off search starts here.
        self.skipped_proposals = 0
        return Catalog(parse_offers(self._offers()), parse_rooms(self._rooms()))

    def quotes(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> list[Quote]:
        quotes, skipped = parse_availability(self._availability(stay, adults, codes), stay, adults)
        self.skipped_proposals += skipped
        return quotes


class ProfitroomClient(FeedClient):
    def __init__(self, slug: str, fetcher=None, sleep=None):
        self.slug = slug
        self.fetcher = fetcher or urllib_fetcher
        self.sleep = sleep or time.sleep
        self._requests = 0

    def _offers(self) -> object:
        return self._get_json(self._url("offers?status=1&lang=pl"))

    def _rooms(self) -> object:
        return self._get_json(self._url("rooms?lang=pl"))

    def _availability(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> object:
        return self._get_json(availability_url(self.slug, stay, adults, codes))

    def _url(self, path: str) -> str:
        safe_slug = urllib.parse.quote(self.slug, safe="")
        return f"https://booking.profitroom.com/api/{safe_slug}/{path}"

    def _get_json(self, url: str) -> object:
        body = self._get(url)
        try:
            return json.loads(body, parse_float=Decimal)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ProfitroomError("booking feed did not return JSON") from exc

    def _get(self, url: str) -> bytes:
        if self._requests:
            self.sleep(PAUSE_SECONDS)
        self._requests += 1
        last = "no response"
        for attempt in range(ATTEMPTS):
            if attempt:
                self.sleep(2 ** (attempt - 1))
            try:
                result = self.fetcher(url)
            except (OSError, HTTPException) as exc:
                last = "timed out" if _is_timeout(exc) else "connection failed"
                continue
            status = result.status
            if status == 429 or 500 <= status <= 599:
                last = f"HTTP {status}"
                continue
            if status != 200:
                raise ProfitroomError(f"booking feed returned HTTP {status}")
            return result.body
        raise ProfitroomError(f"booking feed failed after {ATTEMPTS} tries ({last})")


class FixtureClient(FeedClient):
    """Offline stand-in. Missing availability files are sold-out stays."""

    def __init__(self, directory: Path):
        self.directory = Path(directory)
        self.catalog()  # Unusable fixtures are an input error, not a failed scan.

    def _offers(self) -> object:
        return self._load("offers.json")

    def _rooms(self) -> object:
        return self._load("rooms.json")

    def _availability(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> object:
        name = f"availability_{stay.key}.json"
        return self._load(name) if (self.directory / name).is_file() else []

    def _load(self, name: str) -> object:
        return json.loads((self.directory / name).read_text(encoding="utf-8"), parse_float=Decimal)

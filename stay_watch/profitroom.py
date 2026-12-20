from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
from http.client import IncompleteRead
from pathlib import Path

from stay_watch.model import Catalog, OfferInfo, Quote, Stay

USER_AGENT = "stay-watch/1.0"
PAUSE_SECONDS = 1.0
ATTEMPTS = 3


class ProfitroomError(Exception):
    pass


class FeedChanged(Exception):
    """Every fetched stay was empty after a run that still had prices."""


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
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ProfitroomError(f"bad {field}")
    try:
        amount = Decimal(str(value))
        if not amount.is_finite() or amount < 0:
            raise ProfitroomError(f"bad {field}")
        grosze = (amount * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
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
    if isinstance(value, float):
        return int(value) if value.is_integer() else None
    if isinstance(value, str):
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
    if raw_stay is not None and (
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
    return f"other (code {code})"


def cancel_label(profile: dict) -> str:
    if profile.get("type") == "nonref":
        return "non-refundable"
    params = profile.get("params")
    if isinstance(params, dict):
        cancel_time = params.get("cancelTime")
        cancel_unit = params.get("cancelUnit")
        if cancel_time not in (None, "") and cancel_unit not in (None, ""):
            return f"free until {cancel_time} {cancel_unit} before"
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
        labels: list[tuple[int, str]] = []
        for profile in profiles:
            if not isinstance(profile, dict) or "profileId" not in profile:
                continue
            profile_id = _as_int(profile["profileId"])
            if profile_id is None:
                continue
            labels.append((profile_id, cancel_label(profile)))
        offers[offer_id] = OfferInfo(
            name=name,
            meal_plan_label=meal_plan_label(attributes.get("mealPlanType")),
            cancel_label="cancellation terms unavailable",
            profile_cancels=tuple(labels),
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
    if isinstance(exc, TimeoutError):
        return True
    reason = getattr(exc, "reason", None)
    return isinstance(reason, TimeoutError)


class ProfitroomClient:
    def __init__(self, slug: str, fetcher=None, sleep=None):
        self.slug = slug
        self.fetcher = fetcher or urllib_fetcher
        self.sleep = sleep or time.sleep
        self._cache: dict[tuple, list[Quote]] = {}
        self._requests = 0
        self.skipped_proposals = 0

    def catalog(self) -> Catalog:
        # Each scan or one-off search reads its catalog before fetching stays.
        self._cache.clear()
        self.skipped_proposals = 0
        offers = parse_offers(self._get_json(self._url("offers?status=1&lang=pl")))
        rooms = parse_rooms(self._get_json(self._url("rooms?lang=pl")))
        return Catalog(offers, rooms)

    def quotes(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> list[Quote]:
        key = (stay.key, adults, tuple(codes))
        if key not in self._cache:
            payload = self._get_json(availability_url(self.slug, stay, adults, codes))
            quotes, skipped = parse_availability(payload, stay, adults)
            self.skipped_proposals += skipped
            self._cache[key] = quotes
        return self._cache[key]

    def _url(self, path: str) -> str:
        safe_slug = urllib.parse.quote(self.slug, safe="")
        return f"https://booking.profitroom.com/api/{safe_slug}/{path}"

    def _get_json(self, url: str) -> object:
        body = self._get(url)
        try:
            return json.loads(body)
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
            except IncompleteRead:
                last = "incomplete response"
                continue
            except TimeoutError:
                last = "timed out"
                continue
            except urllib.error.URLError as exc:
                if _is_timeout(exc):
                    last = "timed out"
                    continue
                raise ProfitroomError("could not reach the booking feed") from exc
            except OSError:
                last = "timed out"
                continue
            status = result.status
            if status == 429 or 500 <= status <= 599:
                last = f"HTTP {status}"
                continue
            if status != 200:
                raise ProfitroomError(f"booking feed returned HTTP {status}")
            return result.body
        raise ProfitroomError(f"booking feed failed after 3 tries ({last})")


class FixtureClient:
    """Offline stand-in. Missing availability files are sold-out stays."""

    def __init__(self, directory: Path):
        self.directory = Path(directory)
        offers_path = self.directory / "offers.json"
        rooms_path = self.directory / "rooms.json"
        if not offers_path.is_file() or not rooms_path.is_file():
            raise ProfitroomError(f"fixtures in {self.directory} need offers.json and rooms.json")
        self._catalog = Catalog(
            parse_offers(json.loads(offers_path.read_text(encoding="utf-8"))),
            parse_rooms(json.loads(rooms_path.read_text(encoding="utf-8"))),
        )
        self._cache: dict[tuple, list[Quote]] = {}
        self.skipped_proposals = 0

    def catalog(self) -> Catalog:
        self._cache.clear()
        self.skipped_proposals = 0
        return self._catalog

    def quotes(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> list[Quote]:
        key = (stay.key, adults, tuple(codes))
        if key not in self._cache:
            path = self.directory / f"availability_{stay.check_in.isoformat()}_{stay.check_out.isoformat()}.json"
            if path.is_file():
                payload = json.loads(path.read_text(encoding="utf-8"))
                quotes, skipped = parse_availability(payload, stay, adults)
                self.skipped_proposals += skipped
                self._cache[key] = quotes
            else:
                self._cache[key] = []
        return self._cache[key]

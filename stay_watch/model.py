from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import date, timedelta
from urllib.parse import quote


@dataclass(frozen=True)
class Stay:
    check_in: date
    check_out: date

    @property
    def nights(self) -> int:
        return (self.check_out - self.check_in).days

    @property
    def key(self) -> str:
        return f"{self.check_in.isoformat()}_{self.check_out.isoformat()}"

    def covers_weekday(self, weekday: int) -> bool:
        day = self.check_in
        while day < self.check_out:
            if day.weekday() == weekday:
                return True
            day += timedelta(days=1)
        return False


@dataclass(frozen=True)
class Quote:
    stay: Stay
    offer_id: int
    room_id: int
    price: int
    recent_lowest: int | None
    original: int | None
    rooms_left: int | None
    profile_id: int


@dataclass(frozen=True)
class OfferInfo:
    name: str
    meal_plan_label: str
    cancel_label: str
    profile_cancels: tuple[tuple[int, str], ...] = ()

    def cancel_for(self, profile_id: int) -> str:
        for pid, label in self.profile_cancels:
            if pid == profile_id:
                return label
        return self.cancel_label


@dataclass(frozen=True)
class Catalog:
    offers: dict[int, OfferInfo]
    rooms: dict[int, str]


@dataclass(frozen=True)
class PriceAlert:
    under: int  # grosze, exclusive upper bound on the stay total
    again_cheaper_by: int  # grosze, >= 0
    recent_low: bool
    discounted: bool
    drop_pct: int | None  # 1..100


def tracked_id(check_in: date, check_out: date, adults: int, codes: tuple[str, ...]) -> str:
    """Id is the stay, the party, and any promo codes, so a trip is tracked once."""
    base = f"{check_in.isoformat()}_{check_out.isoformat()}_a{adults}"
    if len(codes) > 1 or (codes and "-" in codes[0]):
        encoded = "|".join(quote(code, safe="!~*'()") for code in codes)
        return f"{base}_v2_{encoded}"
    if codes:
        return f"{base}_c{codes[0]}"
    return base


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


@dataclass(frozen=True)
class TrackedTrip:
    id: str
    stay: Stay
    adults: int
    codes: tuple[str, ...]
    added: date

    @property
    def history_key(self) -> str:
        return history_group(self.adults, self.codes)


@dataclass(frozen=True)
class Search:
    id: str
    name: str | None
    window_start: date
    window_end: date
    nights: int
    must_include: frozenset[int]
    adults: int
    top: int | None
    codes: tuple[str, ...]
    offer_filter: tuple[str, ...]
    room_filter: tuple[str, ...]
    alert: PriceAlert | None

    @property
    def history_key(self) -> str:
        return history_group(self.adults, self.codes, self.offer_filter, self.room_filter)


@dataclass(frozen=True)
class StayResult:
    stay: Stay
    best: Quote | None
    offer_count: int


@dataclass(frozen=True)
class AlertHit:
    search_id: str
    stay_result: StayResult
    previous_price: int | None
    last_emailed: int | None

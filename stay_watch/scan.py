"""Plan one request per stay, party and code list, then rank its observations."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from typing import Protocol

from stay_watch.config import WatchConfig
from stay_watch.model import Catalog, Quote, Search, Stay, StayResult, TrackedTrip
from stay_watch.plan import candidate_stays
from stay_watch.rank import rank_search, rank_stay
from stay_watch.render import describe
from stay_watch.store import history_group


class QuoteSource(Protocol):
    def catalog(self) -> Catalog: ...
    def quotes(self, stay: Stay, adults: int, codes: tuple[str, ...]) -> list[Quote]: ...


@dataclass
class Scan:
    catalog: Catalog
    searches: list[tuple[Search, list[StayResult]]]
    tracked: list[tuple[TrackedTrip, StayResult]]
    saw_price: bool
    suspect_empty: bool


def collect(config: WatchConfig, client: QuoteSource, today: date) -> Scan:
    planned = [(s, candidate_stays(s, today)) for s in config.searches]
    active = [trip for trip in config.tracked if trip.stay.check_in >= today]
    requests = dict.fromkeys((stay, s.adults, s.codes) for s, stays in planned for stay in stays)
    search_count = len(requests)
    requests.update(dict.fromkeys((trip.stay, trip.adults, trip.codes) for trip in active))
    catalog = client.catalog() if requests else Catalog({}, {})
    quotes = {key: client.quotes(*key) for key in requests}
    # Explicit zero-room proposals are valid observations. No proposals at all
    # across a wide search may be an outage if that feed has previously worked.
    saw_price = any(q.rooms_left != 0 for group in quotes.values() for q in group)
    suspect_empty = (search_count or len(requests)) >= 5 and not any(quotes.values())
    ranked = []
    for search, stays in planned:
        by_date = {stay.key: quotes[stay, search.adults, search.codes] for stay in stays}
        ranked.append((search, rank_search(search, stays, by_date, catalog)))
    tracked = [
        (trip, rank_stay(trip.stay, quotes[trip.stay, trip.adults, trip.codes], catalog))
        for trip in active
    ]
    return Scan(catalog, ranked, tracked, saw_price, suspect_empty)


def observations(scan: Scan) -> dict[str, dict]:
    groups: dict[str, dict] = {}

    def add(group: str, result: StayResult) -> None:
        bucket = groups.setdefault(group, {})
        key = result.stay.key
        if key in bucket:
            return
        if result.best is None:
            bucket[key] = (key, result.stay.check_in, None, None, None)
        else:
            offer, room, _, _ = describe(result, scan.catalog)
            bucket[key] = (key, result.stay.check_in, result.best.price, offer, room)

    for search, results in scan.searches:
        group = history_group(search.adults, search.codes, search.offer_filter, search.room_filter)
        for result in results:
            add(group, result)
    for trip, result in scan.tracked:
        add(history_group(trip.adults, trip.codes), result)
    return groups

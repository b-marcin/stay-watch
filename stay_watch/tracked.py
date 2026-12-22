from __future__ import annotations

from stay_watch.model import StayResult, TrackedTrip


def remember_tracked(trip: TrackedTrip, result: StayResult, entry: dict | None) -> dict:
    """A tracking period begins with its first scan, even if a search saw this stay earlier."""
    price = None if result.best is None else result.best.price
    added = trip.added.isoformat()
    if entry is None or entry.get("added") != added:
        entry = {"first_price": price, "lowest_seen": price}
    known = (entry.get("first_price"), entry.get("last_seen_price"), entry.get("lowest_seen"), price)
    return {
        "added": added,
        "first_price": entry.get("first_price"),
        "last_seen_price": price,
        "lowest_seen": min((value for value in known if value is not None), default=None),
    }

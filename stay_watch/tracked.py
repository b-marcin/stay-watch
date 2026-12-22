from __future__ import annotations

from stay_watch.model import StayResult, TrackedTrip


def remember_tracked(trip: TrackedTrip, result: StayResult, entry: dict | None) -> dict:
    """A tracking period begins with its first scan, even if a search saw this stay earlier."""
    price = None if result.best is None else result.best.price
    added = trip.added.isoformat()
    if entry is None or entry.get("added") != added:
        entry = {"first_price": price, "lowest_seen": price}
    seen = [value for value in (entry["lowest_seen"], price) if value is not None]
    return {
        "added": added,
        "first_price": entry["first_price"],
        "last_seen_price": price,
        "lowest_seen": min(seen, default=None),
    }

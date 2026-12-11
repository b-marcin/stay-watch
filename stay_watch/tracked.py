from __future__ import annotations

from stay_watch.model import StayResult, TrackedTrip


def remember_tracked(trip: TrackedTrip, result: StayResult, entry: dict | None, rows: list) -> dict:
    """A tracking period begins with its first scan, even if a search saw this stay earlier."""
    price = None if result.best is None else result.best.price
    added = trip.added.isoformat()
    if not isinstance(entry, dict) or entry.get("added", added) != added or "first_price" not in entry:
        entry = {}
    low = entry.get("lowest_seen")
    if entry and "lowest_seen" not in entry:
        # Legacy entries recorded a date only. Keep known prices from that period.
        prices = [row[1] for row in rows if row[0][:10] >= added and row[1] is not None]
        if entry["first_price"] is not None:
            prices.append(entry["first_price"])
        low = min(prices, default=None)
    if price is not None and (low is None or price < low):
        low = price
    return {
        "added": added,
        "first_price": entry.get("first_price", price),
        "last_seen_price": price,
        "lowest_seen": low,
    }

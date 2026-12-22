from __future__ import annotations

from collections.abc import Mapping

from stay_watch.model import AlertHit, PriceAlert, Search, StayResult


def qualifies(alert: PriceAlert, result: StayResult, previous_price: int | None) -> bool:
    quote = result.best
    if quote is None:
        return False
    price = quote.price
    if price >= alert.under:
        return False
    if alert.recent_low and (quote.recent_lowest is None or price >= quote.recent_lowest):
        return False
    if alert.discounted and (quote.original is None or price >= quote.original):
        return False
    if alert.drop_pct is not None:
        if previous_price is None or previous_price <= 0:
            return False
        if (previous_price - price) * 100 < alert.drop_pct * previous_price:
            return False
    return True


def evaluate(
    search: Search,
    results: list[StayResult],
    previous_prices: Mapping[str, int | None],
    sent: Mapping[str, int],
    unconfirmed: Mapping[str, int],
) -> list[AlertHit]:
    """Stays to email now.

    A stay repeats only when it is at least ``again_cheaper_by`` below every
    price already emailed for it, whether or not that delivery was confirmed.
    """
    alert = search.alert
    if alert is None:
        return []
    hits: list[AlertHit] = []
    for result in results:
        key = result.stay.key
        previous = previous_prices.get(key)
        if not qualifies(alert, result, previous):
            continue
        price = result.best.price
        emailed = [prices[key] for prices in (sent, unconfirmed) if key in prices]
        if all(price < last and last - price >= alert.again_cheaper_by for last in emailed):
            hits.append(AlertHit(search.id, result, previous, sent.get(key)))
    return hits

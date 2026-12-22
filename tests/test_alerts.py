from stay_watch.alerts import evaluate, qualifies
from stay_watch.model import StayResult
from tests.support import make_alert, make_quote, make_search, stay


def result(price, **quote_overrides):
    quote = None if price is None else make_quote(price, **quote_overrides)
    return StayResult(stay("2026-12-04", "2026-12-06"), quote, 0 if quote is None else 1)


def test_a_stay_at_or_above_under_never_qualifies():
    juicy = dict(recent_lowest=10_000, original=9_000)
    at_limit = result(1_200, **juicy)
    above = result(1_201, **juicy)
    previous = 5_000
    gated = make_alert(under=1_200, recent_low=True, discounted=True, drop_pct=50)
    plain = make_alert(under=1_200)
    for alert in (gated, plain):
        assert not qualifies(alert, at_limit, previous)
        assert not qualifies(alert, above, previous)
        assert not qualifies(alert, result(None), previous)
    search = make_search(alert=gated)
    assert evaluate(search, [at_limit, above], {at_limit.stay.key: previous}, {}, {}) == []


def test_require_filters_narrow_and_a_plain_limit_does_not():
    cheap = result(1_000)
    assert qualifies(make_alert(under=2_000), cheap, None)

    recent = make_alert(under=2_000, recent_low=True)
    assert not qualifies(recent, result(1_000, recent_lowest=None), None)
    assert not qualifies(recent, result(1_000, recent_lowest=1_000), None)
    assert qualifies(recent, result(1_000, recent_lowest=1_001), None)

    discounted = make_alert(under=2_000, discounted=True)
    assert not qualifies(discounted, result(1_000, original=None), None)
    assert qualifies(discounted, result(1_000, original=1_500), None)

    dropped = make_alert(under=200_000, drop_pct=10)
    assert not qualifies(dropped, result(90_000), None)
    assert not qualifies(dropped, result(90_000), 0)
    assert not qualifies(dropped, result(90_001), 100_000)
    assert not qualifies(dropped, result(100_000), 100_000)
    assert qualifies(dropped, result(90_000), 100_000)


def repeats(price, *, sent=None, unconfirmed=None, margin=50):
    search = make_search(alert=make_alert(under=2_000, again_cheaper_by=margin))
    key = result(price).stay.key
    ledgers = [{} if last is None else {key: last} for last in (sent, unconfirmed)]
    return evaluate(search, [result(price)], {key: None}, *ledgers)


def test_again_cheaper_by_compares_with_the_last_emailed_price():
    [first] = repeats(1_100)
    assert first.last_emailed is None
    assert repeats(1_080, sent=1_100) == []
    assert repeats(1_150, sent=1_100) == []
    [cheaper] = repeats(1_050, sent=1_100)
    assert cheaper.last_emailed == 1_100


def test_an_unconfirmed_delivery_holds_back_a_repeat_but_is_not_reported_as_emailed():
    assert repeats(1_080, sent=1_500, unconfirmed=1_100) == []
    assert repeats(1_080, sent=1_100, unconfirmed=1_500) == []
    [hit] = repeats(1_050, unconfirmed=1_100)
    assert hit.last_emailed is None


def test_discounted_requires_a_real_saving():
    alert = make_alert(discounted=True)
    for original in (0, 999, 1_000):
        assert not qualifies(alert, result(1_000, original=original), None)
    assert qualifies(alert, result(1_000, original=1_001), None)


def test_margin_zero_stays_silent_at_the_same_price_and_emails_one_grosz_lower():
    assert repeats(1_100, sent=1_100, margin=0) == []
    [lower] = repeats(1_099, sent=1_100, margin=0)
    assert lower.last_emailed == 1_100


def test_a_search_without_an_alert_sends_nothing():
    assert evaluate(make_search(alert=None), [result(1)], {}, {}, {}) == []

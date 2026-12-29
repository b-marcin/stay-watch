import json
import socket
import urllib.error
from datetime import date
from http.client import BadStatusLine, IncompleteRead, RemoteDisconnected
from pathlib import Path

import pytest

from stay_watch.config import WatchConfig
from stay_watch.model import Catalog, Stay, StayResult
from stay_watch.profitroom import (
    FixtureClient,
    HttpResult,
    ProfitroomClient,
    ProfitroomError,
    availability_url,
    parse_availability,
    parse_offers,
    parse_rooms,
    urllib_fetcher,
)
from stay_watch.rank import rank_search
from stay_watch.render import describe
from stay_watch.scan import collect
from tests.support import make_quote, make_search

FIXTURES = Path(__file__).parent / "fixtures"
STAY = Stay(date(2026, 12, 4), date(2026, 12, 6))


def test_fixture_cheapest_price_and_sold_out():
    offers = parse_offers(json.loads((FIXTURES / "offers.json").read_text(encoding="utf-8")))
    rooms = parse_rooms(json.loads((FIXTURES / "rooms.json").read_text(encoding="utf-8")))
    catalog_offers = offers
    catalog = Catalog(catalog_offers, rooms)
    dec, _skipped = parse_availability(
        json.loads((FIXTURES / "availability_2026-12-04_2026-12-06.json").read_text(encoding="utf-8")),
        STAY,
    )
    ranked = rank_search(make_search(), [STAY], {STAY.key: dec}, catalog)
    assert ranked[0].best is not None
    assert ranked[0].best.price == 127_000
    assert ranked[0].best.rooms_left == 13
    assert catalog.offers[ranked[0].best.offer_id].name == "Oferta bezzwrotna"
    assert catalog.offers[ranked[0].best.offer_id].meal_plan_label == "breakfast"
    assert catalog.offers[ranked[0].best.offer_id].cancel_for(ranked[0].best.profile_id) == "non-refundable"
    assert catalog.rooms[ranked[0].best.room_id] == "Standard Room"
    assert ranked[0].offer_count == 3

    jan_stay = Stay(date(2027, 1, 8), date(2027, 1, 10))
    jan, _skipped = parse_availability(
        json.loads((FIXTURES / "availability_2027-01-08_2027-01-10.json").read_text(encoding="utf-8")),
        jan_stay,
    )
    jan_ranked = rank_search(make_search(), [jan_stay], {jan_stay.key: jan}, catalog)
    assert jan_ranked[0].best.price == 152_400

    sold, sold_skipped = parse_availability(
        json.loads((FIXTURES / "availability_soldout_2026-12-15_2026-12-17.json").read_text(encoding="utf-8")),
        Stay(date(2026, 12, 15), date(2026, 12, 17)),
    )
    assert sold == []
    assert sold_skipped == 0
    sold_ranked = rank_search(
        make_search(must_include=frozenset()),
        [Stay(date(2026, 12, 15), date(2026, 12, 17))],
        {"2026-12-15_2026-12-17": sold},
        catalog,
    )
    assert sold_ranked[0].best is None
    assert sold_ranked[0].offer_count == 0


def test_offer_and_room_labels():
    offers = parse_offers(json.loads((FIXTURES / "offers.json").read_text(encoding="utf-8")))
    rooms = parse_rooms(json.loads((FIXTURES / "rooms.json").read_text(encoding="utf-8")))
    assert offers[383732].meal_plan_label == "half board"
    assert offers[383732].cancel_for(147793) == "free until 3 days before"
    assert offers[856556].meal_plan_label == "other (code 176)"
    assert offers[856556].name.startswith("Jesienny relaks")
    assert rooms[259790] == "Superior"
    assert rooms[210306] == "Apartament Family"


def test_an_unknown_profile_does_not_inherit_another_rates_free_cancellation():
    offers = parse_offers([{"id": 1, "profiles": [
        {"profileId": 2, "params": {"cancelTime": 3, "cancelUnit": "days"}},
    ]}])
    assert offers[1].cancel_for(2) == "free until 3 days before"
    assert offers[1].cancel_for(3) == "cancellation terms unavailable"


def test_the_dashboard_recognizes_every_unavailable_term():
    known = json.loads((FIXTURES / "unavailable-terms.json").read_text(encoding="utf-8"))
    result = StayResult(STAY, make_quote(1000, STAY), 1)
    described = [describe(result, Catalog(offers, {})) for offers in ({}, parse_offers([{"id": 1}]))]
    assert {meal for _offer, _room, meal, _cancel in described} == set(known["meal_plan"])
    assert {cancel for *_rest, cancel in described} == set(known["cancel"])


def test_nonrefundable_profile_cannot_advertise_free_cancellation():
    offers = parse_offers([{"id": 1, "profiles": [
        {"profileId": 2, "type": "nonref", "params": {"cancelTime": 0, "cancelUnit": "days"}},
    ]}])
    assert offers[1].cancel_for(2) == "non-refundable"


def test_nonrefundable_type_tolerates_case_and_padding_like_other_feed_fields():
    offers = parse_offers([{"id": 1, "profiles": [
        {"profileId": 2, "type": " NonRef ", "params": {"cancelTime": 3, "cancelUnit": "days"}},
    ]}])
    assert offers[1].cancel_for(2) == "non-refundable"


def test_malformed_numeric_strings_cannot_assign_another_rates_terms():
    offers = parse_offers([{"id": 1, "profiles": [
        {"profileId": "1_2", "params": {"cancelTime": 7, "cancelUnit": "days"}},
        {"profileId": 12, "type": "nonref"},
        {"profileId": 13, "params": {"cancelTime": "1_0", "cancelUnit": "days"}},
    ]}])
    assert offers[1].cancel_for(12) == "non-refundable"
    assert offers[1].cancel_for(13) == "cancellation terms unavailable"


@pytest.mark.parametrize("time, unit", [(False, "days"), (-1, "days"), ("3", " "), ("3", ["days"])])
def test_invalid_deadlines_do_not_advertise_free_cancellation(time, unit):
    profile = {"profileId": 2, "type": "elastic", "params": {"cancelTime": time, "cancelUnit": unit}}
    offers = parse_offers([{"id": 1, "profiles": [profile]}])
    assert offers[1].cancel_for(2) == "cancellation terms unavailable"


def test_malformed_translation_does_not_hide_the_fallback_offer_name():
    offers = parse_offers([{"id": 1, "translations": [
        {"locale": "pl", "messages": 1},
        {"locale": "en", "messages": [{"fieldName": "name", "value": "Breakfast"}]},
    ]}])
    assert offers[1].name == "Breakfast"


@pytest.mark.parametrize("bad_name", ["   ", ["invalid"], {"text": "invalid"}])
def test_unusable_polish_names_fall_back_to_the_english_translation(bad_name):
    listing = {"id": 1, "translations": [
        {"locale": "pl", "messages": [{"fieldName": "name", "value": bad_name}]},
        {"locale": "en", "messages": [{"fieldName": "name", "value": "Suite"}]},
    ]}
    assert parse_offers([listing])[1].name == parse_rooms([listing])[1] == "Suite"


def test_numeric_meal_plan_strings_match_the_corresponding_codes():
    offers = parse_offers([{"id": 1, "attributes": {"mealPlanType": "19"}},
                           {"id": 2, "attributes": {"mealPlanType": "20"}}])
    assert offers[1].meal_plan_label == "breakfast"
    assert offers[2].meal_plan_label == "half board"


@pytest.mark.parametrize("code", ["", "unknown", False, [], {"id": 19}, 19.5])
def test_malformed_meal_codes_are_unavailable_for_comparison(code):
    offers = parse_offers([{"id": 1, "attributes": {"mealPlanType": code}}])
    assert offers[1].meal_plan_label == "other (code None)"


@pytest.mark.parametrize("params", [None, {}, "unknown"])
def test_a_missing_flexible_deadline_is_not_a_known_cancellation_policy(params):
    offers = parse_offers([{"id": 1, "profiles": [
        {"profileId": 2, "type": "elastic", "params": params},
    ]}])
    assert offers[1].cancel_for(2) == "cancellation terms unavailable"


@pytest.mark.parametrize("profile", [{}, {"type": " "}, {"type": []}, {"params": {"cancelTime": None}}])
def test_a_profile_id_alone_does_not_establish_a_cancellation_policy(profile):
    offers = parse_offers([{"id": 1, "profiles": [{"profileId": 2, **profile}]}])
    assert offers[1].cancel_for(2) == "cancellation terms unavailable"


def test_conflicting_profile_deadlines_cannot_depend_on_catalog_order():
    flexible = {"profileId": 2, "params": {"cancelTime": 3, "cancelUnit": "days"}}
    fixed = {"profileId": 2, "type": "nonref"}
    for profiles in ([flexible, fixed], [fixed, flexible], [flexible, fixed, flexible]):
        offers = parse_offers([{"id": 1, "profiles": profiles}])
        assert offers[1].cancel_for(2) == "cancellation terms unavailable"
    offers = parse_offers([{"id": 1, "profiles": [flexible, flexible]}])
    assert offers[1].cancel_for(2) == "free until 3 days before"


@pytest.mark.parametrize("parse", [parse_offers, parse_rooms])
def test_a_fractional_catalog_id_cannot_overwrite_another_listing(parse):
    with pytest.raises(ProfitroomError):
        parse([{"id": 1}, {"id": 1.5}])


def test_money_and_names_from_minimal_payloads():
    stay = STAY
    quotes, skipped = parse_availability(
        [
            {
                "proposals": [
                    {
                        "proposal": {
                            "OfferID": 1,
                            "RoomID": 2,
                            "price": {"amount": 10.5, "currency": "PLN"},
                            "originalPrice": 12,
                            "recentLowestPrice": None,
                            "profileId": 9,
                        },
                        "roomCount": 1,
                    }
                ]
            }
        ],
        stay,
    )
    assert skipped == 0
    assert quotes[0].price == 1050
    assert quotes[0].original == 1200
    assert quotes[0].recent_lowest is None
    assert parse_rooms([{"id": 7, "gallery": {"title": "Loft"}, "translations": []}]) == {7: "Loft"}
    assert parse_rooms([{"id": 7, "gallery": {"title": "   "}}]) == {7: "room 7"}


def _item(price=500, rooms=3, profile=9, stay=None):
    proposal = {
        "OfferID": 1,
        "RoomID": 2,
        "price": None if price is None else {"amount": price, "currency": "PLN"},
        "profileId": profile,
        "recentLowestPrice": None,
        "originalPrice": None,
    }
    if stay is not False:
        proposal["stay"] = {"from": "2026-12-04", "to": "2026-12-06"} if stay is None else stay
    item = {"proposal": proposal}
    if rooms is not None:
        item["roomCount"] = rooms
    return item


def test_bad_proposals_are_skipped_and_a_missing_room_count_is_kept():
    null_price = _item(price=None)
    wrong_dates = _item(stay={"from": "2026-01-01", "to": "2026-01-03"})
    null_profile = _item()
    null_profile["proposal"]["profileId"] = None
    missing_rooms = _item(price=400, rooms=None)
    good = _item(price=500, rooms=2)
    quotes, skipped = parse_availability(
        [{"proposals": [null_price, {"proposal": "nope"}, wrong_dates, null_profile, missing_rooms, good]}],
        STAY,
    )
    assert skipped == 4
    assert [quote.price for quote in quotes] == [40_000, 50_000]
    assert quotes[0].rooms_left is None
    assert quotes[1].rooms_left == 2
    assert quotes[0].stay == STAY


def test_no_valid_quotes_from_a_non_empty_list_is_an_error():
    with pytest.raises(ProfitroomError, match="no valid quotes"):
        parse_availability([{"proposals": [_item(price=None)]}], STAY)


@pytest.mark.parametrize("field", ["price", "recentLowestPrice", "originalPrice"])
@pytest.mark.parametrize("money", [
    {"amount": "NaN", "currency": "PLN"},
    {"amount": 100, "currency": "EUR"},
    {"amount": "-0.001", "currency": "PLN"},
], ids=["not-a-number", "foreign-currency", "negative-amount"])
def test_invalid_money_skips_only_its_proposal(field, money):
    invalid = _item(price=100)
    invalid["proposal"][field] = money
    quotes, skipped = parse_availability([{"proposals": [invalid, _item(price=500)]}], STAY)
    assert [quote.price for quote in quotes] == [50_000]
    assert skipped == 1


def test_zero_inventory_is_sold_out_and_negative_inventory_is_invalid():
    unavailable = _item(price=10, rooms=0)
    quotes, skipped = parse_availability([{"proposals": [unavailable]}], STAY)
    catalog = Catalog({}, {})
    assert rank_search(make_search(), [STAY], {STAY.key: quotes}, catalog)[0].best is None
    assert skipped == 0
    quotes, skipped = parse_availability(
        [{"proposals": [unavailable, _item(price=15, rooms=-1), _item(price=500, rooms=None)]}], STAY
    )
    best = rank_search(make_search(), [STAY], {STAY.key: quotes}, catalog)[0].best
    assert best is not None and best.price == 50_000
    assert skipped == 1


def test_invalid_room_count_cannot_underprice_a_valid_stay():
    quotes, skipped = parse_availability(
        [{"proposals": [_item(price=10, rooms="0_1"), _item(price=500, rooms="2")]}], STAY
    )
    assert [(q.price, q.rooms_left) for q in quotes] == [(50_000, 2)]
    assert skipped == 1


def test_a_malformed_stay_cannot_win_over_a_quote_for_the_requested_dates():
    quotes, skipped = parse_availability(
        [{"proposals": [_item(price=100, stay="different dates"), _item(price=500, stay=False)]}], STAY
    )
    assert [quote.price for quote in quotes] == [50_000]
    assert skipped == 1


@pytest.mark.parametrize("bad_price", ["_0", "1__0", "90.0_", "99999999999999.99"])
def test_an_unusable_total_cannot_displace_a_displayable_price(bad_price):
    quotes, skipped = parse_availability([{"proposals": [_item(price=bad_price), _item(price=500)]}], STAY)
    assert [quote.price for quote in quotes] == [50_000]
    assert skipped == 1


def test_an_explicit_null_stay_cannot_win_over_a_quote_for_the_requested_dates():
    unknown = _item(price=10)
    unknown["proposal"]["stay"] = None
    quotes, skipped = parse_availability([{"proposals": [unknown, _item(price=500)]}], STAY)
    assert [quote.price for quote in quotes] == [50_000]
    assert skipped == 1


def test_only_quotes_for_the_requested_party_can_win():
    wrong_adults = _item(price=100)
    wrong_adults["proposal"]["occupancy"] = {"adults": 1, "children": []}
    with_child = _item(price=200)
    with_child["proposal"]["occupancy"] = {"adults": 2, "children": [5]}
    payload = [
        {"occupancy": {"adults": 3}, "proposals": [_item(price=300)]},
        {"occupancy": {"adults": 2}, "proposals": [wrong_adults, with_child, _item(price=500)]},
    ]
    client = ProfitroomClient("examplehotel", fetcher=lambda url: HttpResult(200, json.dumps(payload).encode()))
    assert [quote.price for quote in client.quotes(STAY, 2, ())] == [50_000]
    assert client.skipped_proposals == 3


def test_another_partys_availability_is_not_a_sellout_or_a_valid_price():
    with pytest.raises(ProfitroomError):
        FixtureClient(FIXTURES).quotes(STAY, 4, ())
    payload = b'[{"occupancy":{"adults":1},"proposals":[]}]'
    client = ProfitroomClient("examplehotel", fetcher=lambda url: HttpResult(200, payload))
    with pytest.raises(ProfitroomError):
        client.quotes(STAY, 2, ())


def test_bad_availability_is_a_clear_error():
    with pytest.raises(ProfitroomError):
        parse_availability({"proposals": []}, STAY)


def test_availability_url_keeps_brackets_and_codes():
    url = availability_url("examplehotel", STAY, 2, ("NEWS", "TEN OFF"))
    assert url.startswith("https://booking.profitroom.com/api/examplehotel/availability?")
    assert "checkIn=2026-12-04" in url
    assert "checkOut=2026-12-06" in url
    assert "occupancy[0][adults]=2" in url
    assert "codes[0]=NEWS" in url
    assert "codes[1]=TEN%20OFF" in url
    assert "lang=pl" in url
    assert "currency=PLN" in url


def test_client_pauses_and_retries_then_parses():
    calls = []
    sleeps = []

    def fetcher(url):
        calls.append(url)
        if "offers" in url and len([item for item in calls if "offers" in item]) == 1:
            return HttpResult(429, b"")
        if "offers" in url:
            return HttpResult(200, b"[]")
        if "rooms" in url:
            return HttpResult(200, b"[]")
        raise AssertionError(url)

    client = ProfitroomClient("examplehotel", fetcher=fetcher, sleep=sleeps.append)
    catalog = client.catalog()
    assert catalog.offers == {}
    assert catalog.rooms == {}
    assert sleeps[0] == 1


def test_client_fails_clearly_on_404_and_gives_up_on_500():
    calls = []

    def missing(url):
        calls.append(url)
        return HttpResult(404, b"no")

    client = ProfitroomClient("examplehotel", fetcher=missing, sleep=lambda _seconds: None)
    with pytest.raises(ProfitroomError, match="404"):
        client.catalog()
    assert len(calls) == 1

    def down(url):
        calls.append("down")
        return HttpResult(503, b"")

    client = ProfitroomClient("examplehotel", fetcher=down, sleep=lambda _seconds: None)
    with pytest.raises(ProfitroomError, match="3"):
        client.catalog()
    assert calls.count("down") == 3


def test_reusing_a_client_refreshes_prices_and_skip_counts_between_scans():
    rates = iter([[_item(500), _item(price=None)], [_item(400)]])

    def fetch(url):
        body = [{"proposals": next(rates)}] if "availability" in url else []
        return HttpResult(200, json.dumps(body).encode())

    client = ProfitroomClient("examplehotel", fetcher=fetch, sleep=lambda _: None)
    config = WatchConfig((make_search(window_start=STAY.check_in, window_end=STAY.check_out),), ())
    for expected, skips in [(50_000, 1), (40_000, 0)]:
        scan = collect(config, client, STAY.check_in)
        assert scan.searches[0][1][0].best.price == expected
        assert client.skipped_proposals == skips


@pytest.mark.parametrize("problem", [
    IncompleteRead(b"[", 1),
    BadStatusLine(""),
    RemoteDisconnected("closed"),
    ConnectionResetError("reset while reading"),
    urllib.error.URLError(ConnectionResetError("reset while connecting")),
    urllib.error.URLError(socket.gaierror("name lookup failed")),
], ids=lambda problem: f"{type(problem).__name__}-{type(getattr(problem, 'reason', None)).__name__}")
def test_a_dropped_connection_is_retried_wherever_it_happens(problem):
    calls = []

    def fetch(url):
        calls.append(url)
        if len(calls) == 1:
            raise problem
        return HttpResult(200, b"[]")

    client = ProfitroomClient("examplehotel", fetcher=fetch, sleep=lambda _: None)
    assert client.quotes(STAY, 2, ()) == []
    assert len(calls) == 2


@pytest.mark.parametrize(("problem", "label"), [
    (TimeoutError(), "timed out"),
    (urllib.error.URLError(TimeoutError()), "timed out"),
    (ConnectionResetError(), "connection failed"),
])
def test_a_persistent_connection_problem_is_named_after_three_tries(problem, label):
    calls = []

    def fetch(url):
        calls.append(url)
        raise problem

    client = ProfitroomClient("examplehotel", fetcher=fetch, sleep=lambda _: None)
    with pytest.raises(ProfitroomError, match=label):
        client.quotes(STAY, 2, ())
    assert len(calls) == 3


def test_badly_encoded_feed_is_a_booking_error():
    client = ProfitroomClient("examplehotel", fetcher=lambda _: HttpResult(200, b'[\xff]'))
    with pytest.raises(ProfitroomError, match="JSON"):
        client.quotes(STAY, 2, ())


def test_numeric_json_prices_are_rounded_to_grosze_before_losing_precision(tmp_path):
    # A binary float rounds the first total up to 900.00 and the negative one to zero.
    payload = b'''[{"proposals":[
        {"proposal":{"OfferID":1.0,"RoomID":2,"profileId":9,"price":899.99499999999999}},
        {"proposal":{"OfferID":1,"RoomID":2,"profileId":9,"price":-1e-500}}
    ]}]'''
    for name in ("offers.json", "rooms.json"):
        (tmp_path / name).write_bytes(b"[]")
    (tmp_path / f"availability_{STAY.key}.json").write_bytes(payload)
    live = ProfitroomClient("examplehotel", fetcher=lambda _: HttpResult(200, payload))
    for client in (live, FixtureClient(tmp_path)):
        assert [q.price for q in client.quotes(STAY, 2, ())] == [89_999]
        assert client.skipped_proposals == 1


def test_user_agent_is_generic(monkeypatch):
    seen = {}

    class Response:
        status = 200

        def read(self):
            return b"[]"

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(request, timeout=0):
        seen["agent"] = request.get_header("User-agent")
        return Response()

    monkeypatch.setattr("stay_watch.profitroom.urllib.request.urlopen", fake_urlopen)
    result = urllib_fetcher("https://booking.profitroom.com/api/examplehotel/rooms?lang=pl")
    assert result.status == 200
    assert seen["agent"] == "stay-watch/1.0"
    assert "@" not in seen["agent"]

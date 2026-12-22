from datetime import date, datetime, timedelta, timezone

import pytest

from stay_watch.model import Catalog, OfferInfo, StayResult, TrackedTrip, tracked_id
from stay_watch.render import describe
from stay_watch.history import advance_history
from stay_watch.redaction import redact
from stay_watch.snapshot import build_latest, describe_quote
from stay_watch.store import Store, StoreError
from tests.support import make_alert, make_quote, make_search, stay


def test_latest_writes_a_derived_name_and_a_custom_name_flag():
    when = datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))
    derived = make_search(name=None, window_start=date(2026, 12, 28), window_end=date(2027, 1, 3))
    payload = build_latest([(derived, [])], Catalog({}, {}), {}, when)
    assert payload["searches"][0]["name"] == "28 Dec – 3 Jan"
    assert payload["searches"][0]["custom_name"] is False
    assert payload["searches"][0]["alert"] is None
    custom = build_latest([(make_search(name="Weekends"), [])], Catalog({}, {}), {}, when)
    assert custom["searches"][0]["name"] == "Weekends"
    assert custom["searches"][0]["custom_name"] is True


def test_unknown_offer_and_room_use_fallback_labels():
    quote = make_quote(1000, offer_id=123, room_id=456)
    result = StayResult(stay("2026-12-04", "2026-12-06"), quote, 1)
    catalog = Catalog({}, {})
    assert describe(result, catalog) == ("Offer 123", "Room 456", "other", "cancellation terms unavailable")
    described = describe_quote(catalog, result)
    assert described["offer_name"] == "Offer 123"
    assert described["room_name"] == "Room 456"


def test_redact_replaces_every_configured_term_case_insensitively():
    terms = ["Example", "Example Hotel"]
    assert redact("Stay at Example Hotel", terms) == "Stay at the hotel"
    assert redact("EXAMPLE HOTEL resort", ["Example Hotel"]) == "the hotel resort"
    assert redact({"slug": "examplehotel", "ok": 3, "flag": True}, ["examplehotel"]) == {
        "slug": "the hotel",
        "ok": 3,
        "flag": True,
    }


def test_redact_stems_cover_inflection_odd_spaces_and_case():
    assert redact("pokoje w Exampletownach", ["Examplet"]) == "pokoje w the hotel"
    assert redact("Example\u00a0Hotel", ["Example Hotel"]) == "the hotel"
    assert redact("eXaMpLe\u202fHoTeLu", ["example hotel"]) == "the hotel"
    assert redact("Example   Hotel", ["Example Hotel"]) == "the hotel"
    assert redact("ExampleHotel", ["Example Hotel"]) == "ExampleHotel"


def test_store_write_redacts_before_the_file_hits_disk(tmp_path):
    store = Store(tmp_path / "docs", ["Example Hotel", "examplehotel"])
    store.save_latest({"name": "Winter at Example Hotel", "note": "examplehotel"})
    text = (tmp_path / "docs" / "data" / "latest.json").read_text(encoding="utf-8")
    assert "Example Hotel" not in text
    assert "examplehotel" not in text.casefold()
    assert "the hotel" in text


def test_a_failed_snapshot_write_preserves_the_previous_file(tmp_path):
    store = Store(tmp_path / "docs", [])
    original = {"searches": [], "scanned_at": "2026-11-09T10:00:00+01:00", "history_revision": "digest"}
    store.save_latest(original)
    with pytest.raises(UnicodeEncodeError):
        store.save_latest({"name": "\ud800"})
    assert store.load_latest() == original
    assert [path.name for path in store.data.iterdir()] == ["latest.json"]


@pytest.mark.parametrize("field, length", [("config_revision", 40), ("history_revision", 64)])
def test_a_redaction_collision_cannot_publish_a_corrupt_revision(tmp_path, field, length):
    store = Store(tmp_path / "docs", ["cafe"])
    with pytest.raises(StoreError, match="identity"):
        store.save_latest({field: "cafe" + "0" * (length - 4)})
    assert store.load_latest() is None


def test_history_appends_only_when_the_price_changes_and_prunes_past_stays():
    start = datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))
    current, past = "2026-12-04_2026-12-06", "2026-11-01_2026-11-03"

    def observed(key, price):
        return {"group": {key: (key, date.fromisoformat(key[:10]), price, "Offer", "Room")}}

    assert advance_history({}, observed(past, 50), start) == {}
    history = {}
    for hours, price in enumerate((1000, 1000, 900, None, None, 900)):
        history = advance_history(history, observed(current, price), start + timedelta(hours=hours))
    rows = history["group"][current]
    assert [row[1] for row in rows] == [1000, 900, None, 900]
    assert rows[0] == ["2026-11-09T10:00:00+01:00", 1000, "Offer", "Room"]
    assert advance_history(history, {}, start + timedelta(days=30)) == {}


def test_latest_carries_alert_alert_match_and_no_tracked_notify_fields():
    when = datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))
    found = stay("2026-12-04", "2026-12-06")
    search = make_search(alert=make_alert(under=130_000, again_cheaper_by=5_000, discounted=True))
    quiet = make_search(id="quiet", name="Quiet", alert=None)
    later = stay("2026-12-11", "2026-12-13")
    matched = StayResult(found, make_quote(120_000, found, original=140_000), 1)
    at_limit = StayResult(
        later,
        make_quote(130_000, later, original=140_000, recent_lowest=90_000),
        1,
    )
    trip = TrackedTrip(tracked_id(found.check_in, found.check_out, 2, ()), found, 2, (), date(2026, 11, 9))
    catalog = Catalog({1: OfferInfo("Rate", "breakfast", "non-refundable")}, {1: "Double"})
    payload = build_latest(
        [(search, [matched, at_limit]), (quiet, [matched])],
        catalog,
        {},
        when,
        [(trip, matched)],
        {trip.id: {"first_price": 120_000, "lowest_seen": 120_000, "last_notified_price": 120_000}},
    )
    emailed = payload["searches"][0]
    assert emailed["alert"] == {
        "under": 1300,
        "again_cheaper_by": 50,
        "require": {"recent_low": False, "discounted": True, "drop_pct": None},
    }
    assert emailed["stays"][0]["alert_match"] is True
    assert emailed["stays"][1]["alert_match"] is False
    assert "matched_rules" not in emailed["stays"][0]
    assert "alerts" not in emailed
    assert payload["searches"][1]["alert"] is None
    assert payload["searches"][1]["stays"][0]["alert_match"] is False
    row = payload["tracked"][0]
    assert row["first_price"] == 120_000
    assert "notify" not in row
    assert "below" not in row
    assert "last_notified_price" not in row

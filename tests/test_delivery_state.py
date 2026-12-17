import json
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

from stay_watch.config import WatchConfig, load_secrets
from stay_watch.model import Catalog, OfferInfo, TrackedTrip, tracked_id
from stay_watch.notify import MailError
from stay_watch.profitroom import parse_availability
from stay_watch.service import RecordedFailure, execute_scan, record_failure
from stay_watch.store import Store, StoreError, history_group
from tests.support import make_alert, make_quote, make_search, stay


NOW = datetime(2026, 11, 9, 10, 0, tzinfo=timezone(timedelta(hours=1)))
FOUND = stay("2026-12-04", "2026-12-06")
SEARCH = make_search(
    window_start=FOUND.check_in,
    window_end=FOUND.check_out,
    alert=make_alert(under=1_000_000, drop_pct=10),
)
SECRETS = load_secrets(
    {
        "HOTEL_SLUG": "examplehotel",
        "HOTEL_NAME_TERMS": "Example Hotel",
        "DRY_RUN": "0",
        "ALERT_TO": "guest@example.com",
    }
)


class Quotes:
    def __init__(self, price):
        self.price = price

    def catalog(self):
        return Catalog({1: OfferInfo("Rate", "breakfast", "non-refundable")}, {1: "Double"})

    def quotes(self, found, adults, codes):
        price = self.price.get(found.key) if isinstance(self.price, dict) else self.price
        return [] if price is None else [make_quote(price, found)]


class Mailbox:
    def __init__(self):
        self.messages = []
        self.fail = False

    def deliver(self, secrets, message):
        if self.fail:
            raise MailError("simulated SMTP failure")
        self.messages.append(message)


@pytest.fixture
def mailbox(monkeypatch):
    mailbox = Mailbox()
    monkeypatch.setattr("stay_watch.service.deliver", mailbox.deliver)
    return mailbox


def scan(tmp_path, price, config=None, now=NOW):
    config = config if config is not None else WatchConfig((SEARCH,), (), None)
    execute_scan(config, SECRETS, Store(tmp_path / "docs", SECRETS.terms), Quotes(price), now)


def saved(tmp_path):
    return Store(tmp_path / "docs", SECRETS.terms)


def plain(message):
    return message.get_body(preferencelist=("plain",)).get_content()


def trip():
    return TrackedTrip(
        tracked_id(FOUND.check_in, FOUND.check_out, 2, ()), FOUND, 2, (), NOW.date()
    )


def test_failed_percentage_drop_retries_after_reloading_state(tmp_path, mailbox):
    scan(tmp_path, 100_000)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 80_000, now=NOW + timedelta(hours=3))

    assert mailbox.messages == []
    rows = saved(tmp_path).load_history()[history_group(2, ())][FOUND.key]
    assert [row[1] for row in rows] == [100_000, 80_000]

    mailbox.fail = False
    scan(tmp_path, 80_000, now=NOW + timedelta(hours=6))
    scan(tmp_path, 80_000, now=NOW + timedelta(hours=9))

    assert len(mailbox.messages) == 1
    assert "800 zł" in plain(mailbox.messages[0])
    assert "under" in plain(mailbox.messages[0])
    assert "was " not in plain(mailbox.messages[0])
    assert "last emailed" not in plain(mailbox.messages[0])
    rows = saved(tmp_path).load_history()[history_group(2, ())][FOUND.key]
    assert [row[1] for row in rows] == [100_000, 80_000]


def test_failed_drop_retries_with_the_current_qualifying_price(tmp_path, mailbox):
    scan(tmp_path, 100_000)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 80_000)

    mailbox.fail = False
    scan(tmp_path, 70_000)

    assert len(mailbox.messages) == 1
    assert "700 zł" in plain(mailbox.messages[0])
    assert "800 zł" not in plain(mailbox.messages[0])
    assert "was " not in plain(mailbox.messages[0])


def test_a_failed_alert_does_not_accumulate_quiet_stays_drops(tmp_path, mailbox):
    other = stay("2026-12-05", "2026-12-07")
    config = WatchConfig((replace(SEARCH, window_end=other.check_out),), (), None)
    scan(tmp_path, 100_000, config)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, {FOUND.key: 80_000, other.key: 95_000}, config)

    mailbox.fail = False
    scan(tmp_path, {FOUND.key: 80_000, other.key: 90_000}, config)

    assert len(mailbox.messages) == 1
    assert "Fri 4 Dec" in plain(mailbox.messages[0])
    assert "Sat 5 Dec" not in plain(mailbox.messages[0])


def test_state_write_failure_leaves_history_and_delivery_untouched(tmp_path, mailbox, monkeypatch):
    scan(tmp_path, 100_000)
    original = Store.save_state

    def fail_write(*args, **kwargs):
        raise StoreError("simulated state write failure")

    monkeypatch.setattr(Store, "save_state", fail_write)
    with pytest.raises(StoreError):
        scan(tmp_path, 80_000)

    assert mailbox.messages == []
    rows = saved(tmp_path).load_history()[history_group(2, ())][FOUND.key]
    assert [row[1] for row in rows] == [100_000]

    monkeypatch.setattr(Store, "save_state", original)
    scan(tmp_path, 80_000)
    assert len(mailbox.messages) == 1


def test_latest_revision_advances_only_after_history_is_written(tmp_path, mailbox, monkeypatch):
    scan(tmp_path, 100_000, WatchConfig((SEARCH,), (), "old"))
    store = saved(tmp_path)
    original_latest = store.load_latest()
    config = WatchConfig((SEARCH,), (), "new")

    def fail_history(self, payload):
        raise OSError("history disk full")

    with monkeypatch.context() as patch:
        patch.setattr(Store, "save_history", fail_history)
        with pytest.raises(OSError, match="history disk full"):
            scan(tmp_path, 80_000, config)
    assert store.load_latest() == original_latest
    assert mailbox.messages == []

    scan(tmp_path, 80_000, config)
    assert store.load_latest()["config_revision"] == "new"
    assert len(mailbox.messages) == 1


def test_a_failed_outage_notification_is_retried_once_delivery_resumes(tmp_path, mailbox):
    config = WatchConfig((make_search(),), ())
    scan(tmp_path, 100_000, config)
    mailbox.fail = True
    for _ in range(3):
        with pytest.raises(RecordedFailure):
            scan(tmp_path, None, config)

    mailbox.fail = False
    for _ in range(2):
        record_failure(saved(tmp_path), SECRETS, OSError("feed offline"), now=NOW)
    assert [str(message["Subject"]) for message in mailbox.messages] == ["Stay Watch is failing"]
    assert "4 times" in plain(mailbox.messages[0])

    scan(tmp_path, 100_000, config)
    assert str(mailbox.messages[-1]["Subject"]) == "Stay Watch recovered"
    assert saved(tmp_path).load_state()["consecutive_failures"] == 0


def test_a_rejected_recovery_survives_a_single_intervening_failure(tmp_path, mailbox):
    store = saved(tmp_path)
    store.save_state({"consecutive_failures": 3})
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 100_000)
    record_failure(store, SECRETS, OSError("feed offline"), now=NOW)
    assert not mailbox.messages
    mailbox.fail = False
    scan(tmp_path, 100_000)
    scan(tmp_path, 100_000)
    assert [str(message["Subject"]) for message in mailbox.messages] == ["Stay Watch recovered"]


def test_returning_at_the_same_price_after_selling_out_does_not_revive_an_old_drop(tmp_path, mailbox):
    config = WatchConfig((SEARCH,), (trip(),))
    for price in (100_000, 80_000, None, 80_000):
        scan(tmp_path, price, config)
    latest = saved(tmp_path).load_latest()
    assert latest["searches"][0]["stays"][0]["previous_price"] == 80_000
    assert latest["tracked"][0]["previous_price"] == 80_000
    assert len(mailbox.messages) == 1


def test_a_damaged_failure_counter_preserves_known_alert_prices(tmp_path, mailbox):
    store = saved(tmp_path)
    sent = {"s": {FOUND.key: 100_000}}
    store.save_state({"alerts_sent": sent, "consecutive_failures": "unknown"})
    record_failure(store, SECRETS, OSError("feed offline"), now=NOW)
    state = store.load_state()
    assert state["consecutive_failures"] == 1
    assert state["alerts_sent"] == sent
    assert mailbox.messages == []


def test_explicit_zero_inventory_is_a_successful_sellout_even_across_a_wide_search(tmp_path, mailbox):
    class SoldOut(Quotes):
        def quotes(self, found, adults, codes):
            proposal = {"OfferID": 1, "RoomID": 1, "profileId": 1, "price": 100}
            return parse_availability([{"proposals": [{"proposal": proposal, "roomCount": 0}]}], found)[0]

    config = WatchConfig((make_search(),), ())
    scan(tmp_path, 100_000, config)
    store = saved(tmp_path)
    execute_scan(config, SECRETS, store, SoldOut(None), NOW)
    assert all(row["sold_out"] for row in store.load_latest()["searches"][0]["stays"])
    assert store.load_state()["consecutive_failures"] == 0


def test_tracked_price_changes_send_no_email(tmp_path, mailbox):
    config = WatchConfig((), (trip(),))
    scan(tmp_path, 100_000, config)
    scan(tmp_path, 80_000, config)
    scan(tmp_path, 120_000, config)

    assert mailbox.messages == []
    row = saved(tmp_path).load_latest()["tracked"][0]
    assert row["price"] == 120_000
    assert row["first_price"] == 100_000
    assert "notify" not in row
    assert "below" not in row
    assert "last_notified_price" not in row
    state = saved(tmp_path).load_state()["tracked"][trip().id]
    assert state["first_price"] == 100_000
    assert state["last_seen_price"] == 120_000
    assert "last_notified_price" not in state


@pytest.mark.parametrize("first_price", [100_000, None])
def test_tracked_first_price_survives_a_failed_search_email(tmp_path, mailbox, first_price):
    weekend = stay("2026-12-11", "2026-12-13")
    search = make_search(window_start=weekend.check_in, window_end=weekend.check_out, alert=make_alert())
    config = WatchConfig((search,), (trip(),))
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, {weekend.key: 90_000, FOUND.key: first_price}, config)

    mailbox.fail = False
    scan(tmp_path, {weekend.key: 90_000, FOUND.key: 80_000}, config, NOW + timedelta(hours=3))

    row = saved(tmp_path).load_latest()["tracked"][0]
    assert row["first_price"] == first_price
    assert row["price"] == 80_000
    assert len(mailbox.messages) == 1


def test_old_shape_alerts_sent_does_not_reemail_the_same_price(tmp_path, mailbox):
    data = tmp_path / "docs" / "data"
    data.mkdir(parents=True)
    (data / "state.json").write_text(
        json.dumps(
            {
                "alerts_sent": {
                    "s": {
                        "below:1000000": {FOUND.key: 100_000},
                        "discounted": {FOUND.key: 120_000},
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    assert saved(tmp_path).load_state()["alerts_sent"] == {"s": {FOUND.key: 100_000}}

    config = WatchConfig(
        (make_search(window_start=FOUND.check_in, window_end=FOUND.check_out, alert=make_alert(under=1_000_000)),),
        (),
    )
    scan(tmp_path, 100_000, config)
    assert mailbox.messages == []
    assert saved(tmp_path).load_state()["alerts_sent"][SEARCH.id][FOUND.key] == 100_000

    scan(tmp_path, 90_000, config)
    assert len(mailbox.messages) == 1
    assert "900 zł" in plain(mailbox.messages[0])
    assert "last emailed 1 000 zł" in plain(mailbox.messages[0])


@pytest.mark.parametrize(
    "change",
    [
        {"alert": make_alert(under=1_000_000, drop_pct=20)},
        {"adults": 3},
        {"codes": ("PROMO",)},
        {"offer_filter": ("Rate",)},
        {"room_filter": ("Double",)},
    ],
)
def test_changed_search_does_not_retry_an_old_comparison(tmp_path, mailbox, change):
    scan(tmp_path, 100_000)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 80_000)

    mailbox.fail = False
    config = WatchConfig((replace(SEARCH, **change),), (), None)
    scan(tmp_path, 80_000, config)
    assert mailbox.messages == []

    scan(tmp_path, 60_000, config)
    assert len(mailbox.messages) == 1
    assert "600 zł" in plain(mailbox.messages[0])


def test_removed_search_does_not_retry_its_old_comparison(tmp_path, mailbox):
    scan(tmp_path, 100_000)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 80_000)

    mailbox.fail = False
    scan(tmp_path, 80_000, WatchConfig((), (), None))
    scan(tmp_path, 80_000)
    assert mailbox.messages == []


def test_suspected_empty_feed_preserves_a_failed_drop_comparison(tmp_path, mailbox):
    config = WatchConfig((make_search(alert=make_alert(under=1_000_000, drop_pct=10)),), ())
    scan(tmp_path, 100_000, config)
    mailbox.fail = True
    with pytest.raises(MailError):
        scan(tmp_path, 80_000, config)

    mailbox.fail = False
    with pytest.raises(RecordedFailure):
        scan(tmp_path, None, config)
    assert mailbox.messages == []
    assert saved(tmp_path).load_state()["consecutive_failures"] == 1

    scan(tmp_path, 80_000, config)
    assert len(mailbox.messages) == 1
    assert saved(tmp_path).load_state()["consecutive_failures"] == 0


def test_saved_comparison_state_contains_no_hotel_text_or_mail(tmp_path, mailbox):
    search = replace(SEARCH, name="Example Hotel", codes=("PROMO",))
    scan(tmp_path, 100_000, WatchConfig((search,), (), None))

    state = (tmp_path / "docs" / "data" / "state.json").read_text(encoding="utf-8").casefold()
    assert "examplehotel" not in state
    assert "example hotel" not in state
    assert "profitroom" not in state
    assert "guest@example.com" not in state
    assert "https://" not in state

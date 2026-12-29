import json
from dataclasses import replace
from datetime import timedelta
from unittest.mock import patch

import pytest

from stay_watch import cli
from stay_watch.config import WatchConfig
from stay_watch.model import history_group, tracked_id
from stay_watch.service import RecordedFailure, execute_scan, record_failure
from stay_watch.store import Store, StoreError
from tests.test_delivery_state import FOUND, NOW, SEARCH, SECRETS, Quotes, saved, scan, trip
from tests.support import make_alert, make_search


@pytest.fixture
def mail(monkeypatch):
    messages = []
    monkeypatch.setattr("stay_watch.service.deliver", lambda secrets, msg: messages.append(msg))
    return messages


def test_failed_notice_receipt_is_one_attempt(tmp_path, monkeypatch, mail):
    store = saved(tmp_path)
    store.save_state({"consecutive_failures": 2, "seen_prices": True})
    original = store.save_state

    def fail_ack(*args, **kwargs):
        if mail and not getattr(fail_ack, "failed", False):
            fail_ack.failed = True
            raise OSError("notice acknowledgement failed")
        original(*args, **kwargs)

    monkeypatch.setattr(store, "save_state", fail_ack)
    monkeypatch.setattr(cli, "Store", lambda *args, **options: store)
    monkeypatch.setattr(cli, "load_secrets", lambda: SECRETS)
    monkeypatch.setattr(cli, "_client", lambda *args: Quotes(None))
    monkeypatch.setattr(cli, "load_watch", lambda path: WatchConfig((make_search(),), ()))
    assert cli.main(["scan", "--now", NOW.isoformat()]) == 1
    assert len(mail) == 1
    assert store.load_state()["consecutive_failures"] == 3


def test_unreadable_latest_does_not_silence_outage_notifications(tmp_path, monkeypatch, mail):
    store = saved(tmp_path)
    store.save_state({"alerts_sent": {"s": {FOUND.key: 90_000}}})
    path = store.data / "latest.json"
    damaged = b'{"scanned_at":'
    path.write_bytes(damaged)
    monkeypatch.setattr(cli, "load_secrets", lambda: SECRETS)
    monkeypatch.setattr(cli, "_client", lambda *args: Quotes(100_000))
    monkeypatch.setattr(cli, "load_watch", lambda path: WatchConfig((SEARCH,), ()))
    for count in range(1, 5):
        assert cli.main(["scan", "--docs", str(store.docs), "--now", NOW.isoformat()]) == 1
        assert path.read_bytes() == damaged
        assert store.load_state()["consecutive_failures"] == count
    assert store.load_state()["alerts_sent"]["s"][FOUND.key] == 90_000
    assert [str(message["Subject"]) for message in mail] == ["Stay Watch is failing"]

    path.unlink()
    scan(tmp_path, 100_000)
    assert str(mail[-1]["Subject"]) == "Stay Watch recovered"


@pytest.mark.parametrize("method", ["save_state", "save_history", "save_latest"])
def test_failed_publication_never_advances_prices_or_trip_memory(tmp_path, mail, method):
    scan(tmp_path, 100_000)
    store = saved(tmp_path)
    before = {p.name: p.read_bytes() for p in store.data.glob("*.json")}
    with patch.object(Store, method, side_effect=OSError("disk full")):
        with pytest.raises(OSError):
            scan(tmp_path, 150_000, WatchConfig((SEARCH,), (trip(),), "B"))
    assert {p.name: p.read_bytes() for p in store.data.glob("*.json")} == before
    scan(tmp_path, 110_000)
    assert not mail


def test_suspect_feed_keeps_trusted_prices_and_revision(tmp_path, mail):
    wide = make_search()
    scan(tmp_path, 100_000, WatchConfig((wide,), (), "A"))
    store = saved(tmp_path)
    latest, history = store.load_latest(), store.load_history()
    with pytest.raises(RecordedFailure):
        scan(tmp_path, None, WatchConfig((wide,), (), "B"), NOW + timedelta(hours=3))
    assert store.load_history() == history
    after = store.load_latest()
    assert after["scanned_at"] == latest["scanned_at"]
    assert after["searches"] == latest["searches"]
    assert after["config_revision"] == "A"
    assert after["last_attempt"]["status"] == "unavailable"
    scan(tmp_path, 99_000, WatchConfig((wide,), (), "B"), NOW + timedelta(hours=6))
    assert "last_attempt" not in store.load_latest()


def test_preview_does_not_consume_a_price_alert(tmp_path, monkeypatch, capsys):
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    store = saved(tmp_path)
    execute_scan(config, replace(SECRETS, dry_run=True), store, Quotes(90_000), NOW)
    assert "Subject:" in capsys.readouterr().out
    assert store.load_state()["alerts_sent"] == {}
    sent = []
    monkeypatch.setattr("stay_watch.service.deliver", lambda secrets, msg: sent.append(msg))
    scan(tmp_path, 90_000, config)
    assert len(sent) == 1


def test_accepted_alert_is_not_replayed_when_receipt_fails(tmp_path, mail):
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    store = saved(tmp_path)
    save = store.save_state

    def fail_after_acceptance(*args, **kwargs):
        if mail:
            raise OSError("receipt failed")
        return save(*args, **kwargs)

    with patch.object(store, "save_state", side_effect=fail_after_acceptance):
        with pytest.raises(RecordedFailure):
            execute_scan(config, SECRETS, store, Quotes(90_000), NOW)
    scan(tmp_path, 90_000, config)
    assert len(mail) == 1
    scan(tmp_path, 80_000, config)
    assert len(mail) == 2


@pytest.mark.parametrize("name,bad", [
    ("state", {"alerts_sent": {"s": [100]}}),
    ("state", {"alerts_sent": {"s": {FOUND.key: False}}}),
    ("state", {"alerts_sent": {"s": {FOUND.key: 2**53}}}),
    ("state", {"alert_baselines": {"s": {FOUND.key: 2**53}}}),
    ("state", {"tracked": {"t": {"first_price": 2**53}}}),
    ("state", {"alerts_sent": {"s": {"below:120000": {FOUND.key: 90_000}}}}),
    ("state", {"failure_notice_pending": "false"}),
    ("state", {"unconfirmed_notice": 12}),
    ("latest", None),
    ("latest", {"searches": [{"stays": [None]}]}),
    ("latest", {"scanned_at": NOW.isoformat(), "searches": [], "tracked": []}),
    ("latest", {"scanned_at": None, "history_revision": "a" * 64, "searches": [], "tracked": []}),
    ("history", []),
    ("history", {"party": {FOUND.key: [["bad date", 99000, None, None]]}}),
    ("history", {"party": {FOUND.key: [["t"]]}}),
])
def test_bad_buckets_cannot_be_erased(tmp_path, mail, name, bad):
    store = saved(tmp_path)
    store.data.mkdir(parents=True)
    file = store.data / f"{name}.json"
    raw = json.dumps(bad).encode()
    file.write_bytes(raw)
    with pytest.raises(StoreError) as err:
        scan(tmp_path, 90_000)
    record_failure(store, SECRETS, err.value, now=NOW)
    assert file.read_bytes() == raw
    assert not mail


def test_muting_or_removing_a_search_forgets_its_emails_and_past_stays_expire(tmp_path, mail):
    store = saved(tmp_path)
    past, today = "2026-11-08_2026-11-10", "2026-11-09_2026-11-11"
    ledger = {past: 700, today: 800, FOUND.key: 900}
    store.save_state({"alerts_sent": {"s": ledger, "quiet": ledger, "gone": ledger}})
    active = replace(SEARCH, alert=make_alert(under=1))
    scan(tmp_path, 100_000, WatchConfig((active, replace(active, id="quiet", alert=None)), ()))
    assert store.load_state()["alerts_sent"] == {"s": {today: 800, FOUND.key: 900}}


def test_filter_and_code_lists_cannot_alias():
    assert history_group(2, (), ("A,B",)) != history_group(2, (), ("A", "B"))
    assert history_group(2, ("A;offers=B",)) != history_group(2, ("A",), ("B;offers=",))
    assert tracked_id(FOUND.check_in, FOUND.check_out, 2, ("A-B",)) != tracked_id(
        FOUND.check_in, FOUND.check_out, 2, ("A", "B")
    )


def test_tracked_low_excludes_prices_seen_before_tracking(tmp_path, mail):
    scan(tmp_path, 60_000, now=NOW - timedelta(hours=1))
    scan(tmp_path, 90_000, WatchConfig((SEARCH,), (trip(),)))
    assert saved(tmp_path).load_latest()["tracked"][0]["lowest_seen"] == 90_000


@pytest.mark.parametrize("terms", [None, "  , "])
def test_public_commands_require_separate_name_terms(tmp_path, monkeypatch, terms):
    monkeypatch.delenv("HOTEL_NAME_TERMS", raising=False)
    monkeypatch.setenv("HOTEL_SLUG", "alpha99")
    if terms is not None:
        monkeypatch.setenv("HOTEL_NAME_TERMS", terms)
    path = tmp_path / "config.json"
    path.write_text('{"version":2}')
    assert cli.main(["scan", "--config", str(path), "--docs", str(tmp_path / "docs")]) == 2
    assert cli.main(["check-public", "--root", str(tmp_path)]) == 2
    assert not (tmp_path / "docs").exists()


def test_public_identity_is_never_rewritten(tmp_path, mail):
    search = replace(SEARCH, codes=("examplehotel",))
    with pytest.raises(StoreError, match="identity"):
        scan(tmp_path, 100_000, WatchConfig((search,), ()))
    assert not list(saved(tmp_path).data.glob("*.json"))


@pytest.mark.parametrize("changes", [{"id": "examplehotel"}, {"codes": ("PROMO", "examplehotel")}])
def test_a_redacted_identifier_cannot_silently_disagree_with_config(tmp_path, mail, changes):
    search = replace(SEARCH, **changes)
    with pytest.raises(StoreError, match="identity"):
        scan(tmp_path, 100_000, WatchConfig((search,), ()))
    assert not list(saved(tmp_path).data.glob("*.json"))


def test_partial_file_replacement_recovers_on_a_real_io_error(tmp_path, monkeypatch, mail):
    from pathlib import Path
    scan(tmp_path, 120_000)
    store = saved(tmp_path)
    before = {p.name: p.read_bytes() for p in store.data.glob("*.json")}
    original = Path.replace

    def fail_latest(path, target):
        if path.name == "latest.json" and path.parent.name == "new":
            raise OSError("file locked")
        return original(path, target)

    monkeypatch.setattr(Path, "replace", fail_latest)
    with pytest.raises(OSError, match="locked"):
        scan(tmp_path, 80_000)
    assert {p.name: p.read_bytes() for p in store.data.glob("*.json")} == before
    assert not mail


def test_checkpoint_must_succeed_before_smtp(tmp_path, mail):
    store = saved(tmp_path)
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    def fail():
        assert store.load_state()["unconfirmed_alerts"]["s"][FOUND.key] == 90_000
        raise OSError("cannot push")
    store.checkpoint = fail
    with pytest.raises(RecordedFailure, match="scan published"):
        execute_scan(config, SECRETS, store, Quotes(90_000), NOW)
    assert not mail
    scan(tmp_path, 90_000, config)
    assert len(mail) == 1


def test_uncertain_smtp_does_not_repeat_or_claim_acceptance(tmp_path, mail, monkeypatch):
    from stay_watch.notify import MailUncertain
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    with patch("stay_watch.service.deliver", side_effect=MailUncertain("lost")):
        with pytest.raises(RecordedFailure):
            scan(tmp_path, 90_000, config)
    scan(tmp_path, 90_000, config)
    assert not mail
    assert saved(tmp_path).load_state()["alerts_sent"] == {}
    scan(tmp_path, 89_000, config)
    assert len(mail) == 1


def test_muting_an_alert_cannot_clear_a_missing_delivery_receipt(tmp_path, mail):
    from stay_watch.notify import MailUncertain

    active = WatchConfig((replace(SEARCH, alert=make_alert(again_cheaper_by=5_000)),), ())
    muted = WatchConfig((replace(SEARCH, alert=None),), ())
    with patch("stay_watch.service.deliver", side_effect=MailUncertain("lost")):
        with pytest.raises(RecordedFailure):
            scan(tmp_path, 90_000, active)
    scan(tmp_path, 90_000, muted)
    scan(tmp_path, 90_000, active)
    scan(tmp_path, 89_000, active)
    assert not mail
    assert saved(tmp_path).load_state()["unconfirmed_alerts"]["s"][FOUND.key] == 90_000
    scan(tmp_path, 85_000, active)
    assert len(mail) == 1
    assert saved(tmp_path).load_state()["unconfirmed_alerts"] == {}


def test_an_uncertain_drop_cannot_supply_the_baseline_for_another_email(tmp_path, mail):
    from stay_watch.notify import MailError, MailUncertain

    scan(tmp_path, 100_000)
    with patch("stay_watch.service.deliver", side_effect=MailUncertain("lost")):
        with pytest.raises(RecordedFailure):
            scan(tmp_path, 80_000)
    scan(tmp_path, 79_999)
    assert not mail
    assert saved(tmp_path).load_state()["unconfirmed_alerts"]["s"][FOUND.key] == 80_000

    # A new qualifying drop can still be retried after a definite rejection.
    with patch("stay_watch.service.deliver", side_effect=MailError("rejected")):
        with pytest.raises(MailError):
            scan(tmp_path, 70_000)
    scan(tmp_path, 70_000)
    assert len(mail) == 1
    assert saved(tmp_path).load_state()["alerts_sent"]["s"][FOUND.key] == 70_000


def test_restoring_a_removed_search_does_not_replay_uncertain_mail(tmp_path, mail):
    from stay_watch.notify import MailUncertain

    active = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    with patch("stay_watch.service.deliver", side_effect=MailUncertain("lost")):
        with pytest.raises(RecordedFailure):
            scan(tmp_path, 90_000, active)
    empty = WatchConfig((), ())
    scan(tmp_path, None, empty)
    scan(tmp_path, 90_000, active)
    assert not mail
    assert saved(tmp_path).load_state()["unconfirmed_alerts"]["s"][FOUND.key] == 90_000
    scan(tmp_path, None, empty, NOW + timedelta(days=30))
    assert saved(tmp_path).load_state()["unconfirmed_alerts"] == {}


def test_a_rejected_message_does_not_turn_published_prices_into_an_outage(tmp_path, monkeypatch):
    from stay_watch.notify import MailError

    store = saved(tmp_path)
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())
    monkeypatch.setattr(cli, "Store", lambda *args, **options: store)
    monkeypatch.setattr(cli, "load_secrets", lambda: SECRETS)
    monkeypatch.setattr(cli, "_client", lambda *args: Quotes(90_000))
    monkeypatch.setattr(cli, "load_watch", lambda path: config)
    with patch("stay_watch.service.deliver", side_effect=MailError("rejected")):
        assert cli.main(["scan", "--now", NOW.isoformat()]) == 1
    assert "last_attempt" not in store.load_latest()
    assert store.load_state()["consecutive_failures"] == 0
    assert store.load_state()["alerts_sent"] == {}
    with patch("stay_watch.service.deliver") as accepted:
        assert cli.main(["scan", "--now", NOW.isoformat()]) == 0
    accepted.assert_called_once()


def test_runner_loss_after_acceptance_keeps_the_remote_guard_after_a_restart(tmp_path, mail):
    store = saved(tmp_path)
    checkpoint = {}
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())

    def capture():
        checkpoint.update({p.name: p.read_bytes() for p in store.data.glob("*.json")})

    store.checkpoint = capture
    execute_scan(config, SECRETS, store, Quotes(90_000), NOW)
    assert len(mail) == 1
    for name, content in checkpoint.items():
        (store.data / name).write_bytes(content)
    scan(tmp_path, 90_000, config)
    assert len(mail) == 1
    assert store.load_state()["unconfirmed_alerts"]["s"][FOUND.key] == 90_000


def test_a_delivery_retry_is_separate_from_a_fresh_drop_match(tmp_path, mail):
    from stay_watch.notify import MailError

    scan(tmp_path, 100_000)
    with patch("stay_watch.service.deliver", side_effect=MailError("rejected")):
        with pytest.raises(MailError):
            scan(tmp_path, 80_000)
    scan(tmp_path, 80_000)
    row = saved(tmp_path).load_latest()["searches"][0]["stays"][0]
    assert row["alert_match"] is False
    assert len(mail) == 1


@pytest.mark.parametrize("damage", ["missing", "different price", "out of order"])
def test_untrusted_history_cannot_trigger_an_alert_or_be_republished(tmp_path, mail, damage):
    scan(tmp_path, 90_000)
    store = saved(tmp_path)
    path = store.data / "history.json"
    if damage == "missing":
        path.unlink()
    else:
        history = store.load_history()
        rows = history[history_group(2, ())][FOUND.key]
        if damage == "different price":
            rows[0][1] = 150_000
            store.save_history(history)
        else:
            # The earlier, higher quote is last in a file whose digest is right.
            rows.append(["2026-11-09T08:30:00Z", 150_000, None, None])
            latest = store.load_latest()
            latest["history_revision"] = store.save_history(history)
            store.save_latest(latest)
    before = {p.name: p.read_bytes() for p in store.data.glob("*.json")}
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 90_000, now=NOW + timedelta(hours=3))
    assert not mail
    assert {p.name: p.read_bytes() for p in store.data.glob("*.json")} == before


def test_an_earlier_scan_cannot_append_a_price_before_its_comparison(tmp_path, mail):
    scan(tmp_path, 100_000)
    store = saved(tmp_path)
    original = store.load_history()
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 80_000, now=NOW - timedelta(hours=1))
    assert store.load_history() == original
    assert not mail


@pytest.mark.parametrize("price", [80_000, None])
def test_an_unchanged_scan_still_dates_the_last_verified_price(tmp_path, mail, price):
    scan(tmp_path, 100_000)
    scan(tmp_path, 100_000, now=NOW + timedelta(hours=2))
    store = saved(tmp_path)
    latest, history = store.load_latest(), store.load_history()
    assert len(history[SEARCH.history_key][FOUND.key]) == 1
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, price, now=NOW + timedelta(hours=1))
    assert store.load_latest() == latest
    assert store.load_history() == history
    assert not mail


@pytest.mark.parametrize("price", [100_000, None])
def test_backdating_an_unchanged_quote_keeps_the_chart_within_the_scan(tmp_path, mail, price):
    scan(tmp_path, price)
    earlier = NOW - timedelta(hours=1)
    scan(tmp_path, price, now=earlier)
    store = saved(tmp_path)
    latest = store.load_latest()
    history = store.load_history(expected_revision=latest["history_revision"])
    rows = history[SEARCH.history_key][FOUND.key]
    assert len(rows) == 1
    assert rows[0][:2] == [latest["scanned_at"], price]
    assert not mail


def test_a_backdated_quote_cannot_cross_an_intervening_price_change(tmp_path, mail):
    scan(tmp_path, 100_000)
    scan(tmp_path, 120_000, now=NOW + timedelta(hours=1))
    store = saved(tmp_path)
    before = store.load_history()
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 120_000, now=NOW - timedelta(hours=1))
    assert store.load_history() == before
    assert not mail


def test_a_matching_history_digest_cannot_legitimize_a_false_price_drop(tmp_path, mail):
    scan(tmp_path, 90_000)
    store = saved(tmp_path)
    history, latest = store.load_history(), store.load_latest()
    history[SEARCH.history_key][FOUND.key][-1][1] = 150_000
    latest["history_revision"] = store.save_history(history)
    store.save_latest(latest)
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 90_000, now=NOW + timedelta(hours=1))
    assert not mail
    assert store.load_latest() == latest


def test_an_unsafe_history_price_cannot_trigger_a_drop_or_break_the_chart(tmp_path, mail):
    store = saved(tmp_path)
    store.save_history({SEARCH.history_key: {FOUND.key: [[NOW.isoformat(), 2**53, None, None]]}})
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 90_000, now=NOW + timedelta(hours=1))
    assert not mail
    assert store.load_latest() is None


def test_missing_scan_time_cannot_bypass_the_last_price_check(tmp_path, mail):
    scan(tmp_path, 90_000)
    store = saved(tmp_path)
    history, latest = store.load_history(), store.load_latest()
    history[SEARCH.history_key][FOUND.key][-1][1] = 150_000
    latest["history_revision"] = store.save_history(history)
    del latest["scanned_at"]
    store.save_latest(latest)
    with pytest.raises(StoreError, match="latest.json"):
        scan(tmp_path, 90_000, now=NOW + timedelta(hours=1))
    assert not mail


@pytest.mark.parametrize("timestamp", [
    (NOW + timedelta(minutes=5)).isoformat(), "2026-11-09T10:00:00+00:60", "20261109T100000+0100",
])
def test_a_history_point_must_be_displayable_and_not_postdate_its_scan(tmp_path, mail, timestamp):
    scan(tmp_path, 100_000)
    store = saved(tmp_path)
    history, latest = store.load_history(), store.load_latest()
    history[SEARCH.history_key][FOUND.key][-1][0] = timestamp
    latest["history_revision"] = store.save_history(history)
    store.save_latest(latest)
    with pytest.raises(StoreError, match="history.json"):
        scan(tmp_path, 80_000, now=NOW + timedelta(hours=1))
    assert not mail
    assert store.load_latest() == latest


def test_incomplete_trip_memory_uses_known_prices_from_the_same_tracking_period(tmp_path, mail):
    store = saved(tmp_path)
    tracked = trip()
    store.save_state({"tracked": {tracked.id: {
        "added": tracked.added.isoformat(), "first_price": 100_000, "last_seen_price": 85_000,
    }}})
    scan(tmp_path, 120_000, WatchConfig((), (tracked,)))
    row = store.load_latest()["tracked"][0]
    assert row["first_price"] == 100_000
    assert row["lowest_seen"] == 85_000
    assert not mail


def test_history_order_uses_instants_across_the_autumn_clock_change(tmp_path, mail):
    store = saved(tmp_path)
    store.save_history({history_group(2, ()): {FOUND.key: [
        ["2026-10-25T02:45:00+02:00", 150_000, None, None],
        ["2026-10-25T02:15:00+01:00", 90_000, None, None],
    ]}})
    scan(tmp_path, 90_000)
    assert not mail


def test_a_rejected_price_email_cannot_hold_up_a_recovery_notice(tmp_path, mail):
    from stay_watch.notify import MailError

    store = saved(tmp_path)
    store.save_state({"consecutive_failures": 3})
    config = WatchConfig((replace(SEARCH, alert=make_alert()),), ())

    def reject_price(secrets, message):
        if message["Subject"] != "Stay Watch recovered":
            raise MailError("price message rejected")
        mail.append(message)

    with patch("stay_watch.service.deliver", side_effect=reject_price):
        with pytest.raises(MailError):
            scan(tmp_path, 90_000, config)
    assert [str(message["Subject"]) for message in mail] == ["Stay Watch recovered"]
    assert store.load_state()["alerts_sent"] == {}
    scan(tmp_path, 90_000, config)
    assert len(mail) == 2
    assert store.load_state()["alerts_sent"]["s"][FOUND.key] == 90_000

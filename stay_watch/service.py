from __future__ import annotations

import os
import re
from dataclasses import replace
from datetime import date, datetime

from stay_watch.alerts import evaluate
from stay_watch.config import Secrets, WatchConfig
from stay_watch.delivery import Delivery, RecordedFailure
from stay_watch.guard import PublicFilesError, check_tree
from stay_watch.history import advance_history, check_last_prices, last_recorded_price
from stay_watch.model import AlertHit, Search
from stay_watch.notify import (
    MailError,
    build_alert_message,
    build_failure_message,
    build_recovered_message,
    build_search_message,
    deliver,
)
from stay_watch.render import display_name, render_table
from stay_watch.scan import QuoteSource, Scan, collect, observations
from stay_watch.snapshot import build_latest
from stay_watch.state import alert_baseline_key, prune_prices
from stay_watch.store import Store, StoreError
from stay_watch.tracked import remember_tracked


def _alerts(scan: Scan, state: dict, history: dict) -> tuple[list[AlertHit], dict]:
    """History owns normal comparisons. Retain only undelivered drop references."""
    hits = []
    held = {}
    for search, ranked in scan.searches:
        if search.alert is None:
            continue
        context = alert_baseline_key(search)
        series = history.get(search.history_key, {})
        previous = {result.stay.key: last_recorded_price(series.get(result.stay.key, [])) for result in ranked}
        uncertain = state["unconfirmed_alerts"].get(search.id, {})
        for key, baseline in state["alert_baselines"].get(context, {}).items():
            # An unconfirmed submission may have succeeded. Require a fresh drop
            # from that observation, but keep retries for later definite rejections.
            if key not in uncertain or previous.get(key) != uncertain[key]:
                previous[key] = baseline
        matched = evaluate(search, ranked, previous, state["alerts_sent"].get(search.id, {}), uncertain)
        if search.alert.drop_pct is not None and matched:
            held[context] = {hit.stay_result.stay.key: hit.previous_price for hit in matched}
        hits.extend(matched)
    return hits, held


def execute_scan(
    config: WatchConfig,
    secrets: Secrets,
    store: Store,
    client: QuoteSource,
    now: datetime,
) -> None:
    secrets.require_public_terms()
    today = now.date()
    previous = store.load_latest()
    history = store.load_history(expected_revision=(previous or {}).get("history_revision"))
    if previous and previous.get("scanned_at"):
        check_last_prices(history, previous)
    state = store.load_state()
    if state["unconfirmed_alerts"] or state.get("unconfirmed_notice"):
        print("previous email acceptance uncertain, automatic replay suppressed")
    findings = check_tree(store.docs, secrets.terms)
    if findings:
        raise PublicFilesError(findings[0])

    scan = collect(config, client, today)
    mail = Delivery(store, secrets, deliver)
    if state["seen_prices"] and scan.suspect_empty:
        reason = "every stay returned zero proposals"
        try:
            _report_failure(store, state, mail, reason, now=now)
        except Exception as exc:
            raise RecordedFailure(f"{reason}, could not finish outage reporting") from exc
        raise RecordedFailure(reason)

    # Muting or removing a search forgets what it emailed, but an uncertain
    # delivery stays guarded until check-in in case the search comes back.
    alerting = {search.id for search in config.searches if search.alert is not None}
    state["alerts_sent"] = prune_prices(state["alerts_sent"], today, alerting)
    state["unconfirmed_alerts"] = prune_prices(state["unconfirmed_alerts"], today)
    hits, held = _alerts(scan, state, history)
    state["alert_baselines"] = held
    state["seen_prices"] = state["seen_prices"] or scan.saw_price
    state["tracked"] = {
        trip.id: remember_tracked(trip, result, state["tracked"].get(trip.id)) for trip, result in scan.tracked
    }
    if state["consecutive_failures"] >= 3:
        state["recovery_notice_pending"] = True
    state.pop("failure_notice_pending", None)
    state["consecutive_failures"] = 0

    latest = build_latest(
        scan.searches, scan.catalog, history, now, scan.tracked, state["tracked"],
        config_revision=config.revision,
    )
    updated = advance_history(history, observations(scan), now)
    if previous and previous.get("scanned_at") and datetime.fromisoformat(previous["scanned_at"]) > now:
        # Unchanged prices leave no new history point. An earlier scan must
        # still agree with the prices observed at the later scan.
        check_last_prices(updated, previous)
    with store.publishing() as candidate:
        store.save_state(state)
        latest["history_revision"] = store.save_history(updated)
        store.save_latest(latest)
        findings = check_tree(candidate, secrets.terms)
        if findings:
            raise PublicFilesError(findings[0])

    # The observation is already committed. A failure from here on must never
    # create a second scan outcome or turn fresh prices into a feed outage.
    try:
        _deliver_success(config, secrets, scan, hits, mail, state, today)
    except (MailError, RecordedFailure):
        raise
    except Exception as exc:
        raise RecordedFailure("scan published, could not finish email delivery") from exc
    stay_count = sum(len(ranked) for _, ranked in scan.searches)
    extra = f", skipped {client.skipped_proposals} proposals" if client.skipped_proposals else ""
    tracked_note = f", {len(scan.tracked)} tracked" if scan.tracked else ""
    print(f"scan ok: {len(config.searches)} searches, {stay_count} stays, {len(hits)} alerts{tracked_note}{extra}")


def _deliver_success(
    config: WatchConfig,
    secrets: Secrets,
    scan: Scan,
    hits: list[AlertHit],
    mail: Delivery,
    state: dict,
    today: date,
) -> None:
    rejection = None
    if hits:
        shown = {s.id: replace(s, name=display_name(s, today)) for s in config.searches}
        prices = {}
        for hit in hits:
            result = hit.stay_result
            prices.setdefault(hit.search_id, {})[result.stay.key] = result.best.price
        message = build_alert_message(secrets, hits, shown, scan.catalog)
        try:
            mail.dispatch(state, message, kind="alert", prices=prices)
        except MailError as exc:
            # A definite rejection restores the retry state. An uncertain
            # submission raises RecordedFailure and must keep its saved guard.
            rejection = exc
    if state.get("recovery_notice_pending"):
        mail.dispatch(state, build_recovered_message(secrets), kind="recovery")
    if rejection:
        raise rejection


def execute_search(
    search: Search,
    secrets: Secrets,
    client: QuoteSource,
    email: bool,
    today: date,
) -> None:
    scan = collect(WatchConfig((search,), ()), client, today)
    [(_, ranked)] = scan.searches
    # Actions logs are public. Offer names contain the hotel name, and GitHub
    # only masks a secret as a whole value, so the table must not be printed.
    public_log = bool(os.environ.get("GITHUB_ACTIONS"))
    if not public_log:
        print(render_table(ranked, scan.catalog, search.top), end="")
    if email:
        deliver(secrets, build_search_message(secrets, search, ranked, scan.catalog))
    if public_log:
        print(f"search ok: {len(ranked)} stays{', emailed' if email else ''}")


def record_failure(
    store: Store,
    secrets: Secrets,
    exc: BaseException,
    *,
    now: datetime,
) -> None:
    try:
        state = store.load_state()
        _report_failure(store, state, Delivery(store, secrets, deliver), public_error(exc, secrets.slug), now=now)
    except Exception as reporting_error:
        print(f"could not finish failure reporting: {public_error(reporting_error, secrets.slug)}")


def _report_failure(
    store: Store, state: dict, mail: Delivery, reason: str, *, now: datetime,
) -> None:
    count = state["consecutive_failures"] + 1
    state["consecutive_failures"] = count
    if count == 3:
        state["failure_notice_pending"] = True
        state.pop("recovery_notice_pending", None)
    with store.publishing():
        store.save_state(state)
        try:
            latest = store.load_latest() or {"scanned_at": None, "searches": [], "tracked": []}
        except StoreError:
            # Keep the damaged snapshot intact while still counting the outage.
            pass
        else:
            latest["last_attempt"] = {"status": "unavailable", "at": now.isoformat(timespec="seconds")}
            store.save_latest(latest)
    if state.get("failure_notice_pending"):
        try:
            mail.dispatch(state, build_failure_message(mail.secrets, count, reason), kind="failure")
        except MailError:
            print("could not send the failure email")


def public_error(exc: BaseException, slug: str) -> str:
    text = str(exc).strip() or exc.__class__.__name__
    text = re.sub(r"https?://\S+", "[url]", text)
    if slug:
        text = re.sub(re.escape(slug), "[hotel]", text, flags=re.IGNORECASE)
    return text[:500]

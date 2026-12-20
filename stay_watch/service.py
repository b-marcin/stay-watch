from __future__ import annotations

import os
import re
from dataclasses import replace
from datetime import date, datetime

from stay_watch.alerts import evaluate
from stay_watch.config import Secrets, WatchConfig
from stay_watch.delivery import Delivery, RecordedFailure
from stay_watch.guard import PublicFilesError, check_tree
from stay_watch.model import AlertHit, Catalog, Search
from stay_watch.notify import (
    MailError,
    build_alert_message,
    build_failure_message,
    build_recovered_message,
    build_search_message,
    deliver,
)
from stay_watch.plan import candidate_stays
from stay_watch.rank import rank_search
from stay_watch.render import display_name, render_table
from stay_watch.scan import QuoteSource, Scan, collect, observations
from stay_watch.store import (
    Store,
    advance_history,
    alert_baseline_key,
    build_latest,
    had_availability,
    history_group,
    last_recorded_price,
    prune_alerts_sent,
    verify_legacy_history,
)
from stay_watch.tracked import remember_tracked


def _alerts(scan: Scan, state: dict, history: dict) -> tuple[list[AlertHit], dict]:
    """History owns normal comparisons. Retain only undelivered drop references."""
    hits = []
    held = {}
    for search, ranked in scan.searches:
        if search.alert is None:
            continue
        group = history_group(search.adults, search.codes, search.offer_filter, search.room_filter)
        context = alert_baseline_key(search)
        previous = {
            result.stay.key: last_recorded_price(history.get(group, {}).get(result.stay.key, []))
            for result in ranked
        }
        uncertain = state.get("unconfirmed_alerts", {}).get(search.id, {})
        for key, baseline in state["alert_baselines"].get(context, {}).items():
            # An unconfirmed submission may have succeeded. Require a fresh drop
            # from that observation, but keep retries for later definite rejections.
            if key not in uncertain or previous.get(key) != uncertain[key]:
                previous[key] = baseline
        matched, _ = evaluate(search, ranked, previous, state["alerts_sent"], uncertain)
        if search.alert.drop_pct is not None and matched:
            held[context] = {hit.stay_result.stay.key: hit.previous_price for hit in matched}
        hits.extend(matched)
    return hits, held


def _tracked(scan: Scan, state: dict, history: dict, previous: dict | None) -> dict:
    entries = {}
    for trip, result in scan.tracked:
        existing = state["tracked"].get(trip.id)
        if existing and "added" not in existing and previous:
            # Older state omitted the start date, but the trip card recorded it.
            prior = next((row for row in previous.get("tracked", []) if row.get("id") == trip.id), None)
            if prior and prior.get("added") and prior["added"] != trip.added.isoformat():
                existing = None
        if existing is None and trip.codes and previous:
            # Only migrate a delimited legacy key when the old snapshot proves
            # which codes owned it. Otherwise start a new tracking period.
            for row in previous.get("tracked", []):
                if (row.get("key") == trip.stay.key and row.get("adults") == trip.adults
                        and row.get("codes") == list(trip.codes) and row.get("added") == trip.added.isoformat()):
                    existing = state["tracked"].get(row["id"])
                    break
        rows = history.get(history_group(trip.adults, trip.codes), {}).get(trip.stay.key, [])
        entries[trip.id] = remember_tracked(trip, result, existing, rows)
    return entries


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
    if previous and not previous.get("history_revision"):
        verify_legacy_history(history, previous)
    state = store.load_state()
    if state.get("unconfirmed_alerts") or state.get("unconfirmed_notice"):
        print("previous email acceptance uncertain, automatic replay suppressed")
    findings = check_tree(store.docs, secrets.terms)
    if findings:
        raise PublicFilesError(findings[0])

    scan = collect(config, client, today)
    mail = Delivery(store, secrets, deliver)
    seen = bool(state.get("seen_prices")) or had_availability(previous)
    if seen and scan.suspect_empty:
        reason = "every stay returned zero proposals"
        try:
            _report_failure(store, state, mail, reason, now=now)
        except Exception as exc:
            raise RecordedFailure(f"{reason}, could not finish outage reporting") from exc
        raise RecordedFailure(reason)

    for key in ("alerts_sent", "unconfirmed_alerts"):
        if key in state:
            state[key] = prune_alerts_sent(state[key], today, config.searches, keep_muted=key == "unconfirmed_alerts")
    hits, held = _alerts(scan, state, history)
    state["alert_baselines"] = held
    state["seen_prices"] = seen or scan.saw_price
    state["tracked"] = _tracked(scan, state, history, previous)
    if state["consecutive_failures"] >= 3:
        state["recovery_notice_pending"] = True
    state.pop("failure_notice_pending", None)
    state["consecutive_failures"] = 0

    latest = build_latest(
        scan.searches, scan.catalog, history, now, scan.tracked, state["tracked"],
        config_revision=config.revision,
    )
    updated = advance_history(history, observations(scan), now)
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
    skipped = getattr(client, "skipped_proposals", 0)
    extra = f", skipped {skipped} proposals" if skipped else ""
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
    today: date | None = None,
) -> None:
    stays = candidate_stays(search, today)
    catalog = client.catalog() if stays else Catalog({}, {})
    quotes_by_key = {stay.key: client.quotes(stay, search.adults, search.codes) for stay in stays}
    ranked = rank_search(search, stays, quotes_by_key, catalog)
    # Actions logs are public. Offer names contain the hotel name, and GitHub
    # only masks a secret as a whole value, so the table must not be printed.
    if os.environ.get("GITHUB_ACTIONS"):
        if email:
            deliver(secrets, build_search_message(secrets, search, ranked, catalog))
        mailed = ", emailed" if email else ""
        print(f"search ok: {len(ranked)} stays{mailed}")
        return
    print(render_table(ranked, catalog, search.top), end="")
    if email:
        deliver(secrets, build_search_message(secrets, search, ranked, catalog))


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
        latest = store.load_latest() or {"scanned_at": None, "searches": [], "tracked": []}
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

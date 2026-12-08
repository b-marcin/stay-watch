from __future__ import annotations

import os
import re
from collections.abc import Callable
from dataclasses import replace
from datetime import date, datetime

from stay_watch.alerts import evaluate
from stay_watch.config import Secrets, WatchConfig
from stay_watch.guard import PublicFilesError, check_tree
from stay_watch.model import Catalog, Search, Stay, StayResult
from stay_watch.notify import (
    MailError,
    build_alert_message,
    build_failure_message,
    build_recovered_message,
    build_search_message,
    deliver,
)
from stay_watch.plan import candidate_stays
from stay_watch.profitroom import FixtureClient, ProfitroomClient
from stay_watch.rank import cheapest, rank_search, select_quotes
from stay_watch.render import describe, display_name, render_table
from stay_watch.store import (
    Store,
    alert_baseline_key,
    build_latest,
    had_availability,
    history_group,
    last_recorded_price,
    prune_alert_baselines,
    update_history,
)
from stay_watch.tracked import remember_tracked

# A handful of empty stays is a real sell-out. A wide empty feed, after a run
# that still had prices, is treated as a broken feed.
EMPTY_FEED_MIN = 5


class RecordedFailure(Exception):
    """Failure count is already saved. The caller must not count it again."""


def execute_scan(
    config: WatchConfig,
    secrets: Secrets,
    store: Store,
    client: ProfitroomClient | FixtureClient,
    now: datetime,
) -> None:
    today = now.date()
    previous_latest = store.load_latest()
    search_jobs, tracked_jobs = _fetch_plan(config, today)
    catalog = client.catalog() if search_jobs or tracked_jobs else Catalog({}, {})
    fetched: dict[tuple[str, int, tuple[str, ...]], list] = {}
    for stay, adults, codes in [*search_jobs, *tracked_jobs]:
        fetched[(stay.key, adults, codes)] = client.quotes(stay, adults, codes)

    history = store.load_history()
    state = store.load_state()
    old_failures = state["consecutive_failures"]
    had_prices = bool(state.get("seen_prices")) or had_availability(previous_latest) or any(
        quote.rooms_left != 0 for quotes in fetched.values() for quote in quotes
    )
    # Tracked trips count toward a broken feed only when the searches fetched nothing.
    feed_count = len(search_jobs) if search_jobs else len(tracked_jobs)
    suspected = feed_count >= EMPTY_FEED_MIN and not any(fetched.values()) and had_prices
    sent = state.get("alerts_sent") or {}
    baselines = prune_alert_baselines(state.get("alert_baselines"), today, config.searches)
    held_baselines: dict = {}
    next_baselines: dict = {}
    ranked_by_search: list[tuple[Search, list]] = []
    hits = []
    # Even groups with no new observations need their expired stays pruned.
    observations: dict[str, dict] = {group: {} for group in history}

    def observe(group: str, result: StayResult) -> None:
        rows = observations.setdefault(group, {})
        if result.stay.key in rows:
            return
        if result.best is None:
            rows[result.stay.key] = (result.stay.key, result.stay.check_in, None, None, None)
            return
        offer_name, room_name, _meal, _cancel = describe(result, catalog)
        rows[result.stay.key] = (result.stay.key, result.stay.check_in, result.best.price, offer_name, room_name)

    for search in config.searches:
        stays = candidate_stays(search, today)
        quotes_by_key = {stay.key: fetched[(stay.key, search.adults, search.codes)] for stay in stays}
        ranked = rank_search(search, stays, quotes_by_key, catalog)
        group = history_group(search.adults, search.codes, search.offer_filter, search.room_filter)
        bucket = history.get(group) if isinstance(history.get(group), dict) else {}
        context = alert_baseline_key(search)
        baseline = baselines.get(context, {})
        previous = {
            result.stay.key: baseline.get(result.stay.key, last_recorded_price(bucket.get(result.stay.key) or []))
            for result in ranked
        }
        search_hits, sent = evaluate(search, ranked, previous, sent)
        current = {result.stay.key: None if result.best is None else result.best.price for result in ranked}
        holds_drop = search.alert is not None and search.alert.drop_pct is not None
        pending = {hit.stay_result.stay.key for hit in search_hits} if holds_drop else set()
        held_baselines[context] = {
            key: previous[key] if suspected or key in pending else price for key, price in current.items()
        }
        next_baselines[context] = current
        hits.extend(search_hits)
        ranked_by_search.append((search, ranked))
        for result in ranked:
            observe(group, result)

    active = [trip for trip in config.tracked if trip.stay.check_in >= today]
    tracked_ranked = []
    for trip in active:
        quotes = fetched[(trip.stay.key, trip.adults, trip.codes)]
        matched = select_quotes(quotes, catalog, (), ())
        result = StayResult(trip.stay, cheapest(matched), len({quote.offer_id for quote in matched}))
        tracked_ranked.append((trip, result))
        observe(history_group(trip.adults, trip.codes), result)

    tracked_before = state.get("tracked") if isinstance(state.get("tracked"), dict) else {}
    new_tracked = {
        trip.id: remember_tracked(result, tracked_before.get(trip.id))
        for trip, result in tracked_ranked
    }
    latest = build_latest(
        ranked_by_search, catalog, history, now, tracked_ranked, new_tracked,
        config_revision=config.revision,
    )
    new_history = history
    for group, rows in observations.items():
        new_history = update_history(
            new_history,
            group,
            list(rows.values()),
            now.isoformat(timespec="seconds"),
            now.date(),
        )

    state["alert_baselines"] = held_baselines
    state["seen_prices"] = had_prices
    if not suspected:
        state["tracked"] = new_tracked
    store.save_state(state, today=today, searches=config.searches, tracked=config.tracked)
    store.save_history(new_history)
    store.save_latest(latest)
    findings = check_tree(store.docs, secrets.terms)
    if findings:
        raise PublicFilesError(findings[0])

    shown = {search.id: replace(search, name=display_name(search, today)) for search in config.searches}

    def persist() -> None:
        state["alerts_sent"] = sent
        store.save_state(state, today=today, searches=config.searches, tracked=config.tracked)

    if suspected:
        failure = RecordedFailure("every stay returned zero proposals")
        _report_failure(state, secrets, str(failure), persist)
        raise failure
    if hits:
        deliver(secrets, build_alert_message(secrets, hits, shown, catalog))
    state["alert_baselines"] = next_baselines
    persist()
    if old_failures >= 3:
        deliver(secrets, build_recovered_message(secrets))

    state.pop("failure_notice_pending", None)
    state["consecutive_failures"] = 0
    persist()
    stay_count = sum(len(ranked) for _, ranked in ranked_by_search)
    skipped = getattr(client, "skipped_proposals", 0)
    extra = f", skipped {skipped} proposals" if skipped else ""
    tracked_note = f", {len(tracked_ranked)} tracked" if tracked_ranked else ""
    print(f"scan ok: {len(config.searches)} searches, {stay_count} stays, {len(hits)} alerts{tracked_note}{extra}")


def execute_search(
    search: Search,
    secrets: Secrets,
    client: ProfitroomClient | FixtureClient,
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
    today: date | None = None,
    searches: tuple[Search, ...] | None = None,
) -> None:
    try:
        state = store.load_state()
    except Exception:
        # A failed read cannot establish which prices have already been emailed.
        return

    def persist() -> None:
        try:
            store.save_state(state, today=today, searches=searches)
        except Exception:
            pass

    _report_failure(state, secrets, public_error(exc, secrets.slug), persist)


def _report_failure(state: dict, secrets: Secrets, reason: str, persist: Callable[[], None]) -> None:
    count = state["consecutive_failures"] + 1
    state["consecutive_failures"] = count
    if count == 3:
        state["failure_notice_pending"] = True
    persist()
    if state.get("failure_notice_pending"):
        try:
            deliver(secrets, build_failure_message(secrets, count, reason))
        except MailError:
            print("could not send the failure email")
        else:
            del state["failure_notice_pending"]
            persist()


def public_error(exc: BaseException, slug: str) -> str:
    text = str(exc).strip() or exc.__class__.__name__
    text = re.sub(r"https?://\S+", "[url]", text)
    if slug:
        text = re.sub(re.escape(slug), "[hotel]", text, flags=re.IGNORECASE)
    return text[:500]


def _fetch_plan(config: WatchConfig, today: date | None) -> tuple[list, list]:
    seen: set[tuple[str, int, tuple[str, ...]]] = set()
    search_jobs: list[tuple[Stay, int, tuple[str, ...]]] = []
    tracked_jobs: list[tuple[Stay, int, tuple[str, ...]]] = []

    def take(stay: Stay, adults: int, codes: tuple[str, ...], dest: list) -> None:
        key = (stay.key, adults, codes)
        if key in seen:
            return
        seen.add(key)
        dest.append((stay, adults, codes))

    for search in config.searches:
        for stay in candidate_stays(search, today):
            take(stay, search.adults, search.codes, search_jobs)
    for trip in config.tracked:
        if today is not None and trip.stay.check_in < today:
            continue
        take(trip.stay, trip.adults, trip.codes, tracked_jobs)
    return search_jobs, tracked_jobs

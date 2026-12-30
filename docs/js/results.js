import {
  DASH, isNumber, formatPln, formatSignedPct, formatSignedPln, formatStay, formatWindow, isPriced, stayFlags,
  orderStays, defaultRows, bookUrl, copyText
} from "./domain.js";
import {
  findById, todayIso, nightsBetween, nightsText, adultsText, effectiveConfig, isTrackedStay,
  trackedEntry, insertTracked, removeTracked, trackedChange, assertSameStayContext
} from "./config.js";
import {
  pendingText
} from "./sync.js";
import {
  createCharts
} from "./charts.js";
import { createBoard } from "./board.js";
import { term, terms } from "./comparison.js";

export function createResults({
  CONNECT_HINT, state, sampleName, nowMs, el, svgEl, findByAttr, isConnected, requireConnected, guard, openPop,
  showTip, hideTip, renderApp, window, document, runEdit, navigator, nearbyPanel, openPair
}) {
  const { disconnectObservers, detachChart, buildDetail, tripDetail } =
    createCharts({window, state, el, svgEl, showTip, hideTip});
  const boardPanel = createBoard({
    state, el, window, kpi, bookAction, bookingSetup, trackButton, flagChips, starIcon, showHistory, openPair,
    historyLabel: "History & nearby dates"
  });

  function findDetail(key) {
    var nodes = document.querySelectorAll("[data-detail]");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute("data-detail") === key) return nodes[i];
    }
    return null;
  }

  function toggleRow(search, stay, row) {
    var key = search.id + "|" + stay.key;
    var wasOpen = !!state.open[key];
    var button = row.querySelector(".stay-btn");
    if (wasOpen) {
      delete state.open[key];
      row.classList.remove("open");
      button.setAttribute("aria-expanded", "false");
      var old = findDetail(key);
      if (old) {
        detachChart(old);
        old.remove();
      }
    } else {
      state.open[key] = true;
      row.classList.add("open");
      button.setAttribute("aria-expanded", "true");
      row.insertAdjacentElement("afterend", buildDetail(search, stay, key, nearbyPanel(search, stay)));
    }
  }

  /* Reveal the stay's row if a filter hides it, and open it. An open row stays open. The row goes to the top of the
     screen, so the chart and nearby dates below it show too. */
  function showHistory(search, stay) {
    var key = search.id + "|" + stay.key;
    var row = findByAttr("data-row", key);
    if (!row) {
      state.stayView.set(search.id, "all");
      state.open[key] = true;
      renderApp();
      row = findByAttr("data-row", key);
    } else if (!state.open[key]) {
      toggleRow(search, stay, row);
    }
    if (row) {
      row.querySelector(".stay-btn").focus({ preventScroll: true });
      row.scrollIntoView({ block: "start" });
    }
  }

  function copyDates(button, stay, adults) {
    var text = copyText(stay, adults);
    function done(label) {
      button.textContent = label;
      window.setTimeout(function () { button.textContent = "Copy dates"; }, 1600);
    }
    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        done("Copy failed");
        return;
      }
      navigator.clipboard.writeText(text).then(function () { done("Copied"); }, function () { done("Copy failed"); });
    } catch (e) {
      done("Copy failed");
    }
  }

  // Midnight can pass between rendering a stay and the next minute tick.
  function checkInPassed(stay) {
    return !sampleName && stay.check_in < todayIso(nowMs());
  }

  function copyButton(stay, adults, pickFocus) {
    var copy = el("button", { type: "button", class: "btn copy" + (pickFocus ? " primary" : ""), text: "Copy dates", "data-focus": pickFocus });
    copy.addEventListener("click", function (event) {
      event.stopPropagation();
      if (checkInPassed(stay)) return renderApp();
      copyDates(copy, stay, adults);
    });
    return copy;
  }

  function bookingSetup(searchId) {
    if (state.slug) return null;
    const setup = el("button", {
      type: "button", class: "link setup-booking", text: "Set up booking link",
      "aria-haspopup": "dialog", "aria-controls": "pop", "data-focus": "pick-slug|" + searchId
    });
    setup.addEventListener("click", () => openPop("booking", setup));
    return setup;
  }

  /* Book when the slug is known, else copy the dates. pickFocus is the focus key of the board's own, filled action. */
  function bookAction(stay, adults, pickFocus) {
    var url = bookUrl(state.slug, stay, adults);
    if (!url) return copyButton(stay, adults, pickFocus);
    var text = pickFocus ? "Book these dates" : "Book";
    var link = el("a", {
      class: "btn" + (pickFocus ? " primary" : ""),
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
      text: text,
      "aria-label": text + " " + formatStay(stay.check_in, stay.check_out) + " on the booking site",
      "data-focus": pickFocus
    });
    function checkDate(event) {
      if (!checkInPassed(stay)) return;
      event.preventDefault();
      renderApp();
    }
    link.addEventListener("click", checkDate);
    link.addEventListener("auxclick", checkDate);
    return link;
  }

  function flagChips(flags) {
    var wrap = el("div", { class: "chips" });
    flags.forEach(function (flag) {
      wrap.appendChild(el("span", { class: "chip " + flag.kind, text: flag.label, "data-tip": flag.tip }));
    });
    return wrap;
  }

  function starIcon() {
    var svg = svgEl("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linejoin": "round", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: "M12 3.8l2.5 5.1 5.6.8-4 3.9.9 5.6L12 16.6l-5 2.6.9-5.6-4-3.9 5.6-.8z" }));
    return svg;
  }

  function svgIcon() {
    var svg = svgEl("svg", { viewBox: "0 0 12 12", width: 10, height: 10, fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
    svg.appendChild(svgEl("path", { d: "M4 2.5 8 6 4 9.5" }));
    return svg;
  }

  /* Book and Track both use the displayed scan. Recheck the context on every write.
     The board's button (onBoard) has a visible word and its own focus key. */
  function trackButton(search, stay, onBoard) {
    const current = findById(effectiveConfig(state.config).searches, search.id);
    var on = isTrackedStay(state.config, current, stay);
    var label = formatStay(stay.check_in, stay.check_out);
    var button = el("button", {
      type: "button",
      class: onBoard ? "btn track" : "icon-btn track",
      disabled: !!state.editing,
      "aria-pressed": on ? "true" : "false",
      "aria-label": (!on ? "Track " : onBoard ? "Tracked, " : "Stop tracking ") + label,
      "data-tip": !isConnected() ? CONNECT_HINT : on ? "Tracked: tap to stop" : "Track this stay",
      "data-focus": (onBoard ? "pick-track|" : "track|") + search.id + "|" + stay.key
    });
    button.appendChild(starIcon());
    if (onBoard) button.appendChild(document.createTextNode(on ? "Tracked" : "Track"));
    button.addEventListener("click", function (event) {
      event.stopPropagation();
      if (!on && checkInPassed(stay)) return renderApp();
      if (!requireConnected(button)) return;
      const entry = trackedEntry(search, stay, todayIso(nowMs()));
      return runEdit("tracked", function (c) {
        if (!on && checkInPassed(stay)) throw new Error("Check-in has passed.");
        const fresh = findById(effectiveConfig(c).searches, search.id);
        assertSameStayContext(current, fresh);
        return on ? removeTracked(c, entry.id, state.config) : insertTracked(c, entry);
      }, on ? "Stop tracking" : "Track stay");
    });
    return button;
  }

  /* Terms on one line, the most consequential first. Terms the scan could not read are left out. */
  function termText(stay) {
    var known = ["cancel", "meal_plan", "room_name"].map(function (key) { return term(stay, key); }).filter(Boolean);
    return known.length ? known.join(" · ") : "Terms not listed";
  }

  function stayRow(search, stay) {
    var key = search.id + "|" + stay.key;
    var priced = isPriced(stay);
    var isOpen = !!state.open[key];
    var row = el("div", {
      class: "tr" + (priced ? "" : " sold") + (isOpen ? " open" : ""),
      role: "row",
      "data-row": key
    });
    var button = el("button", {
      type: "button",
      class: "stay-btn",
      "aria-expanded": isOpen ? "true" : "false",
      "aria-label": formatStay(stay.check_in, stay.check_out) + (priced ? "" : ", sold out"),
      "data-focus": "stay|" + key
    });
    button.appendChild(document.createTextNode(formatStay(stay.check_in, stay.check_out)));
    button.appendChild(svgIcon());

    var total;
    if (priced) {
      var kids = [];
      if (isNumber(stay.original) && stay.original > stay.price) {
        kids.push(el("span", { class: "was", text: formatPln(stay.original) }));
      }
      kids.push(el("span", { class: "price", text: formatPln(stay.price) }));
      total = el("div", { class: "num c-total", role: "cell" }, kids);
    } else {
      total = el("div", { class: "num c-total", role: "cell", text: "Sold out" });
    }

    var flags = priced ? stayFlags(stay) : [];
    var action = el("div", { class: "c-act", role: "cell" });
    action.appendChild(trackButton(search, stay));
    if (priced) action.appendChild(bookAction(stay, search.adults));

    row.appendChild(el("div", { class: "c-stay", role: "cell" }, [button]));
    row.appendChild(total);
    row.appendChild(el("div", { class: "c-terms", role: "cell", text: priced ? termText(stay) : DASH }));
    row.appendChild(el("div", { class: "c-flags", role: "cell" }, [flags.length ? flagChips(flags) : null]));
    row.appendChild(action);

    row.addEventListener("click", function (event) {
      if (event.target.closest && event.target.closest("a, button.copy, button.track")) return;
      toggleRow(search, stay, row);
    });
    return row;
  }

  function staysCard(search, summary) {
    const all = orderStays(search.stays);
    const top = defaultRows(search, all);
    const hasAlert = summary.threshold !== null && summary.priced > 0;
    const views = [];
    if (top.length < all.length) views.push({ id: "top", label: "Top " + top.length, rows: top });
    if (hasAlert && all.length > 1 && summary.underCount < all.length) {
      views.push({ id: "matches", label: "Alert matches " + summary.underCount, rows: all.filter(stay => stay.alert_match) });
    }
    views.push({ id: "all", label: "All " + all.length, rows: all });

    const card = el("section", { class: "card stays" });
    const heading = el("div", { class: "stay-heading" }, [el("h3", { text: "Stays" })]);
    const head = el("div", { class: "card-head" }, [heading]);
    const status = el("p", { class: "stay-count", role: "status", "aria-atomic": "true" });
    if (views.length > 1 || !hasAlert) heading.appendChild(status);
    card.appendChild(head);
    const table = el("div", { class: "tbl", role: "table", "aria-label": "Stays for " + search.name });
    table.appendChild(el("div", { class: "tr head", role: "row" }, [
      el("div", { role: "columnheader", text: "Stay" }),
      el("div", { class: "num", role: "columnheader", text: "Total" }),
      el("div", { class: "c-terms", role: "columnheader", text: "Terms" }),
      el("div", { role: "columnheader", text: "Highlights" }),
      el("div", { role: "columnheader", class: "sr-only", text: "Action" })
    ]));
    const body = el("div", { role: "rowgroup" });
    table.appendChild(body);
    card.appendChild(table);

    // Keep focus on the same button. Chart observers belong to the outgoing rows.
    function show(view) {
      for (const option of views) option.button?.setAttribute("aria-pressed", String(option === view));
      for (const row of body.children) detachChart(row);
      body.textContent = "";
      for (const stay of view.rows) {
        const key = search.id + "|" + stay.key;
        body.appendChild(stayRow(search, stay));
        if (state.open[key]) body.appendChild(buildDetail(search, stay, key, nearbyPanel(search, stay)));
      }
      table.hidden = !view.rows.length;
      status.textContent = viewSummary(view, summary, all);
    }

    if (views.length > 1) {
      const filters = el("div", { class: "seg stay-views", role: "group", "aria-label": "Filter stays for " + search.name });
      for (const view of views) {
        view.button = el("button", {
          type: "button", text: view.label,
          "data-focus": (view.id === "matches" ? "matches" : "show" + view.id) + "|" + search.id
        });
        view.button.addEventListener("click", function () {
          if (view.button.getAttribute("aria-pressed") === "true") return;
          // A shorter result must not clamp the page's scroll offset and
          // move the next filter under the pointer. Reserve only the visible rows.
          const rect = card.getBoundingClientRect?.();
          document.getElementById("app").style.minHeight = "";
          if (rect) card.style.minHeight = Math.max(0, Math.min(rect.height, window.innerHeight - rect.top)) + "px";
          state.stayView.set(search.id, view.id);
          show(view);
        });
        filters.appendChild(view.button);
      }
      head.appendChild(filters);
    } else if (hasAlert) {
      head.appendChild(kpi("Alert matches", String(summary.underCount), "of " + summary.priced + " priced",
        "Stays matching the amount and every required filter"));
    }
    const chosen = views.find(view => view.id === state.stayView.get(search.id));
    if (!chosen) state.stayView.delete(search.id);
    show(chosen || views.find(view => view.id === "top") || views.at(-1));
    return card;
  }

  function viewSummary(view, summary, all) {
    if (view.id === "matches") {
      if (!view.rows.length) return "No stays meet all alert filters. Choose All to see every date.";
      return view.rows.length === 1 ? "1 stay meets all alert filters" : view.rows.length + " stays meet all alert filters";
    }
    if (summary.threshold !== null && summary.priced) {
      if (summary.underCount === all.length) return "All " + all.length + " stays meet all alert filters";
      const below = all.filter(stay => isPriced(stay) && stay.price < summary.threshold).length;
      if (below > summary.underCount) {
        return below + " below " + formatPln(summary.threshold) + " · " + summary.underCount + " matching all filters";
      }
    }
    if (view.id === "top") return "Lowest totals first · " + summary.priced + " priced";
    if (!summary.priced) return all.length + " sold out";
    return summary.priced + " priced" + (summary.soldOut ? " · " + summary.soldOut + " sold out" : "");
  }

  function kpi(label, value, sub, tip, extraClass) {
    var classes = "kpi-value" + (extraClass ? " " + extraClass : "") + (value === DASH ? " none" : "");
    return el("div", { class: "kpi", "data-tip": tip }, [
      el("div", { class: "kpi-label", text: label }),
      el("div", { class: classes, text: value }),
      el("div", { class: "kpi-sub", text: sub || " " })
    ]);
  }

  /* Tracked trips -------------------------------------------------------------------------------------------- */

  function tripMeta(cfg) {
    var parts = [];
    var n = nightsBetween(cfg.check_in, cfg.check_out);
    if (n !== null) parts.push(nightsText(n));
    if (isNumber(cfg.adults)) parts.push(adultsText(cfg.adults));
    if (cfg.codes.length) parts.push("Reapply at booking: " + cfg.codes.join(", "));
    return parts.join(" · ");
  }

  function fact(label, value, sub, tone, tip) {
    return el("div", { class: "fact", "data-tip": tip }, [
      el("dt", { text: label }),
      el("dd", { class: tone === "good" ? "good" : tone === "bad" ? "bad" : "" }, [
        el("span", { class: "v", text: value }),
        sub ? el("span", { class: "s", text: sub }) : null
      ])
    ]);
  }

  function trackRows() {
    var live = state.latest && Array.isArray(state.latest.tracked) ? state.latest.tracked : [];
    return effectiveConfig(state.config).tracked.map(function (cfg) {
      return { cfg: cfg, live: findById(live, cfg.id) };
    });
  }

  function tripCard(row, today) {
    var cfg = row.cfg;
    var passed = today && cfg.check_in < today;
    var live = passed ? null : row.live;
    var title = formatStay(cfg.check_in, cfg.check_out);
    var open = !!live && !!state.openTrip[cfg.id];
    var sold = !!live && live.sold_out === true;
    var card = el("article", { class: "trip" + (sold ? " sold" : ""), "data-trip": cfg.id });
    var details = tripMeta(cfg) + (live && !sold ? " · " + termText(live) : "");

    var head;
    if (live) {
      head = el("button", {
        type: "button",
        class: "stay-btn trip-title",
        "aria-expanded": open ? "true" : "false",
        "aria-label": "Price history, " + title,
        "data-focus": "trip|" + cfg.id
      }, [document.createTextNode(title), svgIcon()]);
      head.addEventListener("click", function () {
        if (state.openTrip[cfg.id]) delete state.openTrip[cfg.id];
        else state.openTrip[cfg.id] = true;
        renderApp();
      });
    } else {
      head = el("span", { class: "trip-title-text", text: title });
    }
    card.appendChild(el("div", { class: "trip-head" }, [head]));
    card.appendChild(el("p", { class: "trip-nights", text: details }));

    if (live) {
      card.appendChild(el("div", { class: "trip-price" + (sold ? " none" : ""), text: sold ? "Sold out" : formatPln(live.price) }));
      var delta = trackedChange(live);
      card.appendChild(el("dl", { class: "facts" }, [
        fact("Since tracked", delta ? formatSignedPln(delta.change) : DASH, isNumber(delta?.pct) ? formatSignedPct(delta.pct) : "",
          delta ? delta.tone : "none", "Price now minus the price at the first scan after tracking"),
        fact("Lowest seen", formatPln(live.lowest_seen), "", "none", "Lowest price recorded for this stay since it was tracked")
      ]));
      if (!sold) {
        var flags = stayFlags(live);
        if (flags.length) card.appendChild(flagChips(flags));
      }
    } else {
      card.appendChild(el("p", { class: "trip-note", text: passed ? "Check-in passed" : "Scanning…" }));
    }

    var foot = el("div", { class: "trip-foot" });
    if (isPriced(live)) foot.appendChild(bookAction(live, cfg.adults));
    var untrack = el("button", { type: "button", class: "btn", text: "Untrack", disabled: !!state.editing, "data-focus": "untrack|" + cfg.id });
    untrack.addEventListener("click", guard(function () {
      runEdit("tracked", function (c) { return removeTracked(c, cfg.id, state.config); }, "Untrack");
    }));
    foot.appendChild(untrack);
    card.appendChild(foot);
    if (open) {
      var full = terms.map(([, key]) => term(live, key)).filter(Boolean);
      if (!sold) full.unshift(formatPln(live.per_night) + " a night");
      card.appendChild(el("div", { class: "trip-more" }, [
        full.length ? el("p", { class: "trip-detail", text: full.join(" · ") }) : null,
        tripDetail(cfg, live)
      ]));
    }
    return card;
  }

  function trackedSection(today) {
    var rows = trackRows();
    var section = el("section", { class: "tracked" + (rows.length ? " card" : ""), "aria-labelledby": "trackedHead" });
    var head = el("div", { class: "sec-head" }, [
      el("h2", { id: "trackedHead", tabindex: "-1", text: "Tracked trips" }),
      rows.length ? el("p", { class: "sec-note", text: "Page only, no email" }) : null
    ]);
    section.appendChild(head);
    var status = pendingLine("tracked");
    if (!rows.length) {
      section.appendChild(el("p", { class: "empty-line", text: "Star a stay to track its price." }));
      if (status) section.appendChild(status);
      return section;
    }
    var grid = el("div", { class: "trips" });
    rows.forEach(function (row) { grid.appendChild(tripCard(row, today)); });
    section.appendChild(grid);
    if (status) section.appendChild(status);
    return section;
  }

  /* Search panels ------------------------------------------------------------------------------------------ */

  /* showWindow: the date-range chip. It repeats the name when the name is derived, so it shows only for a typed name. */
  function searchMeta(cfg, showWindow) {
    var meta = el("div", { class: "meta" });
    meta.appendChild(el("span", { text: nightsText(isNumber(cfg.nights) ? cfg.nights : 2) }));
    meta.appendChild(el("span", { text: adultsText(isNumber(cfg.adults) ? cfg.adults : 2) }));
    if (showWindow) meta.appendChild(el("span", { text: formatWindow(cfg.from, cfg.to) }));
    if (Array.isArray(cfg.must_include) && cfg.must_include.length) {
      var days = cfg.must_include.map(function (d) {
        var key = String(d).toLowerCase();
        return key.charAt(0).toUpperCase() + key.slice(1);
      });
      meta.appendChild(el("span", { text: "Covers " + days.join(", ") }));
    }
    if (Array.isArray(cfg.codes) && cfg.codes.length) {
      meta.appendChild(el("span", { text: "Reapply at booking: " + cfg.codes.join(", ") }));
    }
    return meta;
  }

  function pendingLine(scope) {
    var p = state.pending;
    if (!p || p.scope !== scope) return null;
    return el("p", { class: "pending", role: "status", text: pendingText(p) });
  }

  function scanCard() {
    return el("section", { class: "card scan" }, [
      el("p", { class: "scan-line", text: state.error ? "Results unavailable right now." : "Awaiting scan" })
    ]);
  }

  return { disconnectObservers, trackedSection, searchMeta, pendingLine, scanCard, staysCard, boardPanel };
}

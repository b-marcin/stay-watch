import {
  DASH, WEEKDAY_LETTER, WEEKDAY_NAME, isNumber, roundHalfUp, formatPln, formatCompactPln,
  formatSignedPct, formatSignedPln, formatStay, formatWindow, isPriced, stayFlags, orderStays,
  alertUnder, priceGap, defaultRows, bookUrl, copyText, calendarLayout, calendarMonths, formatDay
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

export function createResults({
  CONNECT_HINT, state, nowMs, el, svgEl, findByAttr, isConnected, requireConnected, guard,
  showTip, hideTip, renderApp, window, document, runEdit, navigator
}) {
  const { disconnectObservers, detachChart, buildDetail, tripDetail } =
    createCharts({window, state, el, svgEl, showTip, hideTip});

  function findDetail(key) {
    var nodes = document.querySelectorAll("[data-detail]");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute("data-detail") === key) return nodes[i];
    }
    return null;
  }

  function setPressed(key, pressed) {
    var cells = document.querySelectorAll("[data-heat]");
    for (var i = 0; i < cells.length; i++) {
      if (cells[i].getAttribute("data-heat") === key) cells[i].setAttribute("aria-pressed", pressed ? "true" : "false");
    }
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
      row.insertAdjacentElement("afterend", buildDetail(search, stay, key));
    }
    setPressed(key, !wasOpen);
  }

  function heatClick(search, stay) {
    var key = search.id + "|" + stay.key;
    var row = findByAttr("data-row", key);
    if (row) {
      toggleRow(search, stay, row);
    } else {
      state.showAll[search.id] = true;
      state.open[key] = true;
      renderApp();
      row = findByAttr("data-row", key);
    }
    if (row) {
      row.querySelector(".stay-btn").focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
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

  function copyButton(stay, adults) {
    var copy = el("button", { type: "button", class: "btn copy", text: "Copy dates" });
    copy.addEventListener("click", function (event) {
      event.stopPropagation();
      copyDates(copy, stay, adults);
    });
    return copy;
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

  /* Book and Track both use the displayed scan. Recheck the context on every write. */
  function trackButton(search, stay) {
    const current = findById(effectiveConfig(state.config).searches, search.id);
    var on = isTrackedStay(state.config, current, stay);
    var label = formatStay(stay.check_in, stay.check_out);
    var button = el("button", {
      type: "button",
      class: "icon-btn track",
      disabled: !!state.editing,
      "aria-pressed": on ? "true" : "false",
      "aria-label": (on ? "Stop tracking " : "Track ") + label,
      "data-tip": !isConnected() ? CONNECT_HINT : on ? "Tracked: tap to stop" : "Track this stay",
      "data-focus": "track|" + search.id + "|" + stay.key
    });
    button.appendChild(starIcon());
    button.addEventListener("click", function (event) {
      event.stopPropagation();
      if (!requireConnected()) return;
      const entry = trackedEntry(search, stay, todayIso(nowMs()));
      return runEdit("tracked", function (c) {
        const fresh = findById(effectiveConfig(c).searches, search.id);
        assertSameStayContext(current, fresh);
        return on ? removeTracked(c, entry.id, state.config) : insertTracked(c, entry);
      }, on ? "Stop tracking" : "Track stay");
    });
    return button;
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

    var night = priced
      ? el("div", { class: "num c-night", role: "cell" }, [
          el("span", { text: formatPln(stay.per_night) }),
          el("span", { class: "unit", text: " a night" })
        ])
      : el("div", { class: "c-night num", role: "cell", text: DASH });

    var action = el("div", { class: "c-act", role: "cell" });
    action.appendChild(trackButton(search, stay));
    if (priced) {
      var url = bookUrl(state.slug, stay, search.adults);
      if (url) {
        action.appendChild(el("a", {
          class: "btn primary",
          href: url,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "Book",
          "aria-label": "Book " + formatStay(stay.check_in, stay.check_out) + " on the booking site"
        }));
      } else {
        action.appendChild(copyButton(stay, search.adults));
      }
    }

    row.appendChild(el("div", { class: "c-stay", role: "cell" }, [button]));
    row.appendChild(total);
    row.appendChild(night);
    row.appendChild(el("div", { class: "c-flags", role: "cell" }, [priced ? chipsFor(stay, search) : null]));
    row.appendChild(action);

    row.addEventListener("click", function (event) {
      if (event.target.closest && event.target.closest("a, button.copy, button.track")) return;
      toggleRow(search, stay, row);
    });
    return row;
  }

  function chipsFor(stay, search) {
    return flagChips(stayFlags(stay, alertUnder(search), search.alert?.require));
  }

  function staysCard(search, summary) {
    var all = orderStays(search.stays);
    var shown = state.showAll[search.id] ? all : defaultRows(search);
    var card = el("section", { class: "card stays" });
    card.appendChild(el("div", { class: "card-head" }, [el("h3", { text: "Stays" })]));
    var table = el("div", { class: "tbl", role: "table", "aria-label": "Stays for " + search.name });
    table.appendChild(el("div", { class: "tr head", role: "row" }, [
      el("div", { role: "columnheader", text: "Stay" }),
      el("div", { class: "num", role: "columnheader", text: "Total" }),
      el("div", { class: "num c-night", role: "columnheader", text: "A night" }),
      el("div", { role: "columnheader", text: "Flags" }),
      el("div", { role: "columnheader", class: "sr-only", text: "Action" })
    ]));
    var body = el("div", { role: "rowgroup" });
    if (!all.length) {
      body.appendChild(el("div", { class: "tr empty-row", role: "row" }, [
        el("div", { class: "cell-note", role: "cell", text: "No stays in this window" })
      ]));
    }
    shown.forEach(function (stay) {
      var key = search.id + "|" + stay.key;
      body.appendChild(stayRow(search, stay));
      if (state.open[key]) body.appendChild(buildDetail(search, stay, key));
    });
    table.appendChild(body);
    card.appendChild(table);

    var hidden = all.length - shown.length;
    if (state.showAll[search.id] && search.top !== null && search.top !== undefined && summary.priced > 0) {
      card.appendChild(footer("Show top " + search.top, "showall|" + search.id, search.id));
    } else if (hidden > 0) {
      card.appendChild(footer("Show all " + all.length, "showall|" + search.id, search.id));
    }
    return card;
  }

  function footer(label, focusKey, searchId) {
    var bar = el("div", { class: "tfoot" });
    var button = el("button", { type: "button", class: "link", text: label, "data-focus": focusKey });
    button.addEventListener("click", function () {
      state.showAll[searchId] = !state.showAll[searchId];
      renderApp();
    });
    bar.appendChild(button);
    return bar;
  }

  function heatCard(search, ref) {
    var card = el("section", { class: "card heat" });
    card.appendChild(el("div", { class: "card-head" }, [
      el("h3", { text: "By check-in" }),
      el("span", { class: "cal-unit", text: "Stay total in zł" })
    ]));
    var hasAlert = alertUnder(search) !== null;
    var nearText = hasAlert ? "At or up to 10% above the limit" : "Within 10% above the cheapest";
    var midText = hasAlert ? "10 to 25% above the alert" : "10 to 25% above the cheapest";
    var farText = hasAlert ? "More than 25% above the alert" : "More than 25% above the cheapest";
    card.appendChild(el("div", { class: "legend" }, [
      el("span", { "data-tip": "Priced below the alert threshold" }, [el("i", { class: "cell under", "aria-hidden": "true" }), "Below limit"]),
      el("span", { "data-tip": nearText }, [el("i", { class: "cell near", "aria-hidden": "true" }), "Near"]),
      el("span", { "data-tip": midText }, [el("i", { class: "cell mid", "aria-hidden": "true" }), "Mid"]),
      el("span", { "data-tip": farText }, [el("i", { class: "cell far", "aria-hidden": "true" }), "Far"]),
      el("span", { "data-tip": "No price for these dates" }, [el("i", { class: "cell sold", "aria-hidden": "true" }), "Sold out"])
    ]));
    var layout = calendarLayout(search.stays, ref, alertUnder(search));
    var grid = el("div", { class: "cal", role: "group", "aria-label": "Prices by check-in for " + search.name });
    grid.style.setProperty("--cols", String(Math.max(layout.cols, 1)));
    grid.style.setProperty("--rows", String(Math.max(layout.weekdays.length, 1)));
    layout.months.forEach(function (m) {
      var node = el("div", { class: "mon", text: m.label, "aria-hidden": "true" });
      node.style.gridColumn = String(m.col + 2);
      node.style.gridRow = "1";
      grid.appendChild(node);
    });
    layout.weekdays.forEach(function (day, lane) {
      var node = el("div", { class: "wd", text: WEEKDAY_LETTER[day], "aria-hidden": "true", "data-tip": WEEKDAY_NAME[day] });
      node.style.gridColumn = "1";
      node.style.gridRow = String(lane + 2);
      grid.appendChild(node);
    });
    function dayButton(c, month) {
      var key = search.id + "|" + c.stay.key;
      var label = (isPriced(c.stay) ? formatPln(c.stay.price) : "Sold out") + " · " + formatStay(c.stay.check_in, c.stay.check_out);
      var price = isPriced(c.stay) ? formatCompactPln(c.stay.price) : null;
      var cell = el("button", {
        type: "button",
        class: "cell " + c.tier,
        "aria-description": "Check out " + formatDay(c.stay.check_out) + (price && c.stay.price % 100 ? ". Total " + formatPln(c.stay.price) : ""),
        "aria-pressed": state.open[key] ? "true" : "false",
        "data-heat": key,
        "data-focus": "heat|" + key,
        "data-tip": label
      }, [
        el("span", { class: "sr-only", text: WEEKDAY_NAME[c.row] + " " + month.name + " " }),
        el("span", { class: "d", text: String(c.day) }),
        el("span", { class: "sr-only", text: ", " + month.month.slice(0, 4) + ". " }),
        price ? el("span", { class: "p", text: price }) : null,
        el("span", { class: "sr-only", text: price ? " zł" : "Sold out" })
      ]);
      cell.style.setProperty("--week", String(c.col + 2));
      cell.style.setProperty("--month-week", String(c.col - month.first + 2));
      cell.style.gridRow = String(c.lane + 2);
      cell.addEventListener("click", function () { heatClick(search, c.stay); });
      return cell;
    }
    calendarMonths(layout.cells).forEach(function (month) {
      var block = el("div", { class: "cal-month" });
      block.style.setProperty("--weeks", String(month.cols));
      block.appendChild(el("div", { class: "month-name", text: month.name + " " + month.month.slice(0, 4) }));
      layout.weekdays.forEach(function (day, lane) {
        var node = el("div", { class: "month-day", text: WEEKDAY_NAME[day].slice(0, 3), "aria-hidden": "true" });
        node.style.gridRow = String(lane + 2);
        block.appendChild(node);
      });
      month.cells.forEach(function (cell) { block.appendChild(dayButton(cell, month)); });
      grid.appendChild(block);
    });
    card.appendChild(el("div", { class: "cal-wrap" }, [grid]));
    return card;
  }

  function kpi(label, value, sub, tip, extraClass) {
    var classes = "kpi-value" + (extraClass ? " " + extraClass : "") + (value === DASH ? " none" : "");
    return el("div", { class: "kpi", "data-tip": tip }, [
      el("div", { class: "kpi-label", text: label }),
      el("div", { class: classes, text: value }),
      el("div", { class: "kpi-sub", text: sub || " " })
    ]);
  }

  function kpiRow(search, summary) {
    var c = summary.cheapest;
    var th = summary.threshold;
    var hasAlert = th !== null;
    var gap = priceGap(summary);
    var thText = gap ? gap.detail : hasAlert ? formatPln(th) : "no alert set";
    var underValue = hasAlert && summary.priced > 0 ? String(summary.underCount) : DASH;
    var underSub = !hasAlert ? "no alert set" : summary.priced > 0 ? "of " + summary.priced + " priced" : "no prices";
    var alertValue = gap ? gap.value : DASH;
    var alertGood = gap && gap.below;
    var lowValue = c && summary.vsLowPct !== null ? formatSignedPct(summary.vsLowPct) : DASH;
    var lowGood = c && summary.vsLowPct !== null && roundHalfUp(summary.vsLowPct) < 0;
    var cheapSub = c ? formatStay(c.check_in, c.check_out) : (summary.total ? "All sold out" : "No stays");
    return el("div", { class: "kpis" }, [
      kpi("Cheapest", c ? formatPln(c.price) : DASH, cheapSub, "Cheapest priced stay in this search, total for the whole stay"),
      kpi("Per night", c ? formatPln(summary.perNight) : DASH, c ? nightsText(search.nights) : "", "Cheapest stay's price per night"),
      kpi("Alert matches", underValue, underSub, "Stays matching the amount and every required filter"),
      kpi("vs alert", alertValue, thText, "The cheapest price must be strictly below the limit. Other alert filters still apply.", alertGood ? "good" : ""),
      kpi("vs 30-day low", lowValue, summary.lowest !== null ? formatPln(summary.lowest) : "no 30-day low", "Cheapest stay against the hotel's lowest price of the last 30 days", lowGood ? "good" : "")
    ]);
  }

  /* Trip cards -------------------------------------------------------------------------------------------- */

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
    card.appendChild(el("div", { class: "trip-head" }, [head, el("span", { class: "trip-nights", text: tripMeta(cfg) })]));

    if (live) {
      card.appendChild(el("div", { class: "trip-price" + (sold ? " none" : ""), text: sold ? "Sold out" : formatPln(live.price) }));
      if (!sold) card.appendChild(el("div", { class: "trip-sub", text: formatPln(live.per_night) + " a night" }));
      var delta = trackedChange(live);
      card.appendChild(el("dl", { class: "facts" }, [
        fact("Since tracked", delta ? formatSignedPln(delta.change) : DASH, isNumber(delta?.pct) ? formatSignedPct(delta.pct) : "",
          delta ? delta.tone : "none", "Price now minus the price at the first scan after tracking"),
        fact("Lowest seen", formatPln(live.lowest_seen), "", "none", "Lowest price recorded for this stay since it was tracked")
      ]));
      var parts = [live.room_name, live.meal_plan, live.offer_name, live.cancel].filter(function (p) { return typeof p === "string" && p; });
      if (parts.length) card.appendChild(el("p", { class: "trip-detail", text: parts.join(" · ") }));
      if (!sold) {
        var flags = stayFlags(live);
        if (flags.length) card.appendChild(flagChips(flags));
      }
      if (open) card.appendChild(tripDetail(cfg, live));
    } else {
      card.appendChild(el("p", { class: "trip-note", text: passed ? "Check-in passed" : "Scanning…" }));
    }

    var foot = el("div", { class: "trip-foot" });
    if (live && isPriced(live)) {
      var url = bookUrl(state.slug, live, cfg.adults);
      if (url) {
        foot.appendChild(el("a", {
          class: "btn primary",
          href: url,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "Book",
          "aria-label": "Book " + title + " on the booking site"
        }));
      } else {
        foot.appendChild(copyButton(live, cfg.adults));
      }
    }
    var untrack = el("button", { type: "button", class: "btn", text: "Untrack", disabled: !!state.editing, "data-focus": "untrack|" + cfg.id });
    untrack.addEventListener("click", guard(function () {
      runEdit("tracked", function (c) { return removeTracked(c, cfg.id, state.config); }, "Untrack");
    }));
    foot.appendChild(untrack);
    card.appendChild(foot);
    return card;
  }

  function trackedSection(today) {
    var section = el("section", { class: "tracked", "aria-labelledby": "trackedHead" });
    var head = el("div", { class: "sec-head" }, [el("h2", { id: "trackedHead", text: "Tracked trips" })]);
    if (!isConnected()) {
      var connect = el("button", { type: "button", class: "link", text: CONNECT_HINT, "data-focus": "connect|tracked" });
      connect.addEventListener("click", function () { requireConnected(); });
      head.appendChild(connect);
    }
    section.appendChild(head);
    section.appendChild(el("p", { class: "sec-note", text: "Tracked trips are watched on this page only. They don't send email." }));
    var status = pendingLine("tracked");
    if (status) section.appendChild(status);
    var rows = trackRows();
    if (!rows.length) {
      section.appendChild(el("p", { class: "empty-line", text: "Star a stay below to track its price." }));
      return section;
    }
    var grid = el("div", { class: "trips" });
    rows.forEach(function (row) { grid.appendChild(tripCard(row, today)); });
    section.appendChild(grid);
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
      el("p", { class: "scan-line", text: state.error ? "Results unavailable right now." : "Awaiting scan" }),
      state.error ? null : el("div", { class: "skel scan-skel", "aria-hidden": "true" })
    ]);
  }

  return { disconnectObservers, trackedSection, searchMeta, pendingLine, scanCard, kpiRow, staysCard, heatCard };
}

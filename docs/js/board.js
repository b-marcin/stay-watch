import {
  WEEKDAY_NAME, formatPln, formatCompactPln, formatSignedPct, formatStay, formatDay, roundHalfUp, isPriced,
  stayFlags, summarize, priceGap, alertUnder, calendarLayout, calendarMonths, heatBands, heatReference
} from "./domain.js";
import { findById, nightsText, effectiveConfig, isTrackedStay } from "./config.js";
import { terms, term } from "./comparison.js";

/* Cell heights for three to seven weekday rows. */
const CELL_HEIGHTS = [62, 58, 54, 50, 46];

/* One or two weekday rows leave room for wide cells: two months side by side, shorter as months are added. */
function cellSize(rows, months) {
  if (rows > 2) return { track: 44, height: CELL_HEIGHTS[rows - 3], columns: months };
  return { track: 54, height: months < 3 ? 84 : months < 5 ? 60 : 52, columns: 2 };
}

// A scan can restore focus to a date other than the current pick.
function setTabStop(cells, date) {
  cells.forEach((cell, key) => cell.setAttribute("tabindex", key === date ? "0" : "-1"));
}

/* The board: the price calendar picks a stay, the panel beside it shows that stay. The pick lives in state.pick for
   this page view only. Without a pick, or when the picked date has left the results, the cheapest stay shows.
   historyLabel names the history link of a priced stay. A sold-out stay always says "Price history". */
export function createBoard({
  state, el, window, kpi, bookAction, bookingSetup, trackButton, flagChips, starIcon, showHistory, openPair,
  historyLabel = "Price history"
}) {
  function link(label, focusKey, act) {
    const button = el("button", { type: "button", class: "link", text: label, "data-focus": focusKey });
    button.addEventListener("click", act);
    return button;
  }

  function verdict(stay, cheapest) {
    if (!isPriced(stay)) return "Sold out";
    if (stay === cheapest) return "Lowest total in this search";
    const more = stay.price - cheapest.price;
    return more ? formatPln(more) + " more than the cheapest" : "Same total as the cheapest";
  }

  function facts(search, stay) {
    const own = summarize({ ...search, stays: [stay] });
    const gap = priceGap(own);
    return el("div", { class: "pick-facts" }, [
      gap ? kpi("vs alert", gap.value, gap.detail,
        "This price must be strictly below the limit. Other alert filters still apply.", gap.below ? "good" : "") : null,
      own.vsLowPct !== null ? kpi("vs 30-day low", formatSignedPct(own.vsLowPct), formatPln(own.lowest),
        "This stay against the hotel's lowest price of the last 30 days", roundHalfUp(own.vsLowPct) < 0 ? "good" : "") : null,
      kpi("A night", formatPln(own.perNight), nightsText(stay.nights), "This stay's price per night")
    ]);
  }

  function termList(stay) {
    return el("dl", { class: "pick-terms" }, terms.map(([label, key]) => el("div", {}, [
      el("dt", { text: label }), el("dd", { text: term(stay, key) || "Not listed" })
    ])));
  }

  function calendarCard(search, summary, cells, choose) {
    const under = alertUnder(search);
    const layout = calendarLayout(search.stays, heatReference(summary), under);
    const months = calendarMonths(layout.cells);
    const dates = months.flatMap(month => month.cells);
    const hint = "Use up and down for adjacent dates, left and right for the same weekday. Enter selects a stay.";
    const distinguishMatches = under !== null && search.stays.some(stay =>
      isPriced(stay) && stay.price < summary.threshold && !stay.alert_match);
    const rows = Math.max(layout.weekdays.length, 1);
    const current = findById(effectiveConfig(state.config).searches, search.id);
    const roomy = rows < 3;
    const size = cellSize(rows, months.length);
    // Prices are shown in whole złoty, so the rounded amount decides whether five digits must fit.
    const long = search.stays.some(stay => isPriced(stay) && Math.round(stay.price / 100) >= 10000);
    const grid = el("div", { class: "cal" + (roomy ? " roomy" : "") + (long ? " long" : ""), role: "group",
      "aria-label": "Prices by check-in for " + search.name, "aria-description": hint });
    grid.style.setProperty("--weeks", String(Math.max(5, ...months.map(month => month.cols))));
    grid.style.setProperty("--rows", String(rows));
    grid.style.setProperty("--cell", size.height + "px");
    grid.style.setProperty("--track", size.track + "px");
    grid.style.setProperty("--columns", String(size.columns));

    // Columns are weeks. Up/down visit every listed date, including isolated and sold-out days.
    // Moving focus never changes the pick. Enter and Space retain native button activation.
    function moveFocus(event, current) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const index = dates.indexOf(current);
      let next;
      switch (event.key) {
        case "Home": next = dates[0]; break;
        case "End": next = dates.at(-1); break;
        case "ArrowUp": next = dates[index - 1]; break;
        case "ArrowDown": next = dates[index + 1]; break;
        case "ArrowLeft": next = dates.findLast(day => day.row === current.row && day.col < current.col); break;
        case "ArrowRight": next = dates.find(day => day.row === current.row && day.col > current.col); break;
        default: return;
      }
      event.preventDefault();
      if (!next) return;
      const target = cells.get(next.stay.key);
      setTabStop(cells, next.stay.key);
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }

    function dayButton(c, month) {
      const stay = c.stay;
      const price = isPriced(stay) ? formatCompactPln(stay.price) : null;
      const tracked = !!current && isTrackedStay(state.config, current, stay);
      const cell = el("button", {
        type: "button",
        class: "cell " + c.tier,
        "aria-description": "Check out " + formatDay(stay.check_out) + (price && stay.price % 100 ? ". Total " + formatPln(stay.price) : "")
          + (price && under !== null ? (stay.alert_match ? ". Alert match" : ". No alert match") : ""),
        "aria-pressed": "false",
        "data-heat": search.id + "|" + stay.key,
        "data-focus": "heat|" + search.id + "|" + stay.key,
        "data-tip": (price ? formatPln(stay.price) : "Sold out") + " · " + formatStay(stay.check_in, stay.check_out)
      }, [
        el("span", { class: "sr-only", text: WEEKDAY_NAME[c.row] + " " + month.name + " " }),
        el("span", { class: "d", text: String(c.day) }),
        el("span", { class: "sr-only", text: ", " + month.month.slice(0, 4) + ". " }),
        price ? el("span", { class: "p", text: price }) : el("span", { class: "p", text: "Sold", "aria-hidden": "true" }),
        el("span", { class: "sr-only", text: (price ? " zł" : "Sold out") + (tracked ? ", tracked" : "") }),
        tracked ? el("span", { class: "star", "aria-hidden": "true" }, [starIcon()]) : null,
        distinguishMatches && stay.alert_match ? el("span", { class: "match-mark", text: "✓", "aria-hidden": "true" }) : null
      ]);
      cell.style.gridColumn = String(c.col - month.first + 2);
      cell.style.gridRow = String(c.lane + 2);
      cell.addEventListener("click", function () { choose(stay); });
      cell.addEventListener("focus", function () {
        if (cell.getAttribute("tabindex") !== "0") setTabStop(cells, stay.key);
      });
      cell.addEventListener("keydown", function (event) { moveFocus(event, c); });
      cells.set(stay.key, cell);
      return cell;
    }

    months.forEach(function (month) {
      const block = el("div", { class: "cal-month" }, [
        el("div", { class: "month-name", text: month.name + " " + month.month.slice(0, 4) })
      ]);
      layout.weekdays.forEach(function (day, lane) {
        const name = el("div", { class: "month-day", text: WEEKDAY_NAME[day].slice(0, 3), "aria-hidden": "true" });
        name.style.gridRow = String(lane + 2);
        block.appendChild(name);
      });
      month.cells.forEach(function (cell) { block.appendChild(dayButton(cell, month)); });
      grid.appendChild(block);
    });

    // The colour key closes the grid. An odd number of roomy months leaves a free place beside the last one.
    const bands = heatBands(under).concat({ tier: "sold", label: "Sold out" });
    const legend = bands.map(band => el("span", {}, [el("i", { class: "cell " + band.tier, "aria-hidden": "true" }), band.label]));
    if (distinguishMatches && summary.underCount) {
      legend.unshift(el("span", { class: "legend-match", text: "✓ Alert match" }));
    }
    grid.appendChild(el("div", { class: "legend" + (roomy && months.length % 2 ? " beside" : "") }, legend));
    return el("section", { class: "card heat" }, [
      el("div", { class: "card-head" }, [
        el("h3", { text: "Prices by check-in" }),
        el("span", { class: "cal-unit", text: "Stay total in zł" })
      ]),
      grid,
      el("p", { class: "cal-hint", text: hint, "aria-hidden": "true" })
    ]);
  }

  return function boardPanel(search, summary) {
    const cheapest = summary.cheapest;
    const cells = new Map();
    const panel = el("section", { "aria-label": "Chosen stay" });
    const filtered = search.stays.some(stay => isPriced(stay) && summary.threshold !== null &&
      stay.price < summary.threshold && !stay.alert_match);
    const longPrice = search.stays.some(stay => isPriced(stay) && formatPln(stay.price).length > 8);
    const bar = el("div", { class: "pick-bar", role: "group", "aria-label": "Chosen stay summary" });
    const status = el("p", { class: "sr-only", role: "status" });
    let history = null;
    let heading;

    function shownStay() {
      const key = state.pick.get(search.id);
      return search.stays.find(stay => stay.key === key) || cheapest;
    }

    function drawEmpty() {
      history = null;
      panel.className = "card pick-none";
      panel.appendChild(el("h3", { text: summary.total ? "Everything is sold out" : "No stays in this window" }));
      if (summary.total) {
        panel.appendChild(el("p", { text: summary.total + (summary.total === 1 ? " stay checked" : " stays checked") }));
      }
    }

    function drawStay(stay) {
      const priced = isPriced(stay);
      const id = search.id + "|" + stay.key;
      const flags = priced ? stayFlags(stay) : [];
      const discounted = priced && stay.original > stay.price;
      heading = el("h3", { class: "pick-dates", tabindex: "-1", "data-focus": "pick-title|" + id,
        text: formatStay(stay.check_in, stay.check_out) });
      const calendarLink = stay === cheapest && cells.size
        ? link("View calendar", "pick-calendar|" + search.id, function () {
            const cell = cells.get(stay.key);
            cell.focus({ preventScroll: true });
            cell.scrollIntoView({ block: "center" });
          }) : null;
      history = link(priced ? historyLabel : "Price history", "history|" + id, function () { showHistory(search, stay); });
      panel.className = "pick";
      panel.appendChild(el("div", { class: "pick-in" + (priced ? "" : " sold") }, [
        el("div", { class: "pick-main" }, [
          el("div", { class: "pick-label" }, [
            el("span", { text: stay !== cheapest ? "Your pick" : summary.priced > 1 ? "Cheapest of " + summary.priced : "Cheapest" }),
            stay !== cheapest ? link(cheapest ? "Back to cheapest" : "Clear pick", "pick-back|" + search.id, back) : calendarLink
          ]),
          heading,
          el("div", { class: "pick-total" }, [
            el("strong", { class: "pick-price", text: priced ? formatPln(stay.price) : "Sold out" }),
            priced ? el("div", { class: "pick-note" }, [
              discounted ? el("span", { class: "was", text: formatPln(stay.original) }) : null,
              el("span", { text: verdict(stay, cheapest) })
            ]) : null
          ]),
          flags.length ? flagChips(flags) : null,
          priced && summary.threshold !== null && stay.price < summary.threshold && !stay.alert_match
            ? el("p", { class: "pick-filter", text: "Below the limit, but other alert filters aren’t met." }) : null
        ]),
        priced ? el("div", { class: "pick-side" }, [facts(search, stay), termList(stay)]) :
          cheapest ? el("div", { class: "pick-side sold-info" }, [
            el("p", { text: "No rooms were available for these dates at the last scan." }),
            el("p", { text: "Lowest available total · " + formatPln(cheapest.price) + " · " +
              formatStay(cheapest.check_in, cheapest.check_out) })
          ]) : null,
        el("div", { class: "pick-acts" }, [
          priced ? bookAction(stay, search.adults, "pick-act|" + search.id) : null,
          trackButton(search, stay, true)
        ]),
        el("div", { class: "pick-links" }, [
          priced ? bookingSetup(search.id) : null,
          history,
          priced && stay !== cheapest
            ? link("Compare with cheapest", "pick-compare|" + search.id, function () { openPair(search, stay, cheapest); }) : null
        ])
      ]));
      const details = el("button", { type: "button", class: "bar-text", "data-focus": "bar-details|" + search.id }, [
        el("span", { text: formatStay(stay.check_in, stay.check_out) }),
        el("span", { class: "bar-total" }, [
          el("strong", { text: priced ? formatPln(stay.price) : "Sold out" }),
          el("span", { class: "bar-details", text: "View stay" })
        ])
      ]);
      details.addEventListener("click", function () {
        heading.focus({ preventScroll: true });
        panel.scrollIntoView({ block: "start" });
      });
      bar.appendChild(details);
      if (priced) bar.appendChild(bookAction(stay, search.adults, "bar-act|" + search.id));
    }

    function draw() {
      const stay = shownStay();
      panel.textContent = "";
      bar.textContent = "";
      bar.hidden = !stay;
      if (stay) drawStay(stay);
      else drawEmpty();
      setTabStop(cells, stay ? stay.key : cells.keys().next().value);
      cells.forEach(function (cell, key) {
        cell.setAttribute("aria-pressed", stay && stay.key === key ? "true" : "false");
      });
    }

    function choose(stay) {
      if (state.pick.get(search.id) === stay.key) {
        setTabStop(cells, stay.key);
        return;
      }
      state.pick.set(search.id, stay.key);
      draw();
      status.textContent = formatStay(stay.check_in, stay.check_out) + ", " +
        (isPriced(stay) ? formatPln(stay.price) + ", " + verdict(stay, cheapest) : "sold out");
    }

    /* Focus returns to the calendar. Scroll only if that date is off screen or behind the bar. */
    function back() {
      const left = shownStay();
      state.pick.delete(search.id);
      status.textContent = "";
      draw();
      const target = cells.get((cheapest || left).key) || history;
      if (!target) return;
      if (!cheapest) setTabStop(cells, left.key);
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }

    const calendar = search.stays.length >= 3 ? calendarCard(search, summary, cells, choose) : null;
    draw();
    // The bar follows the calendar card, so it sticks only while the calendar is on screen.
    return el("div", { class: "board" + (calendar ? "" : " solo") +
      (cheapest ? "" : " all-sold") + (filtered ? " has-filter" : "") + (longPrice ? " long-price" : "") }, [
      panel,
      calendar ? el("div", { class: "board-cal" }, [calendar, bar]) : null,
      status
    ]);
  };
}

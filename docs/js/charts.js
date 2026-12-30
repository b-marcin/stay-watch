import {
  isNumber, formatPln, formatDayMonthTime, alertUnder
} from "./domain.js";
import {
  historySeries, chartGeometry, referenceLabel
} from "./chart-geometry.js";

export function createCharts({window, state, el, svgEl, showTip, hideTip}) {
  const observers = new Map();
  /* Charts and observers */
  function disconnectObservers() {
    observers.forEach(function (observer) { observer.disconnect(); });
    observers.clear();
  }

  function attachChart(box, series, refs, owner) {
    // Both the reference key and the plot occupy their final space before
    // scrollIntoView or the first ResizeObserver notification.
    if (!series.points.some(point => point.price !== null)) {
      box.appendChild(el("p", { class: "cell-note", text: "No prices recorded" }));
      return;
    }
    if (refs.length) box.appendChild(chartKey(refs));
    const plot = el("div", { class: "chart-plot" });
    box.appendChild(plot);
    var lastWidth = -1;
    function run() {
      var width = Math.round(plot.clientWidth);
      if (width > 0 && width !== lastWidth) {
        lastWidth = width;
        drawHistory(plot, series, refs, Math.max(width, 260));
      }
    }
    if (window.ResizeObserver) {
      var observer = new window.ResizeObserver(run);
      observer.observe(plot);
      observers.set(owner, observer);
    }
    run();
  }

  function historyRowsFor(historyKey, key) {
    var bucket = state.history[historyKey];
    if (!bucket || typeof bucket !== "object") return [];
    var rows = bucket[key];
    return Array.isArray(rows) ? rows : [];
  }

  function historyRows(search, stay) {
    return historyRowsFor(search.history_key, stay.key);
  }

  function buildHistorySvg(geo, series) {
    var svg = svgEl("svg", {
      class: "chart",
      viewBox: "0 0 " + geo.width + " " + geo.height,
      width: geo.width,
      height: geo.height,
      role: "img",
      tabindex: "0"
    });
    var latest = series.points.at(-1);
    var lowest = null;
    series.points.forEach(function (p) { if (p.price !== null && (lowest === null || p.price < lowest)) lowest = p.price; });
    svg.setAttribute("aria-label", "Price history: " + series.points.length + " records, lowest " +
      formatPln(lowest) + (latest.price === null ? ", sold out now" : ", latest " + formatPln(latest.price)));

    geo.yTicks.forEach(function (tick) {
      svg.appendChild(svgEl("line", { class: "grid", x1: geo.plot.left, x2: geo.plot.right, y1: tick.y, y2: tick.y }));
      var label = svgEl("text", { class: "ax", x: geo.plot.left - 6, y: tick.y + 4, "text-anchor": "end" });
      label.textContent = tick.label;
      svg.appendChild(label);
    });

    geo.refLines.forEach(function (ref) {
      svg.appendChild(svgEl("line", { class: "ref-" + ref.kind, x1: geo.plot.left, x2: geo.plot.right, y1: ref.y, y2: ref.y }));
    });

    var d = "";
    var open = false;
    geo.steps.forEach(function (seg) {
      if (seg.price === null) {
        open = false;
        return;
      }
      if (!open) {
        d += "M" + seg.x1.toFixed(1) + " " + seg.y.toFixed(1);
        open = true;
      } else {
        d += "V" + seg.y.toFixed(1);
      }
      d += "H" + seg.x2.toFixed(1);
    });
    if (d) svg.appendChild(svgEl("path", { class: "step", d: d }));

    geo.dots.forEach(function (dot) {
      var node = svgEl("circle", { class: dot.price === null ? "dot gone" : "dot", cx: dot.x.toFixed(1), cy: dot.y.toFixed(1), r: dot.price === null ? 3 : 3.5 });
      svg.appendChild(node);
    });

    geo.xTicks.forEach(function (tick) {
      var label = svgEl("text", { class: "ax", x: tick.x.toFixed(1), y: geo.height - 6, "text-anchor": tick.anchor });
      label.textContent = tick.label;
      svg.appendChild(label);
    });

    var cursor = svgEl("line", { class: "cursor", x1: 0, x2: 0, y1: geo.plot.top, y2: geo.plot.bottom, visibility: "hidden" });
    var hl = svgEl("circle", { class: "hl", cx: 0, cy: 0, r: 5, visibility: "hidden" });
    svg.appendChild(cursor);
    svg.appendChild(hl);

    var index = geo.dots.length - 1;

    function describe(i) {
      var dot = geo.dots[i];
      var sub = formatDayMonthTime(dot.t, series.points[i].offset) + (dot.offer ? " · " + dot.offer : "");
      return { main: dot.price === null ? "Sold out" : formatPln(dot.price), sub: sub };
    }

    function select(i, rect) {
      index = i;
      var dot = geo.dots[i];
      cursor.setAttribute("x1", dot.x.toFixed(1));
      cursor.setAttribute("x2", dot.x.toFixed(1));
      cursor.setAttribute("visibility", "visible");
      hl.setAttribute("cx", dot.x.toFixed(1));
      hl.setAttribute("cy", dot.y.toFixed(1));
      hl.setAttribute("visibility", "visible");
      var text = describe(i);
      showTip(rect, text.main, text.sub);
    }

    function nearest(clientX) {
      var box = svg.getBoundingClientRect();
      var px = (clientX - box.left) * (geo.width / box.width);
      var best = 0;
      geo.dots.forEach(function (dot, i) {
        if (Math.abs(dot.x - px) < Math.abs(geo.dots[best].x - px)) best = i;
      });
      return best;
    }

    function clear() {
      cursor.setAttribute("visibility", "hidden");
      hl.setAttribute("visibility", "hidden");
      hideTip();
    }

    svg.addEventListener("pointermove", function (event) {
      if (event.pointerType && event.pointerType !== "mouse") return;
      var i = nearest(event.clientX);
      select(i, { left: event.clientX, right: event.clientX, top: event.clientY - 6, bottom: event.clientY + 6 });
    });
    svg.addEventListener("pointerleave", clear);
    svg.addEventListener("focus", function () {
      var box = svg.getBoundingClientRect();
      var dot = geo.dots[index];
      var x = box.left + dot.x * (box.width / geo.width);
      var y = box.top + dot.y * (box.height / geo.height);
      select(index, { left: x, right: x, top: y - 6, bottom: y + 6 });
    });
    svg.addEventListener("blur", clear);
    svg.addEventListener("keydown", function (event) {
      var next = null;
      if (event.key === "ArrowLeft") next = Math.max(0, index - 1);
      else if (event.key === "ArrowRight") next = Math.min(geo.dots.length - 1, index + 1);
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = geo.dots.length - 1;
      else if (event.key === "Escape") { clear(); return; }
      if (next === null) return;
      event.preventDefault();
      var box = svg.getBoundingClientRect();
      var dot = geo.dots[next];
      var x = box.left + dot.x * (box.width / geo.width);
      var y = box.top + dot.y * (box.height / geo.height);
      select(next, { left: x, right: x, top: y - 6, bottom: y + 6 });
    });
    return svg;
  }

  /* The reference lines' names and values, above the plot so they never cross the price line. */
  function chartKey(refs) {
    return el("div", { class: "chart-key" }, refs.map(function (ref) {
      const label = referenceLabel(ref);
      return el("span", {}, [
        el("i", { class: "key-" + ref.kind, "aria-hidden": "true" }),
        label.charAt(0).toUpperCase() + label.slice(1)
      ]);
    }));
  }

  function drawHistory(box, series, refs, width) {
    box.textContent = "";
    var geo = chartGeometry(series, {
      width: width,
      height: width < 480 ? 184 : 212,
      refs: refs
    });
    box.appendChild(buildHistorySvg(geo, series));
  }

  /* Reference lines for a stay in the stays table: the search's threshold and the hotel's 30-day low. */
  function refsForStay(search, stay) {
    var refs = [];
    var under = alertUnder(search);
    if (under !== null) refs.push({ kind: "alert", value: under * 100 });
    if (isNumber(stay.recent_lowest)) refs.push({ kind: "low", value: stay.recent_lowest });
    return refs;
  }

  /* One full-width cell. `below` stays outside the chart box because each redraw empties the box. */
  function buildDetail(search, stay, key, below) {
    var box = el("div", { class: "chart-box" });
    var detail = el("div", { class: "tr-detail", role: "row", "data-detail": key }, [
      el("div", { role: "cell", "aria-colspan": "5" }, [box, below])
    ]);
    var series = historySeries(historyRows(search, stay), state.latest.scanned_at);
    var refs = refsForStay(search, stay);
    attachChart(box, series, refs, detail);
    return detail;
  }

  /* Price history for a tracked trip, with the first price and the lowest price seen as reference lines. */
  function tripDetail(cfg, live) {
    var wrap = el("div", { class: "trip-chart", "data-detail": "trip|" + cfg.id });
    var box = el("div", { class: "chart-box", role: "group", "aria-label": "Price history for this trip" });
    wrap.appendChild(box);
    var series = historySeries(historyRowsFor(live.history_key, live.key), state.latest.scanned_at);
    var refs = [];
    if (isNumber(live.first_price)) refs.push({ kind: "first", value: live.first_price });
    if (isNumber(live.lowest_seen)) refs.push({ kind: "lowest", value: live.lowest_seen });
    attachChart(box, series, refs, wrap);
    return wrap;
  }

  function detachChart(owner) {
    observers.get(owner)?.disconnect();
    observers.delete(owner);
  }
  return { disconnectObservers, detachChart, buildDetail, tripDetail };
}

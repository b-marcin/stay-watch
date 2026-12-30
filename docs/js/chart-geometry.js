import {
  NBSP, isNumber, groupDigits, formatPln, isoOffsetMinutes, formatDayMonth
} from "./domain.js";

const CHART_STEPS = [5000, 10000, 20000, 25000, 50000, 100000];

/* Axis labels: 1200 -> "1,2k" and 950 -> "950" when compact; with compact off, 1200 -> "1 200". Compact applies
   only to whole hundreds, and pickAxis allows it only on whole-hundred steps, so neighbours never round together. */
function formatAxisPln(grosze, compact) {
  var pln = Math.round(grosze / 100);
  if (compact !== false && Math.abs(pln) >= 1000 && pln % 100 === 0) {
    return (pln / 1000).toString().replace(".", ",") + "k";
  }
  return groupDigits(pln);
}

/* Price history for one stay: points sorted by time, end at the latest scan. */
export function historySeries(rows, scannedAt) {
  var offset = isoOffsetMinutes(scannedAt);
  var points = [];
  (Array.isArray(rows) ? rows : []).forEach(function (row) {
    if (!Array.isArray(row) || typeof row[0] !== "string") return;
    var t = Date.parse(row[0]);
    if (!isNumber(t)) return;
    points.push({
      t: t,
      offset: isoOffsetMinutes(row[0]),
      price: isNumber(row[1]) ? row[1] : null,
      offer: typeof row[2] === "string" ? row[2] : null,
      room: typeof row[3] === "string" ? row[3] : null
    });
  });
  points.sort(function (a, b) { return a.t - b.t; });
  var end = Date.parse(scannedAt);
  var last = points.length ? points[points.length - 1].t : null;
  if (!isNumber(end)) end = last;
  if (end !== null && last !== null && end < last) end = last;
  return { points: points, end: end, offset: offset };
}

function pickStep(range) {
  for (var i = 0; i < CHART_STEPS.length; i++) {
    if (range / CHART_STEPS[i] <= 4) return CHART_STEPS[i];
  }
  var unit = CHART_STEPS[CHART_STEPS.length - 1];
  return Math.ceil(range / (4 * unit)) * unit;
}

/* Tick step and label style for one y axis. The style follows the step: whole-hundred steps (100 zł and up) may
   read "1,3k"; finer steps (50 zł, 250 zł) read "1 250", "1 300", so every tick reads differently. */
function pickAxis(lo, hi, pad) {
  var step = pickStep(hi - lo + 2 * pad);
  var yMin = Math.floor((lo - pad) / step) * step;
  var yMax = Math.ceil((hi + pad) / step) * step;
  if (yMax <= yMin) yMax = yMin + step;
  return { step: step, yMin: yMin, yMax: yMax, compact: step % 10000 === 0 };
}

const REF_LABEL = { alert: "alert", low: "30-day low", first: "first", lowest: "lowest" };

export function referenceLabel(ref) {
  return REF_LABEL[ref.kind] + " " + formatPln(ref.value);
}

/* Geometry for the step chart. Returns null when there is no price to draw. opts.refs holds the
   reference lines: [{kind, value}] with kind alert, low, first or lowest. */
export function chartGeometry(series, opts) {
  var pts = series.points || [];
  if (!pts.length || series.end === null) return null;
  var prices = pts.filter(function (p) { return p.price !== null; }).map(function (p) { return p.price; });
  if (!prices.length) return null;
  var W = opts.width;
  var H = opts.height;
  var plot = { left: 46, right: W - 12, top: 14, bottom: H - 26 };
  var refs = [];
  (opts.refs || []).forEach(function (r) {
    if (r && isNumber(r.value) && REF_LABEL[r.kind]) refs.push({ kind: r.kind, value: r.value });
  });
  var values = prices.concat(refs.map(function (r) { return r.value; }));
  var lo = Math.min.apply(null, values);
  var hi = Math.max.apply(null, values);
  var span = hi - lo;
  if (span <= 0) span = Math.max(hi, 1) * 0.1;
  var pad = span * 0.12;
  var axis = pickAxis(lo, hi, pad);
  var step = axis.step;
  var yMin = axis.yMin;
  var yMax = axis.yMax;
  var t0 = pts[0].t;
  var t1 = series.end;
  function xOf(t) {
    if (t1 === t0) return (plot.left + plot.right) / 2;
    return plot.left + (t - t0) / (t1 - t0) * (plot.right - plot.left);
  }
  function yOf(v) { return plot.bottom - (v - yMin) / (yMax - yMin) * (plot.bottom - plot.top); }

  var steps = [];
  var dots = [];
  pts.forEach(function (p, i) {
    var x1 = xOf(p.t);
    var x2 = xOf(i + 1 < pts.length ? pts[i + 1].t : t1);
    steps.push({ x1: x1, x2: x2, price: p.price, y: p.price === null ? null : yOf(p.price) });
    dots.push({ x: x1, y: p.price === null ? plot.bottom - 5 : yOf(p.price), idx: i, price: p.price, t: p.t, offer: p.offer });
  });

  var yTicks = [];
  for (var v = yMin; v <= yMax; v += step) {
    yTicks.push({ y: yOf(v), label: formatAxisPln(v, axis.compact) });
  }

  var xTicks = [];
  var n = t1 === t0 ? 1 : W < 420 ? 3 : 4;
  // Interpolated ticks have no recorded UTC offset of their own.
  var warsawDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", day: "numeric", month: "short" });
  for (var k = 0; k < n; k++) {
    var t = n === 1 ? t0 : t0 + (t1 - t0) * k / (n - 1);
    var label = k === 0 ? formatDayMonth(t, pts[0].offset ?? series.offset)
      : k === n - 1 ? formatDayMonth(t, series.offset) : warsawDay.format(t).replace(" ", NBSP);
    xTicks.push({ x: xOf(t), label: label, anchor: n === 1 ? "middle" : k === 0 ? "start" : k === n - 1 ? "end" : "middle" });
  }

  /* Reference lines and their labels. Low values sit their label under the line, the rest above it; a label that
     would touch the one before it is pushed down. */
  var refLines = refs.map(function (r) {
    var y = yOf(r.value);
    var below = r.kind === "low" || r.kind === "lowest";
    return {
      kind: r.kind,
      value: r.value,
      y: y,
      label: referenceLabel(r),
      anchor: below ? "start" : "end",
      labelY: below ? y + 13 : y - 5
    };
  });
  var sorted = refLines.slice().sort(function (a, b) { return a.labelY - b.labelY; });
  var floor = -Infinity;
  sorted.forEach(function (r) {
    if (r.labelY < floor + 12) r.labelY = floor + 12;
    floor = r.labelY;
  });

  return {
    width: W,
    height: H,
    plot: plot,
    yMin: yMin,
    yMax: yMax,
    t0: t0,
    t1: t1,
    steps: steps,
    dots: dots,
    yTicks: yTicks,
    xTicks: xTicks,
    refLines: refLines
  };
}

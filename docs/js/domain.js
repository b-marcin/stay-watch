const STALE_AFTER_HOURS = 7;
const SLUG_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
export const NNBSP = " ";
export const NBSP = " ";
const MINUS = "−";
const ARROW = "→";
export const DASH = "—";
export const DAY_MS = 86400000;
/* Calendar colour bands, cheapest first. A price belongs to the first band whose `below` (percent of the
   reference price) it is under. The legend shows the same rows. */
const LIMIT_BANDS = [
  { tier: "great", below: 90, label: "Over 10% below limit" },
  { tier: "good", below: 100, label: "Below limit" },
  { tier: "fair", below: 110, label: "Up to 10% above" },
  { tier: "high", below: 125, label: "10–25% above" },
  { tier: "steep", below: Infinity, label: "25%+ above" }
];
const CHEAPEST_BANDS = [
  { tier: "great", below: 105, label: "Within 5% of cheapest" },
  { tier: "good", below: 110, label: "5–10% above" },
  { tier: "fair", below: 125, label: "10–25% above" },
  { tier: "high", below: 150, label: "25–50% above" },
  { tier: "steep", below: Infinity, label: "50%+ above" }
];
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_LETTER = ["M", "T", "W", "T", "F", "S", "S"];
export const WEEKDAY_NAME = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function isNumber(value) {
  return typeof value === "number" && isFinite(value);
}

export function roundHalfUp(value) {
  return (value < 0 ? -1 : 1) * Math.round(Math.abs(value));
}

export function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

export function groupDigits(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, NNBSP);
}

/* 1270 -> "1 270 zł"; cents only when present, "123,45 zł". */
export function formatPln(grosze) {
  if (!isNumber(grosze)) return DASH;
  var sign = grosze < 0 ? MINUS : "";
  var abs = Math.round(Math.abs(grosze));
  var whole = Math.floor(abs / 100);
  var rest = abs % 100;
  return sign + groupDigits(whole) + (rest ? "," + pad2(rest) : "") + NBSP + "zł";
}

/* Compact whole-złoty price for dense cells: 100300 -> "1 003". */
export function formatCompactPln(grosze) {
  if (!isNumber(grosze)) return DASH;
  return groupDigits(Math.round(grosze / 100));
}

/* Signed whole percent with a real minus; zero reads ±0%. */
export function formatSignedPct(value) {
  if (!isNumber(value)) return DASH;
  var r = roundHalfUp(value);
  if (r === 0) return "±0%";
  return (r > 0 ? "+" : MINUS) + Math.abs(r) + "%";
}

/* Signed złoty change: "−57 zł", "+35 zł", "±0 zł". */
export function formatSignedPln(grosze) {
  if (!isNumber(grosze)) return DASH;
  if (grosze === 0) return "±" + formatPln(0);
  return (grosze > 0 ? "+" : MINUS) + formatPln(Math.abs(grosze));
}

/* Price drop label: "▼ 13%", "▼ <1%" under half a percent. */
function formatDrop(pct) {
  var r = roundHalfUp(pct);
  return r < 1 ? "▼ <1%" : "▼ " + r + "%";
}

export function parseIsoDay(iso) {
  if (typeof iso !== "string") return null;
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m || +m[1] < 1) return null;
  var d = new Date(0);
  d.setUTCFullYear(+m[1], +m[2] - 1, +m[3]);
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return d.getTime();
}

/* "Fri 5 Dec" */
export function formatDay(iso) {
  var t = parseIsoDay(iso);
  if (t === null) return DASH;
  var d = new Date(t);
  return WEEKDAY_SHORT[d.getUTCDay()] + NBSP + d.getUTCDate() + NBSP + MONTH_SHORT[d.getUTCMonth()];
}

/* "Fri 5 Dec → Sun 7 Dec" */
export function formatStay(checkIn, checkOut) {
  return formatDay(checkIn) + " " + ARROW + " " + formatDay(checkOut);
}

/* "1 Dec 2026 – 1 Mar 2027" */
export function formatWindow(start, end) {
  function part(iso) {
    var t = parseIsoDay(iso);
    if (t === null) return DASH;
    var d = new Date(t);
    return d.getUTCDate() + NBSP + MONTH_SHORT[d.getUTCMonth()] + NBSP + d.getUTCFullYear();
  }
  return part(start) + " – " + part(end);
}

export function isoOffsetMinutes(iso) {
  if (typeof iso !== "string") return 0;
  if (/Z$/.test(iso)) return 0;
  var m = /([+-])(\d{2}):?(\d{2})$/.exec(iso);
  if (!m) return 0;
  var minutes = (+m[2]) * 60 + (+m[3]);
  return m[1] === "-" ? -minutes : minutes;
}

/* Wall-clock parts of an instant in the scanner's own offset (Warsaw in production). */
export function wallParts(ms, offsetMinutes) {
  var d = new Date(ms + offsetMinutes * 60000);
  return { day: d.getUTCDate(), month: d.getUTCMonth(), year: d.getUTCFullYear(), hh: d.getUTCHours(), mm: d.getUTCMinutes() };
}

export function formatDayMonth(ms, offsetMinutes) {
  var p = wallParts(ms, offsetMinutes);
  return p.day + NBSP + MONTH_SHORT[p.month];
}

export function formatDayMonthTime(ms, offsetMinutes) {
  var p = wallParts(ms, offsetMinutes);
  return p.day + NBSP + MONTH_SHORT[p.month] + NBSP + pad2(p.hh) + ":" + pad2(p.mm);
}

/* Freshness pill. Floors minutes and hours; stale when older than 7 hours. */
export function freshness(scannedAt, nowMs) {
  var then = Date.parse(scannedAt);
  if (!isNumber(then)) return { known: false, stale: false, label: "updated " + DASH, ageMinutes: null };
  var age = Math.max(0, nowMs - then);
  var minutes = Math.floor(age / 60000);
  var hours = Math.floor(age / 3600000);
  var days = Math.floor(age / DAY_MS);
  var label;
  if (minutes < 1) label = "updated just now";
  else if (minutes < 60) label = "updated " + minutes + " min ago";
  else if (hours < 24) label = "updated " + hours + " h ago";
  else label = "updated " + days + " d ago";
  return { known: true, stale: age > STALE_AFTER_HOURS * 3600000, label: label, ageMinutes: minutes };
}

export function isPriced(stay) {
  return !!stay && !stay.sold_out && isNumber(stay.price);
}

/* Cheaper than the hotel's own 30-day lowest: the same test as the alert's recent_low filter. */
function isBelowLowest(stay) {
  return isPriced(stay) && isNumber(stay.recent_lowest) && stay.price < stay.recent_lowest;
}

function isDropped(stay) {
  return isPriced(stay) && isNumber(stay.previous_price) && stay.previous_price > stay.price;
}

function hasFewRooms(stay) {
  return isPriced(stay) && isNumber(stay.rooms_left) && stay.rooms_left <= 2;
}

/* Attention flags for one stay, in display order. Each has a short label and a tooltip. The scanner alone
   decides alert_match; tracked trips have none. */
export function stayFlags(stay) {
  var out = [];
  if (stay.alert_match) {
    out.push({ kind: "under", label: "Alert match", tip: "Matches the amount and every required filter" });
  }
  if (isBelowLowest(stay)) {
    out.push({ kind: "low", label: "30-day low", tip: "Below the hotel's lowest price of the last 30 days, " + formatPln(stay.recent_lowest) });
  }
  if (isDropped(stay)) {
    var pct = (stay.previous_price - stay.price) * 100 / stay.previous_price;
    out.push({ kind: "drop", label: formatDrop(pct), tip: "Was " + formatPln(stay.previous_price) + " at the previous recorded price" });
  }
  if (hasFewRooms(stay)) {
    out.push({ kind: "rooms", label: stay.rooms_left + " left", tip: "Rooms left for this stay: " + stay.rooms_left });
  }
  return out;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* Priced stays by price, then sold-out stays by date (greyed, at the bottom). */
export function orderStays(stays) {
  var list = Array.isArray(stays) ? stays : [];
  var priced = list.filter(isPriced).sort(function (a, b) {
    return (a.price - b.price) || compareText(a.check_in, b.check_in) || compareText(a.check_out, b.check_out);
  });
  var sold = list.filter(function (s) { return !isPriced(s); }).sort(function (a, b) {
    return compareText(a.check_in, b.check_in) || compareText(a.check_out, b.check_out);
  });
  return priced.concat(sold);
}

/* This compares price alone. The scanner can still reject a stay on other filters. */
export function priceGap(summary) {
  if (!summary.cheapest || !isNumber(summary.threshold)) return null;
  var delta = summary.cheapest.price - summary.threshold;
  var limit = formatPln(summary.threshold);
  if (delta === 0) {
    return { value: "At limit", below: false, detail: limit + " · needs a drop of " + formatPln(1) };
  }
  if (!isNumber(summary.vsAlertPct) || roundHalfUp(summary.vsAlertPct) === 0) {
    return { value: formatSignedPln(delta), below: delta < 0, detail: "Limit " + limit };
  }
  return {
    value: formatSignedPct(summary.vsAlertPct),
    below: delta < 0,
    detail: formatPln(Math.abs(delta)) + (delta < 0 ? " below " : " above ") + limit
  };
}

/* The search's email limit in whole złoty, or null when the search sends no alerts. */
export function alertUnder(search) {
  return search && search.alert && isNumber(search.alert.under) ? search.alert.under : null;
}

export function summarize(search) {
  var stays = Array.isArray(search.stays) ? search.stays : [];
  var priced = stays.filter(isPriced);
  var cheapest = null;
  priced.forEach(function (s) {
    if (!cheapest || s.price < cheapest.price || (s.price === cheapest.price && s.check_in < cheapest.check_in)) {
      cheapest = s;
    }
  });
  var under = alertUnder(search);
  var threshold = under === null ? null : under * 100;
  var perNight = null;
  if (cheapest) {
    perNight = isNumber(cheapest.per_night) ? cheapest.per_night : Math.floor(cheapest.price / cheapest.nights);
  }
  return {
    total: stays.length,
    priced: priced.length,
    soldOut: stays.length - priced.length,
    cheapest: cheapest,
    perNight: perNight,
    threshold: threshold,
    underCount: priced.filter(function (s) { return s.alert_match; }).length,
    vsAlertPct: cheapest && threshold > 0 ? (cheapest.price - threshold) * 100 / threshold : null,
    lowest: cheapest && isNumber(cheapest.recent_lowest) ? cheapest.recent_lowest : null,
    vsLowPct: cheapest && isNumber(cheapest.recent_lowest) && cheapest.recent_lowest > 0
      ? (cheapest.price - cheapest.recent_lowest) * 100 / cheapest.recent_lowest : null
  };
}

/* Heat reference in grosze: the alert limit, else the cheapest priced stay. */
export function heatReference(summary) {
  if (summary.threshold !== null) return summary.threshold;
  return summary.cheapest ? summary.cheapest.price : null;
}

export function heatBands(under) {
  return isNumber(under) ? LIMIT_BANDS : CHEAPEST_BANDS;
}

export function heatTier(stay, ref, under) {
  if (!isPriced(stay)) return "sold";
  if (stay.price === 0) return "great";
  if (!(ref > 0)) return "steep";
  return heatBands(under).find(function (band) { return stay.price * 100 < ref * band.below; }).tier;
}

/* Rows shown before "Show all": top N priced plus every priced stay with a flag. Everything when top is null
   or nothing is priced. Sold-out rows stay hidden until "Show all". */
export function defaultRows(search) {
  var ordered = orderStays(search.stays);
  var anyPriced = ordered.some(isPriced);
  if (search.top === null || search.top === undefined || !anyPriced) return ordered;
  var rank = 0;
  return ordered.filter(function (s) {
    if (!isPriced(s)) return false;
    rank += 1;
    return rank <= search.top || stayFlags(s).length > 0;
  });
}

export function isValidSlug(value) {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

/* The one allowed booking URL: the slug comes from localStorage at runtime. */
export function bookUrl(slug, stay, adults) {
  if (!isValidSlug(slug) || !isPriced(stay)) return null;
  return "https://booking.profitroom.com/pl/" + encodeURIComponent(slug) +
    "/pricelist/rooms?check-in=" + encodeURIComponent(stay.check_in) +
    "&check-out=" + encodeURIComponent(stay.check_out) +
    "&r1_adults=" + encodeURIComponent(String(adults)) + "&currency=PLN";
}

export function copyText(stay, adults) {
  return stay.check_in + " to " + stay.check_out + ", " + adults + (adults === 1 ? " adult" : " adults");
}

/* Check-in calendar: weeks as columns (Monday first), one row per weekday that holds a check-in in this search. */
export function calendarLayout(stays, ref, under) {
  var items = [];
  var mondays = [];
  (Array.isArray(stays) ? stays : []).forEach(function (stay) {
    var t = parseIsoDay(stay.check_in);
    if (t === null) return;
    var index = (new Date(t).getUTCDay() + 6) % 7;
    var monday = t - index * DAY_MS;
    items.push({ stay: stay, t: t, row: index, monday: monday });
    mondays.push(monday);
  });
  if (!items.length) return { cols: 0, cells: [], months: [], weekdays: [] };
  var first = Math.min.apply(null, mondays);
  var last = Math.max.apply(null, mondays);
  var cols = Math.round((last - first) / (7 * DAY_MS)) + 1;
  /* Only weekdays that hold a check-in get a row. lane is that row's position in the grid, Monday first. */
  var used = [false, false, false, false, false, false, false];
  items.forEach(function (item) { used[item.row] = true; });
  var weekdays = [];
  used.forEach(function (on, day) { if (on) weekdays.push(day); });
  var cells = items.map(function (item) {
    return {
      stay: item.stay,
      col: Math.round((item.monday - first) / (7 * DAY_MS)),
      row: item.row,
      lane: weekdays.indexOf(item.row),
      day: new Date(item.t).getUTCDate(),
      tier: heatTier(item.stay, ref, under)
    };
  });
  var months = [];
  var previous = -1;
  for (var c = 0; c < cols; c++) {
    /* A week belongs to the month of its Thursday, the majority day of a Monday-first week. */
    var month = new Date(first + c * 7 * DAY_MS + 3 * DAY_MS).getUTCMonth();
    if (month !== previous) {
      months.push({ col: c, label: MONTH_SHORT[month] });
      previous = month;
    }
  }
  return { cols: cols, cells: cells, months: months, weekdays: weekdays };
}

/* A week spanning two months stays together on the wide timeline. On a
   phone each check-in belongs to its own calendar month. */
export function calendarMonths(cells) {
  var groups = [];
  cells.slice().sort(function (a, b) { return a.col - b.col || a.row - b.row; }).forEach(function (cell) {
    var month = cell.stay.check_in.slice(0, 7);
    var group = groups[groups.length - 1];
    if (!group || group.month !== month) {
      group = { month: month, name: MONTH_SHORT[Number(month.slice(5)) - 1], first: cell.col, cells: [] };
      groups.push(group);
    }
    group.cols = cell.col - group.first + 1;
    group.cells.push(cell);
  });
  return groups;
}

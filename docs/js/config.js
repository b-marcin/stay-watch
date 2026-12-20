import {
  DAY_MS, MONTH_SHORT, isNumber, pad2, formatPln, parseIsoDay, isoOffsetMinutes, wallParts
} from "./domain.js";

export const DAY_TOKENS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const DAY_JS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
export const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const ALERT_AGAIN_DEFAULT = 50;
export const MAX_DROP_PCT = 100;
export const ADD_DAYS = 60;
export const MAX_PLN = 1000000;
export const MAX_TOP = 50;
export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function findById(list, id) {
  var found = (Array.isArray(list) ? list : []).filter(function (item) { return item && item.id === id; });
  return found.length ? found[0] : null;
}

export function isoFromTime(t) {
  return new Date(t).toISOString().slice(0, 10);
}

/* Calendar day in Warsaw (the scanner's zone) for an instant. Falls back to the local date. */
export function todayIso(nowMs) {
  try {
    var parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date(nowMs));
    var got = {};
    parts.forEach(function (p) { got[p.type] = p.value; });
    if (got.year && got.month && got.day) return got.year + "-" + got.month + "-" + got.day;
    throw new Error("no parts");
  } catch (e) {
    var d = new Date(nowMs);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }
}

export function addDays(iso, n) {
  var t = parseIsoDay(iso);
  return t === null ? null : isoFromTime(t + n * DAY_MS);
}

export function nightsBetween(a, b) {
  var x = parseIsoDay(a);
  var y = parseIsoDay(b);
  return x === null || y === null ? null : Math.round((y - x) / DAY_MS);
}

export function nightsText(n) {
  return n + (n === 1 ? " night" : " nights");
}

export function adultsText(n) {
  return n + (n === 1 ? " adult" : " adults");
}

export function countLabel(n) {
  if (n === 0) return "No stays to check";
  if (n === 1) return "1 stay to check";
  return n + " stays to check";
}

/* Scan date (YYYY-MM-DD) of a scan timestamp in its own offset. Falls back to today in Warsaw when the time is unknown. */
export function scanDayOf(scannedAt, nowMs) {
  var t = Date.parse(scannedAt);
  if (!isNumber(t)) return todayIso(nowMs);
  var p = wallParts(t, isoOffsetMinutes(scannedAt));
  return p.year + "-" + pad2(p.month + 1) + "-" + pad2(p.day);
}

export function monthDay(t, withYear) {
  var d = new Date(t);
  return d.getUTCDate() + " " + MONTH_SHORT[d.getUTCMonth()] + (withYear ? " " + d.getUTCFullYear() : "");
}

/* Derived search name: "1 Dec – 1 Mar". Years show on both sides only when the window ends more than 365 days after
   the scan date. Mirrors the rule the scanner writes into latest.json. */
export function derivedName(from, to, scanDay) {
  var f = parseIsoDay(from);
  var t = parseIsoDay(to);
  if (f === null || t === null) return "";
  var s = parseIsoDay(scanDay);
  var withYear = s !== null && t - s > 365 * DAY_MS;
  return monthDay(f, withYear) + " – " + monthDay(t, withYear);
}

/* Shown name and whether the user typed it. A typed name in the config wins. Otherwise the scanner's name shows, unless
   the config has since cleared the typed name; then the name comes from the dates. The date-range chip in the search
   header shows only when custom is true, because a derived name already is the date range. */
export function searchName(cfg, live, scanDay) {
  var typed = typeof cfg.name === "string" ? cfg.name.trim() : "";
  if (typed) return { name: typed, custom: true };
  if (live && live.window_start === cfg.from && live.window_end === cfg.to &&
      live.custom_name !== true && typeof live.name === "string" && live.name) return { name: live.name, custom: false };
  return { name: derivedName(cfg.from, cfg.to, scanDay) || "Search", custom: false };
}

/* Check-ins the scanner plans: every check-in from max(from, today) through to − nights, where the stay covers each
   required weekday night (a stay covers night D when check_in ≤ D < check_out). Empty mustInclude means any check-in. */
export function staysToCheck(from, to, nights, mustInclude, today) {
  var f = parseIsoDay(from);
  var t = parseIsoDay(to);
  var now = parseIsoDay(today);
  if (f === null || t === null || now === null || !Number.isInteger(nights) || nights < 1) return 0;
  var required = (Array.isArray(mustInclude) ? mustInclude : [])
    .map(function (tok) { return DAY_JS[tok]; })
    .filter(function (day) { return isNumber(day); });
  var last = t - nights * DAY_MS;
  var first = Math.max(f, now);
  if (last < first) return 0;
  if (nights >= 7 || !required.length) return (last - first) / DAY_MS + 1;
  var count = 0;
  for (var d = first; d <= last; d += DAY_MS) {
    var ok = true;
    for (var r = 0; r < required.length && ok; r++) {
      var found = false;
      for (var k = 0; k < nights && !found; k++) {
        if (new Date(d + k * DAY_MS).getUTCDay() === required[r]) found = true;
      }
      ok = found;
    }
    if (ok) count += 1;
  }
  return count;
}

/* Weekday tokens, unique, Monday first. */
export function orderDays(list) {
  var set = {};
  (Array.isArray(list) ? list : []).forEach(function (tok) {
    var key = String(tok).toLowerCase();
    if (DAY_TOKENS.indexOf(key) >= 0) set[key] = true;
  });
  return DAY_TOKENS.filter(function (tok) { return !!set[tok]; });
}

/* Whole number text from an input: "12" -> 12, anything else -> null. */
export function parseWhole(text, min, max) {
  var s = String(text === null || text === undefined ? "" : text).trim();
  if (!/^\d+$/.test(s)) return null;
  var n = parseInt(s, 10);
  return n >= min && n <= max ? n : null;
}

export function emptyConfig() {
  return { version: 2, searches: [], tracked: [] };
}

export function configObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function configInteger(value) {
  return Number.isInteger(value) && value > 0;
}

export function configTexts(value) {
  return Array.isArray(value) && value.every(function (item) { return typeof item === "string" && !!item.trim(); });
}

export function configDate(value) {
  return parseIsoDay(value) !== null;
}

export function configOptions(raw) {
  if (!["adults", "nights"].every(function (key) { return !hasOwn(raw, key) || configInteger(raw[key]); })) return false;
  if (hasOwn(raw, "top") && raw.top !== null && !configInteger(raw.top)) return false;
  if (!["codes", "offers", "rooms"].every(function (key) { return !hasOwn(raw, key) || configTexts(raw[key]); })) return false;
  return !hasOwn(raw, "must_include") || (configTexts(raw.must_include) && raw.must_include.every(function (day) {
    return DAY_TOKENS.indexOf(day.trim().toLowerCase()) >= 0;
  }));
}

/* Strict v2 alert: under is required; again_cheaper_by and the require keys are optional but typed when present.
   Unknown keys pass through, so the dashboard can write back what it does not understand. */
export function configAlert(raw) {
  if (!configObject(raw) || !configInteger(raw.under)) return false;
  if (hasOwn(raw, "again_cheaper_by") && !(Number.isInteger(raw.again_cheaper_by) && raw.again_cheaper_by >= 0)) return false;
  if (!hasOwn(raw, "require")) return true;
  var req = raw.require;
  if (!configObject(req)) return false;
  if (hasOwn(req, "recent_low") && typeof req.recent_low !== "boolean") return false;
  if (hasOwn(req, "discounted") && typeof req.discounted !== "boolean") return false;
  return !hasOwn(req, "drop_pct") || req.drop_pct === null ||
    (Number.isInteger(req.drop_pct) && req.drop_pct >= 1 && req.drop_pct <= MAX_DROP_PCT);
}

/* Validated raw JSON owns writes. Defaults and derived ids belong only to effectiveConfig. */
export function readConfig(raw) {
  if (!configObject(raw) || raw.version !== 2) return null;
  if (hasOwn(raw, "defaults") && (!configObject(raw.defaults) || !configOptions(raw.defaults))) return null;
  if (hasOwn(raw, "searches") && !Array.isArray(raw.searches)) return null;
  if (hasOwn(raw, "tracked") && !Array.isArray(raw.tracked)) return null;
  var searchIds = {};
  var searchesValid = (raw.searches || []).every(function (s) {
    if (!configObject(s) || typeof s.id !== "string" || !/^[a-z0-9-]{1,40}$/.test(s.id) || hasOwn(searchIds, s.id)) return false;
    searchIds[s.id] = true;
    if (!configDate(s.from) || !configDate(s.to) || s.from >= s.to || !configOptions(s)) return false;
    if (hasOwn(s, "name") && s.name !== null && (typeof s.name !== "string" || !s.name.trim())) return false;
    if (hasOwn(s, "alerts")) return false;
    return !hasOwn(s, "alert") || s.alert === null || configAlert(s.alert);
  });
  var tripIds = {};
  var trackedValid = (raw.tracked || []).every(function (t) {
    if (!configObject(t) || !configDate(t.check_in) || !configDate(t.check_out) || t.check_in >= t.check_out ||
      !configInteger(t.adults) || !configDate(t.added)) return false;
    if (hasOwn(t, "codes") && !configTexts(t.codes)) return false;
    var id = effectiveTracked(t).id;
    if ((hasOwn(t, "id") && t.id !== id && t.id !== legacyTrackedId(t)) || hasOwn(tripIds, id)) return false;
    tripIds[id] = true;
    return true;
  });
  return searchesValid && trackedValid ? clone(raw) : null;
}

export function effectiveDefaults(defaults) {
  var out = { adults: 2, nights: 2, must_include: ["sat"], top: 3, codes: [], offers: [], rooms: [] };
  Object.keys(out).forEach(function (key) { if (defaults && hasOwn(defaults, key)) out[key] = defaults[key]; });
  out.must_include = orderDays(out.must_include.map(function (day) { return day.trim().toLowerCase(); }));
  ["codes", "offers", "rooms"].forEach(function (key) { out[key] = out[key].map(function (item) { return item.trim(); }); });
  return out;
}

/* A raw alert with its defaults filled in: again_cheaper_by 0, every require flag off. Null means no email. */
export function effectiveAlert(alert) {
  if (!configObject(alert)) return null;
  var req = configObject(alert.require) ? alert.require : {};
  var out = Object.assign({}, alert);
  out.again_cheaper_by = hasOwn(alert, "again_cheaper_by") ? alert.again_cheaper_by : 0;
  out.require = Object.assign({}, req, {
    recent_low: req.recent_low === true,
    discounted: req.discounted === true,
    drop_pct: isNumber(req.drop_pct) ? req.drop_pct : null
  });
  return out;
}

/* One line for a search card: "Emails stays under 1 200 zł, again if 50 zł cheaper, only if 30-day low". */
export function alertSummary(alert) {
  var a = effectiveAlert(alert);
  if (!a) return "No email alerts";
  var again = a.again_cheaper_by > 0
    ? "again if " + formatPln(a.again_cheaper_by * 100) + " cheaper"
    : "again at any lower price";
  var only = [];
  if (a.require.recent_low) only.push("30-day low");
  if (a.require.discounted) only.push("discounted");
  if (a.require.drop_pct !== null) only.push("dropped at least " + a.require.drop_pct + "%");
  var text = "Emails stays under " + formatPln(a.under * 100) + ", " + again;
  if (only.length === 1) text += ", only if " + only[0];
  else if (only.length > 1) text += ", only if " + only.slice(0, -1).join(", ") + " and " + only[only.length - 1];
  return text;
}

export function effectiveSearch(search, defaults) {
  var out = Object.assign({}, effectiveDefaults(defaults), search);
  out.name = typeof search.name === "string" ? search.name.trim() : null;
  out.must_include = orderDays(out.must_include.map(function (day) { return day.trim().toLowerCase(); }));
  ["codes", "offers", "rooms"].forEach(function (key) { out[key] = out[key].map(function (item) { return item.trim(); }); });
  out.alert = effectiveAlert(search.alert);
  return out;
}

export function effectiveTracked(trip) {
  var out = Object.assign({}, trip);
  out.codes = (trip.codes || []).map(function (code) { return code.trim(); });
  out.id = trackedId(trip.check_in, trip.check_out, trip.adults, out.codes);
  return out;
}

export function effectiveConfig(config) {
  var out = Object.assign({}, config);
  out.defaults = effectiveDefaults(config.defaults);
  out.searches = (config.searches || []).map(function (search) { return effectiveSearch(search, out.defaults); });
  out.tracked = (config.tracked || []).map(effectiveTracked);
  return out;
}

// Delimiters in older IDs were ambiguous. Keep the unambiguous single-code form.
export function legacyTrackedId(trip) {
  const {check_in, check_out, adults, codes} = effectiveTracked(trip);
  return check_in + "_" + check_out + "_a" + adults + (codes.length ? "_c" + codes.join("-") : "");
}

export function trackedId(checkIn, checkOut, adults, codes = []) {
  const base = checkIn + "_" + checkOut + "_a" + adults;
  if (!codes.length) return base;
  if (codes.length === 1 && !codes[0].includes("-")) return base + "_c" + codes[0];
  return base + "_v2_" + codes.map(encodeURIComponent).join("|");
}

export function isTrackedStay(config, search, stay) {
  var current = effectiveSearch(search, config.defaults);
  var id = trackedId(stay.check_in, stay.check_out, current.adults, current.codes);
  return (config.tracked || []).some(function (trip) { return effectiveTracked(trip).id === id; });
}

export function trackedEntry(search, stay, today, defaults) {
  var current = effectiveSearch(search, defaults);
  var codes = current.codes.slice();
  return {
    id: trackedId(stay.check_in, stay.check_out, current.adults, codes),
    check_in: stay.check_in,
    check_out: stay.check_out,
    adults: current.adults,
    codes: codes,
    added: today
  };
}

export function newSearchId() {
  return "s-" + crypto.getRandomValues(new Uint32Array(2)).join("-");
}

/* A new search inherits config.defaults by omission, dated from today for ADD_DAYS. */
export function defaultSearch(config, id, today) {
  return { id: id, name: null, from: today, to: addDays(today, ADD_DAYS) };
}

export function insertSearch(config, search) {
  var next = clone(config);
  if (!next.searches) next.searches = [];
  if (!findById(next.searches, search.id)) next.searches.push(search);
  return next;
}

export function replaceSearch(config, search) {
  var next = clone(config);
  if (next.searches) next.searches = next.searches.map(function (s) { return s.id === search.id ? search : s; });
  return next;
}

export function removeSearch(config, id) {
  var next = clone(config);
  if (next.searches) next.searches = next.searches.filter(function (s) { return s.id !== id; });
  return next;
}

export function insertTracked(config, entry) {
  var next = clone(config);
  if (!next.tracked) next.tracked = [];
  if (!next.tracked.some(function (trip) { return effectiveTracked(trip).id === entry.id; })) next.tracked.push(entry);
  return next;
}

export function removeTracked(config, id, shown) {
  if (shown) {
    const before = findById(effectiveConfig(shown).tracked, id);
    const fresh = findById(effectiveConfig(config).tracked, id);
    if (fresh && !sameJson(before, fresh)) throw new Error("Trip changed. Reload before untracking it.");
  }
  var next = clone(config);
  if (next.tracked) next.tracked = next.tracked.filter(function (t) { return effectiveTracked(t).id !== id; });
  return next;
}

/* Editor draft of an alert block. Text holds what the user sees; flags are booleans. An empty under means no email.
   A new alert opens with the default again-limit. */
export function draftFromAlert(alert) {
  var a = effectiveAlert(alert);
  if (!a) {
    return { under: "", again: String(ALERT_AGAIN_DEFAULT), recentLow: false, discounted: false, dropOn: false, dropPct: "" };
  }
  return {
    under: String(a.under),
    again: String(a.again_cheaper_by),
    recentLow: a.require.recent_low,
    discounted: a.require.discounted,
    dropOn: a.require.drop_pct !== null,
    dropPct: a.require.drop_pct === null ? "" : String(a.require.drop_pct)
  };
}

/* Raw alert for a draft whose alert block changed; raw is the fresh alert. Only fields the user changed are written,
   so untouched values and unknown keys keep their raw form. A new alert writes every field. An empty price writes
   no alert (null). Callers only pass a draft that passed checkDraft. */
export function alertFromDraft(d, raw) {
  var a = d.alert;
  if (a.under.trim() === "") return null;
  var was = d.original ? d.original.alert : null;
  var fresh = !configObject(raw);
  var out = fresh ? {} : Object.assign({}, raw);
  function moved(key) { return fresh || !was || !sameJson(a[key], was[key]); }
  if (moved("under")) out.under = parseWhole(a.under, 1, MAX_PLN);
  if (moved("again")) out.again_cheaper_by = parseWhole(a.again, 0, MAX_PLN);
  if (moved("recentLow") || moved("discounted") || moved("dropOn") || moved("dropPct")) {
    var req = fresh || !configObject(raw.require) ? {} : Object.assign({}, raw.require);
    if (moved("recentLow")) req.recent_low = a.recentLow;
    if (moved("discounted")) req.discounted = a.discounted;
    if (moved("dropOn") || moved("dropPct")) req.drop_pct = a.dropOn ? parseWhole(a.dropPct, 1, MAX_DROP_PCT) : null;
    out.require = req;
  }
  return out;
}

/* The draft owns effective input values and an opening baseline. Unchanged fields keep the fresh raw value. */
export function draftFromSearch(search, defaults) {
  var s = effectiveSearch(search || {}, defaults);
  var draft = {
    name: s.name || "",
    from: s.from || "",
    to: s.to || "",
    nights: s.nights,
    adults: s.adults,
    mustInclude: s.must_include,
    topAll: s.top === null,
    top: String(s.top === null ? 3 : s.top),
    alert: draftFromAlert(s.alert)
  };
  draft.original = clone(draft);
  return draft;
}

export function draftChanged(draft, key) {
  return !draft.original || !sameJson(draft[key], draft.original[key]);
}

/* Inline checks for a draft. Messages per field, empty when fine. A field the user has not changed is never
   rejected, so a stored value above the editor's limit still saves with the rest of the search. */
export function checkDraft(d, today) {
  var errors = {};
  var f = parseIsoDay(d.from);
  var t = parseIsoDay(d.to);
  var now = parseIsoDay(today);
  if (!configDate(d.from)) errors.from = "Pick a date.";
  else if (now !== null && f < now && draftChanged(d, "from")) errors.from = "From can't be in the past.";
  if (!configDate(d.to)) errors.to = "Pick a date.";
  else if (f !== null && t <= f) errors.to = "To must be after from.";
  else if (now !== null && t < now && draftChanged(d, "to")) errors.to = "To can't be in the past.";
  if (!d.topAll && (draftChanged(d, "top") || draftChanged(d, "topAll")) && parseWhole(d.top, 1, MAX_TOP) === null) {
    errors.top = "Enter 1 to " + MAX_TOP + ".";
  }
  var a = d.alert;
  var was = d.original ? d.original.alert : null;
  function moved(key) { return !was || !sameJson(a[key], was[key]); }
  if (d.invalidUnder) errors.alertUnder = "Whole złoty above 0.";
  else if (a.under.trim() !== "") {
    if (moved("under") && parseWhole(a.under, 1, MAX_PLN) === null) errors.alertUnder = "Whole złoty above 0.";
    if (moved("again") && parseWhole(a.again, 0, MAX_PLN) === null) errors.alertAgain = "Whole złoty, 0 or more.";
    if (a.dropOn && (moved("dropOn") || moved("dropPct")) && parseWhole(a.dropPct, 1, MAX_DROP_PCT) === null) {
      errors.alertDrop = "Whole percent, 1 to " + MAX_DROP_PCT + ".";
    }
  }
  return { errors: errors, valid: Object.keys(errors).length === 0 };
}

/* The config search that a valid draft becomes. base is the fresh search, so keys the page does not edit survive. */
export function searchFromDraft(d, id, base) {
  var out = Object.assign({}, base || {});
  var name = String(d.name || "").trim();
  out.id = id;
  if (draftChanged(d, "name")) out.name = name ? name : null;
  ["from", "to", "nights", "adults"].forEach(function (key) { if (draftChanged(d, key)) out[key] = d[key]; });
  if (draftChanged(d, "mustInclude")) out.must_include = orderDays(d.mustInclude);
  if (draftChanged(d, "topAll") || draftChanged(d, "top")) out.top = d.topAll ? null : parseWhole(d.top, 1, MAX_TOP);
  if (draftChanged(d, "alert")) {
    var alert = alertFromDraft(d, out.alert);
    if (alert) out.alert = alert;
    else delete out.alert;
  }
  return out;
}

/* Change since tracked: price now minus first_price. Null when either side is missing. */
export function trackedChange(trip) {
  if (!trip || !isNumber(trip.price) || !isNumber(trip.first_price) || trip.first_price < 0) return null;
  var change = trip.price - trip.first_price;
  var pct = trip.first_price === 0 ? null : change * 100 / trip.first_price;
  return { change: change, pct: pct, tone: changeTone(change, pct) };
}

/* Lower is good: a fall is green; a rise is red only when it is at least 1%, so a tiny move reads neutral. */
export function changeTone(change, pct) {
  if (change < 0) return "good";
  if (change > 0 && Math.abs(pct) >= 1) return "bad";
  return "none";
}

/* config.json as the contract writes it: 2-space indent, trailing newline. */
export function encodeConfig(config) {
  if (!readConfig(config)) throw new Error("config.json has an unsupported structure.");
  return JSON.stringify(config, null, 2) + "\n";
}

// Compare effective opening values, then patch the fresh raw document. A parent
// disappearing is a conflict even when the edited child has a default value.
function conflict(field) {
  const message = field === "Stay" ? "Reload before tracking." : "Your draft is still open. Reload to review the saved version.";
  throw new Error(field + " changed elsewhere. " + message);
}

function mergeFields(before, draft, current, fields) {
  for (const field of fields) {
    const keys = field.split("+");
    const values = obj => keys.map(k => obj[k]);
    if (!sameJson(values(before), values(draft)) && !sameJson(values(before), values(current))
        && !sameJson(values(draft), values(current))) conflict(keys[0]);
  }
}

export function applyDraft(config, id, draft, creating) {
  const saved = findById(config.searches, id);
  if (creating ? saved : !saved) conflict("Search");
  const base = creating || saved;
  const before = draft.original;
  const current = draftFromSearch(base, config.defaults);
  // Disabled inputs retain text. Ignore it both for unchanged options and
  // when another editor independently turned the same option off.
  if (draft.topAll && (before.topAll || current.topAll)) {
    draft = {...draft, top: before.topAll ? before.top : current.top};
  }
  if (!before.alert.under && !draft.alert.under) {
    draft = {...draft, alert: before.alert};
  } else if (!draft.alert.dropOn && (!before.alert.dropOn || !current.alert.dropOn)) {
    const dropPct = before.alert.dropOn ? current.alert.dropPct : before.alert.dropPct;
    draft = {...draft, alert: {...draft.alert, dropPct}};
  }
  mergeFields(before, draft, current, ["name", "from", "to", "adults", "nights", "mustInclude", "top+topAll"]);
  if (draftChanged(draft, "alert")) {
    const enabled = a => !!a.under.trim();
    if (enabled(before.alert) !== enabled(current.alert)) conflict("Alert");
    if (!enabled(draft.alert) && !sameJson(before.alert, current.alert)) conflict("Alert");
    mergeFields(before.alert, draft.alert, current.alert,
      ["under", "again", "recentLow", "discounted", "dropOn+dropPct"]);
  }
  const next = searchFromDraft(draft, id, base);
  return creating ? insertSearch(config, next) : replaceSearch(config, next);
}

export function assertSameStayContext(shown, fresh) {
  const fields = ["from", "to", "nights", "adults", "must_include", "codes", "rooms", "offers"];
  if (!shown || !fresh || fields.some(k => !sameJson(shown[k], fresh[k]))) conflict("Stay");
}

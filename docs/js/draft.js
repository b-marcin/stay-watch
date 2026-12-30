import {
  parseIsoDay
} from "./domain.js";
import {
  MAX_DROP_PCT, clone, sameJson, findById, orderDays, configObject, configDate, effectiveAlert,
  effectiveSearch, insertSearch, replaceSearch, conflict, staysToCheck, nightsBetween, nightsText
} from "./config.js";

const ALERT_AGAIN_DEFAULT = 50;
export const MAX_PLN = 1000000;
export const MAX_TOP = 50;

/* Whole number text from an input: "12" -> 12, anything else -> null. */
function parseWhole(text, min, max) {
  var s = String(text === null || text === undefined ? "" : text).trim();
  if (!/^\d+$/.test(s)) return null;
  var n = parseInt(s, 10);
  return n >= min && n <= max ? n : null;
}

/* Editor draft of an alert block. Text holds what the user sees; flags are booleans. An empty under means no email.
   A new alert opens with the default again-limit. */
function draftFromAlert(alert) {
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
function alertFromDraft(d, raw) {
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

function draftChanged(draft, key) {
  return !draft.original || !sameJson(draft[key], draft.original[key]);
}

function scheduleChanged(d) {
  return ["from", "to", "nights", "mustInclude"].some(key => draftChanged(d, key));
}

/* Existing searches may have expired. Keep unrelated edits possible without silently
   creating a new schedule that can never check a single stay. */
export function checkDraft(d, today, creating = false) {
  var errors = {};
  var f = parseIsoDay(d.from);
  var t = parseIsoDay(d.to);
  var now = parseIsoDay(today);
  if (!configDate(d.from)) errors.from = "Pick a date.";
  else if (now !== null && f < now && draftChanged(d, "from")) errors.from = "From can't be in the past.";
  if (!configDate(d.to)) errors.to = "Pick a date.";
  else if (f !== null && t <= f) errors.to = "Choose a check-out after check-in.";
  else if (now !== null && t < now && draftChanged(d, "to")) errors.to = "To can't be in the past.";
  const count = errors.from || errors.to ? null : staysToCheck(d.from, d.to, d.nights, d.mustInclude, today);
  if (count === 0 && (creating || scheduleChanged(d))) {
    if (nightsBetween(d.from > today ? d.from : today, d.to) < d.nights) {
      errors.to = "Allow " + nightsText(d.nights) + ". Extend the date range or shorten the stay.";
    } else {
      errors.days = "No stay covers all these nights. Remove a required night or change the dates or length.";
    }
  }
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
  return { errors: errors, count, valid: Object.keys(errors).length === 0 };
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

// Compare effective opening values, then patch the fresh raw document. A parent
// disappearing is a conflict even when the edited child has a default value.
function mergeFields(before, draft, current, fields) {
  for (const field of fields) {
    const keys = field.split("+");
    const values = obj => keys.map(k => obj[k]);
    if (!sameJson(values(before), values(draft)) && !sameJson(values(before), values(current))
        && !sameJson(values(draft), values(current))) conflict(keys[0]);
  }
}

export function applyDraft(config, id, draft, creating, today) {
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
  if (!draft.alert.under && (!before.alert.under || !current.alert.under)) {
    draft = {...draft, alert: before.alert};
  } else if (!draft.alert.dropOn && (!before.alert.dropOn || !current.alert.dropOn)) {
    const dropPct = before.alert.dropOn ? current.alert.dropPct : before.alert.dropPct;
    draft = {...draft, alert: {...draft.alert, dropPct}};
  }
  mergeFields(before, draft, current, ["name", "from", "to", "adults", "nights", "mustInclude", "top+topAll"]);
  if (draftChanged(draft, "alert")) {
    const enabled = a => !!a.under.trim();
    if (enabled(before.alert) !== enabled(current.alert) && !sameJson(draft.alert, current.alert)) conflict("Alert");
    if (!enabled(draft.alert) && !sameJson(before.alert, current.alert)) conflict("Alert");
    mergeFields(before.alert, draft.alert, current.alert,
      ["under", "again", "recentLow", "discounted", "dropOn+dropPct"]);
  }
  const next = searchFromDraft(draft, id, base);
  // Two individually valid changes (for example, dates and length) may not fit together.
  if (today && (creating || scheduleChanged(draft))) {
    const merged = effectiveSearch(next, config.defaults);
    if (!staysToCheck(merged.from, merged.to, merged.nights, merged.must_include, today)) {
      throw new Error("No stays fit the latest settings. Check the dates, length and required nights.");
    }
  }
  return creating ? insertSearch(config, next) : replaceSearch(config, next);
}

import {
  hasOwn, sameJson, findById, nightsBetween, configObject, configInteger, configTexts,
  configDate, configAlert, readConfig, effectiveAlert, effectiveConfig, staysToCheck
} from "./config.js";

// Hash the received bytes, including any BOM and the final newline.
async function digest(algorithm, bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function configHash(bytes) {
  const prefix = new TextEncoder().encode("blob " + bytes.byteLength + "\0");
  const blob = new Uint8Array(prefix.length + bytes.byteLength);
  blob.set(prefix);
  blob.set(bytes, prefix.length);
  return digest("SHA-1", blob);
}

function price(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function instant(value) {
  return typeof value === "string" && configDate(value.slice(0, 10)) &&
    /^T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value.slice(10)) &&
    Number.isFinite(Date.parse(value));
}

function validStay(stay) {
  return configObject(stay) && configDate(stay.check_in) && configDate(stay.check_out) &&
    stay.key === stay.check_in + "_" + stay.check_out &&
    configInteger(stay.nights) && nightsBetween(stay.check_in, stay.check_out) === stay.nights &&
    typeof stay.sold_out === "boolean" &&
    ["previous_price", "recent_lowest", "original", "first_price", "lowest_seen"].every(
      key => stay[key] == null || price(stay[key])) &&
    (stay.sold_out || stay.rooms_left == null || configInteger(stay.rooms_left)) &&
    (stay.sold_out ? stay.price === null : price(stay.price) && stay.per_night === Math.floor(stay.price / stay.nights));
}

function validParty(row) {
  return configObject(row) && typeof row.id === "string" && configInteger(row.adults) &&
    configTexts(row.codes) && typeof row.history_key === "string";
}

function validSearch(search) {
  return validParty(search) && configDate(search.window_start) && configDate(search.window_end) &&
    configInteger(search.nights) && (search.alert === null || configAlert(search.alert)) &&
    Array.isArray(search.stays) && search.stays.every(stay => validStay(stay) &&
      typeof stay.alert_match === "boolean" && !(stay.sold_out && stay.alert_match) && stay.nights === search.nights && search.window_start <= stay.check_in && stay.check_out <= search.window_end);
}

export function validSnapshot(data) {
  if (!configObject(data) || !Array.isArray(data.searches) || !Array.isArray(data.tracked)) return false;
  if (data.last_attempt && (data.last_attempt.status !== "unavailable" || !instant(data.last_attempt.at))) return false;
  if (data.scanned_at === null) return !data.searches.length && !data.tracked.length && !data.history_revision;
  return instant(data.scanned_at) && data.searches.every(validSearch) &&
    data.tracked.every(row => validParty(row) && validStay(row) && configDate(row.added));
}

function alertFields(alert) {
  const a = effectiveAlert(alert);
  return a ? [a.under, a.again_cheaper_by, a.require.discounted, a.require.drop_pct, a.require.recent_low] : null;
}

function matchesPlan(search, stays, day) {
  const count = (from, to) => staysToCheck(from, to, search.nights, search.must_include, day);
  return stays.length === count(search.from, search.to) &&
    new Set(stays.map(stay => stay.key)).size === stays.length &&
    stays.every(stay => count(stay.check_in, stay.check_out) === 1);
}

function sameTrip(t, row) {
  return t && row && t.adults === row.adults && sameJson(t.codes, row.codes) &&
    t.check_in === row.check_in && t.check_out === row.check_out && t.added === row.added;
}

// Check completeness against the trips at scan time, before filtering for later edits.
function completeTrips(scannedConfig, scan) {
  const day = scan.scanned_at.slice(0, 10);
  const active = effectiveConfig(scannedConfig).tracked.filter(t => t.check_in >= day);
  return active.length === scan.tracked.length && active.every(t => sameTrip(t, findById(scan.tracked, t.id)));
}

function sameSearches(before, after) {
  const searchesOnly = c => ({...c, tracked: undefined});
  return sameJson(searchesOnly(before), searchesOnly(after));
}

// The part of a scan that the current config can show, or null. Tracked trips never affect
// search results, so a scan stays usable when only they changed since its own config.
export function displayableScan(scannedConfig, config, scan, sample = false) {
  if (!scan?.scanned_at || !scannedConfig || !sameSearches(scannedConfig, config)) return null;
  const effective = effectiveConfig(config);
  const day = scan.scanned_at.slice(0, 10);
  // Sample files intentionally show only part of the plan, even before a tracking edit.
  const consistent = sample || (effective.searches.length === scan.searches.length && effective.searches.every(s => {
    const row = findById(scan.searches, s.id);
    return row && s.adults === row.adults && sameJson(s.codes, row.codes) &&
      s.from === row.window_start && s.to === row.window_end && s.nights === row.nights &&
      (!hasOwn(row, "top") || row.top === s.top) &&
      (!hasOwn(row, "must_include") || sameJson(row.must_include, s.must_include)) &&
      sameJson(alertFields(s.alert), alertFields(row.alert)) && matchesPlan(s, row.stays, day);
  }));
  return consistent ? {...scan, tracked: scan.tracked.filter(row => sameTrip(findById(effective.tracked, row.id), row))} : null;
}

function validPoint(point) {
  return Array.isArray(point) && point.length === 4 && instant(point[0]) &&
    (point[1] === null || price(point[1])) &&
    point.slice(2).every(value => value === null || typeof value === "string");
}

async function verifiedHistory(file, latest) {
  if (!file || !configObject(file.value)) return null;
  const history = file.value;
  for (const bucket of Object.values(history)) {
    if (!configObject(bucket)) return null;
    for (const series of Object.values(bucket)) {
      if (!Array.isArray(series) || !series.every((point, i) =>
        validPoint(point) && (!i || Date.parse(series[i - 1][0]) <= Date.parse(point[0])))) return null;
    }
  }
  const hasRevision = hasOwn(latest, "history_revision");
  if (hasRevision && await digest("SHA-256", file.bytes) !== latest.history_revision) return null;
  // Older scans have no digest. Never extend a contradictory or future price to the scan time.
  const matches = (group, stay) => {
    const tail = history[group]?.[stay.key]?.at(-1);
    if (!tail) return !hasRevision;
    return tail[1] === stay.price && Date.parse(tail[0]) <= Date.parse(latest.scanned_at);
  };
  if (!latest.searches.every(s => s.stays.every(row => matches(s.history_key, row))) ||
      !latest.tracked.every(row => matches(row.history_key, row))) return null;
  return history;
}

export async function assembleSnapshot(files, sample, pending, previousConfig) {
  const config = readConfig(files.config.value);
  if (!config) throw new Error("Unusable config.json");
  const revision = sample ? null : await configHash(files.config.bytes);
  const scanFailed = !!files.latest && !validSnapshot(files.latest.value);
  const scan = scanFailed ? null : files.latest?.value;
  const scanned = Date.parse(scan?.scanned_at);
  const unavailable = scan?.last_attempt || null;
  const sameEdit = pending && revision === pending.revision;
  const after = Math.max(files.committed || 0, sameEdit ? pending.committed || 0 : 0);
  const sameConfig = !sample && revision === scan?.config_revision;
  const scannedConfig = sameConfig ? config : readConfig(files.scannedConfig?.value);
  const fresh = scanned >= after && (!sameEdit || scanned > pending.previous);
  // A tracking-only edit cannot lift a search change's wait. On a cold load the
  // scanned config may be the only evidence that the search changed.
  const searchChanged = pending?.waitForSearch ||
    [previousConfig, scannedConfig].some(prior => prior && !sameSearches(prior, config));
  const latest = sample ? (scan?.scanned_at ? scan : null) :
    (!searchChanged || fresh) && scan?.scanned_at && scannedConfig && completeTrips(scannedConfig, scan)
      ? displayableScan(scannedConfig, config, scan) : null;
  const settled = !!latest && (!!sample || (sameConfig && fresh));
  const history = latest ? await verifiedHistory(files.history, latest) : null;
  return {
    revision, config, latest, settled, searchChanged, unavailable, history: history || {}, historyFailed: !!latest && !history,
    source: files.source, committed: files.committed, head: files.head, scanned, scannedConfig, scanFailed
  };
}

import {
  hasOwn, sameJson, findById, nightsBetween, configObject, configInteger, configTexts,
  configDate, configAlert, readConfig, effectiveAlert, effectiveConfig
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
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validStay(stay) {
  return configObject(stay) && configDate(stay.check_in) && configDate(stay.check_out) &&
    stay.key === stay.check_in + "_" + stay.check_out &&
    configInteger(stay.nights) && nightsBetween(stay.check_in, stay.check_out) === stay.nights &&
    typeof stay.sold_out === "boolean" &&
    (stay.sold_out ? stay.price === null && !stay.alert_match : price(stay.price) && stay.per_night === Math.floor(stay.price / stay.nights)) &&
    (!hasOwn(stay, "alert_match") || typeof stay.alert_match === "boolean");
}

function validParty(row) {
  return configObject(row) && typeof row.id === "string" && configInteger(row.adults) &&
    configTexts(row.codes) && typeof row.history_key === "string";
}

function validSearch(search) {
  return validParty(search) && configDate(search.window_start) && configDate(search.window_end) &&
    configInteger(search.nights) && (search.alert === null || configAlert(search.alert)) &&
    Array.isArray(search.stays) && search.stays.every(stay => validStay(stay) &&
      stay.nights === search.nights && search.window_start <= stay.check_in && stay.check_out <= search.window_end);
}

export function validSnapshot(data) {
  if (!configObject(data) || !Array.isArray(data.searches) || !Array.isArray(data.tracked)) return false;
  if (data.last_attempt && (data.last_attempt.status !== "unavailable" || !instant(data.last_attempt.at))) return false;
  if (data.scanned_at === null && data.last_attempt) return !data.searches.length && !data.tracked.length;
  return instant(data.scanned_at) && data.searches.every(validSearch) &&
    data.tracked.every(row => validParty(row) && validStay(row) && configDate(row.added));
}

function alertFields(alert) {
  const a = effectiveAlert(alert);
  return a ? [a.under, a.again_cheaper_by, a.require.discounted, a.require.drop_pct, a.require.recent_low] : null;
}

// The part of a scan that the current config can show, or null. Tracked trips never affect
// search results, so a scan stays usable when only they changed since its own config.
export function displayableScan(scannedConfig, config, scan) {
  const searchesOnly = c => ({...c, tracked: undefined});
  if (!scan?.scanned_at || !scannedConfig || !sameJson(searchesOnly(scannedConfig), searchesOnly(config))) return null;
  const effective = effectiveConfig(config);
  const agrees = (s, row) => s && s.adults === row.adults && sameJson(s.codes, row.codes);
  const consistent = effective.searches.length === scan.searches.length && scan.searches.every(row => {
    const s = findById(effective.searches, row.id);
    return agrees(s, row) && s.from === row.window_start && s.to === row.window_end && s.nights === row.nights &&
      sameJson(alertFields(s.alert), alertFields(row.alert));
  });
  return consistent ? {...scan, tracked: scan.tracked.filter(row => {
    const t = findById(effective.tracked, row.id);
    return agrees(t, row) && t.check_in === row.check_in && t.check_out === row.check_out && t.added === row.added;
  })} : null;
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
      if (!Array.isArray(series) || !series.every(validPoint)) return null;
    }
  }
  if (latest.history_revision && await digest("SHA-256", file.bytes) !== latest.history_revision) return null;
  // Older scans have no digest. Never extend a contradictory or future price to the scan time.
  const matches = (group, stay) => {
    const tail = history[group]?.[stay.key]?.at(-1);
    return !tail || (tail[1] === stay.price && Date.parse(tail[0]) <= Date.parse(latest.scanned_at));
  };
  if (!latest.searches.every(s => s.stays.every(row => matches(s.history_key, row))) ||
      !latest.tracked.every(row => matches(row.history_key, row))) return null;
  return history;
}

export async function assembleSnapshot(files, sample, pending) {
  const config = readConfig(files.config.value);
  if (!config) throw new Error("Unusable config.json");
  const revision = sample ? null : await configHash(files.config.bytes);
  const scan = files.latest?.value;
  if (files.latest && !validSnapshot(scan)) throw new Error("Unusable latest.json");
  const scanned = Date.parse(scan?.scanned_at);
  const unavailable = scan?.last_attempt || null;
  const sameEdit = pending && revision === pending.revision;
  const after = Math.max(files.committed || 0, sameEdit ? pending.committed || 0 : 0);
  const sameConfig = !sample && revision === scan?.config_revision;
  const latest = sample ? (scan?.scanned_at ? scan : null) :
    displayableScan(sameConfig ? config : files.scannedConfig?.value, config, scan);
  const settled = !!latest && (!!sample || (
    sameConfig && scanned >= after && (!sameEdit || (scanned > pending.previous && !unavailable)) &&
    latest.tracked.length === scan.tracked.length
  ));
  const history = latest ? await verifiedHistory(files.history, latest) : null;
  return {
    revision, config, latest, settled, unavailable, history: history || {}, historyFailed: !!latest && !history,
    source: files.source, committed: files.committed, scanned
  };
}

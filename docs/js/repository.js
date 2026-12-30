import {
  clone, sameJson, readConfig, encodeConfig
} from "./config.js";
import {
  configHash
} from "./snapshot.js";

const TOKEN_PATTERN = /^github_pat_[A-Za-z0-9_]{20,255}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/* The three published files, relative to docs/. Pages reads them at the same paths under the site root. */
const API_COPY_PATHS = { latest: "data/latest.json", history: "data/history.json", config: "config.json" };
/* owner/repo from a GitHub Pages address: https://owner.github.io/repo/ gives owner/repo. */
export function repoFromLocation(hostname, pathname) {
  var m = /^([A-Za-z0-9-]+)\.github\.io$/i.exec(hostname || "");
  if (!m) return "";
  var path = String(pathname || "/");
  var first = path === "/index.html" ? null : path.split("/").filter(Boolean)[0];
  var candidate = m[1] + "/" + (first ? first : m[1] + ".github.io");
  return isValidRepo(candidate) ? candidate : "";
}

export function isValidRepo(value) {
  return typeof value === "string" && value.length <= 201 && REPO_PATTERN.test(value);
}

export function isFineGrainedToken(value) {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/* Shown as connected: github_pat_…abcd */
export function maskToken(value) {
  return isFineGrainedToken(value) ? "github_pat_…" + value.slice(-4) : "";
}

export function ghErrorText(status) {
  if (status === 401) return "GitHub rejected the token (401).";
  if (status === 403) return "This token can't write to the repository (403). It needs Contents: Read and write.";
  if (status === 404) return "GitHub couldn't find config.json or the repository (404). Check the repository name.";
  if (status === 409 || status === 422) return "GitHub refused the change (" + status + "). Try again.";
  if (status === 429) return "GitHub is rate-limiting requests (429). Try again later.";
  return "GitHub returned " + status + ".";
}

function ghContentsUrl(repo, path) {
  return github + repo + "/contents/docs/" + path;
}

/* Headers for reading a file's raw content through the API. Only the token and the raw media type. */
function ghRawHeaders(token) {
  return { Authorization: "Bearer " + token, Accept: "application/vnd.github.raw+json" };
}

function utf8ToBase64(text) {
  var bytes = new TextEncoder().encode(text);
  var bin = "";
  for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUtf8(b64) {
  var bin = atob(String(b64).replace(/\s+/g, ""));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}
export function ghFileUrl(repo) {
  return ghContentsUrl(repo, "config.json");
}

export function ghHeaders(token, json) {
  var headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: "Bearer " + token
  };
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

export function createWriter({state, sampleName, fetch, onRejected}) {
  async function ghReadConfig(repo, token) {
    var res;
    try {
      res = await fetch(ghFileUrl(repo), { headers: ghHeaders(token, false), cache: "no-store" });
    } catch (e) {
      throw new Error("Couldn't reach GitHub.");
    }
    if (res.status === 401) onRejected?.();
    if (!res.ok) throw new Error(ghErrorText(res.status));
    var body = await res.json();
    var raw;
    try {
      raw = JSON.parse(base64ToUtf8(body.content));
    } catch (e) {
      throw new Error("config.json on GitHub isn't valid JSON.");
    }
    var config = readConfig(raw);
    if (!config) throw new Error("config.json on GitHub has an unsupported structure.");
    if (!body.sha) throw new Error("Missing GitHub configuration revision.");
    return { sha: body.sha, config: config };
  }

  async function commitChange(mutate, message) {
    if (sampleName) {
      var local = mutate(clone(state.config));
      if (!readConfig(local)) throw new Error("config.json has an unsupported structure.");
      return { config: local, changed: !sameJson(local, state.config) };
    }
    var repo = state.repo;
    var token = state.token;
    var attempt = 0;
    for (;;) {
      var current = await ghReadConfig(repo, token);
      var fresh = current.config;
      var next = mutate(clone(fresh));
      if (sameJson(next, fresh)) return { config: fresh, changed: false, revision: current.sha };
      var body = { message: message, content: utf8ToBase64(encodeConfig(next)) };
      body.sha = current.sha;
      var res;
      try {
        res = await fetch(ghFileUrl(repo), {
          method: "PUT",
          headers: ghHeaders(token, true),
          body: JSON.stringify(body),
          cache: "no-store"
        });
      } catch (e) {
        throw new Error("Couldn't reach GitHub.");
      }
      if (res.ok) {
        var saved = await res.json().catch(() => null);
        return {
          config: next, changed: true,
          revision: saved?.content?.sha || await configHash(new TextEncoder().encode(encodeConfig(next))),
          committed: Date.parse(saved?.commit?.committer?.date) || null,
          head: saved?.commit?.sha || null
        };
      }
      if (res.status === 401) onRejected?.();
      if (res.status === 409 && attempt === 0) {
        attempt += 1;
        continue;
      }
      throw new Error(ghErrorText(res.status));
    }
  }
  return { commitChange };
}

const github = "https://api.github.com/repos/";

function httpError(status) {
  return Object.assign(new Error(ghErrorText(status)), {status});
}

async function fetchFile(fetch, url, headers) {
  const response = await fetch(url, {headers, cache: "no-store"});
  if (response.status === 404) return null;
  if (!response.ok) throw httpError(response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {bytes, value: JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes))};
}

// Keep a failed read distinct from a first run (404). A valid config in
// the same read can still tell us that previously shown prices are obsolete.
function failedScan(error, onRejected) {
  if (error.status === 401) onRejected?.();
  return {error};
}

async function lastCommit(fetch, connection, query) {
  const url = github + connection.repo + "/commits?per_page=1" + query;
  const result = await fetchFile(fetch, url, ghHeaders(connection.token, false));
  if (!result) throw httpError(404);
  const commit = result.value?.[0];
  if (!commit?.sha || !Number.isFinite(Date.parse(commit.commit?.committer?.date))) {
    throw new Error("Missing GitHub commit identity.");
  }
  return commit;
}

// Pin all three paths to one Git tree. The time of the last config change
// distinguishes returning to identical config bytes from the earlier scan.
async function fromGitHub(fetch, connection, onRejected) {
  const {repo, token} = connection;
  const head = await lastCommit(fetch, connection, "");
  const ref = encodeURIComponent(head.sha);
  const read = kind => fetchFile(fetch, ghContentsUrl(repo, API_COPY_PATHS[kind]) + "?ref=" + ref, ghRawHeaders(token));
  const [config, latest, history, change] = await Promise.all([
    read("config"), read("latest").catch(error => failedScan(error, onRejected)),
    read("history").catch(error => {
      if (error.status === 401) onRejected();
      return null;
    }),
    lastCommit(fetch, connection, "&path=docs/config.json&sha=" + ref)
  ]);
  if (!config) throw httpError(404);
  const scanned = latest?.value?.config_revision;
  let scannedConfig = null;
  if (typeof scanned === "string" && scanned !== await configHash(config.bytes)) {
    // The old blob can prove that only tracking changed. Its absence must not
    // discard a newer config we already read from this commit.
    try {
      const blob = await fetchFile(fetch, github + repo + "/git/blobs/" + encodeURIComponent(scanned), ghRawHeaders(token));
      if (blob && await configHash(blob.bytes) === scanned) scannedConfig = blob;
    } catch (error) {
      if (error.status === 401) onRejected();
    }
  }
  return {
    config, latest, history, scannedConfig, head: head.sha,
    committed: Date.parse(change.commit.committer.date), source: "api"
  };
}

// A public Pages copy can keep prices visible, but cannot verify a new connection.
// Return the pinned files so the dashboard can use this exact read after Connect.
export async function verifyConnection(fetch, connection) {
  const files = await fromGitHub(fetch, connection, () => { throw httpError(401); });
  if (!readConfig(files.config.value)) throw new Error("Unusable config.json");
  return files;
}

// Committer clocks can run backwards; ancestry cannot. Null when GitHub can't say.
export async function headOrder(fetch, connection, base, head, onRejected) {
  const url = github + connection.repo + "/compare/" + encodeURIComponent(base) + "..." +
    encodeURIComponent(head) + "?per_page=1";
  try {
    const status = (await fetchFile(fetch, url, ghHeaders(connection.token, false)))?.value?.status;
    return status === "ahead" ? "after" : status === "behind" ? "before" : null;
  } catch (error) {
    if (error.status === 401) onRejected?.();
    return null;
  }
}

export async function readFiles({fetch, connection, sampleName, location, useApi, onRejected}) {
  if (useApi) {
    try {
      return await fromGitHub(fetch, connection, onRejected);
    } catch (error) {
      if ([401, 403, 404].includes(error.status)) onRejected(error.status);
    }
  }
  if (!sampleName && connection.token) {
    const published = repoFromLocation(location.hostname, location.pathname);
    if (!published || published.toLowerCase() !== connection.repo.toLowerCase()) {
      throw new Error("The published page cannot be verified for this repository.");
    }
  }
  const prefix = sampleName ? "data-samples/" + sampleName + "/" : "";
  const data = prefix || "data/";
  // The scan and configuration determine the layout. Start history in parallel
  // but don't hold those smaller responses behind the chart data.
  const history = fetchFile(fetch, data + "history.json").catch(() => null);
  const [config, latest] = await Promise.all([
    fetchFile(fetch, prefix + "config.json"),
    fetchFile(fetch, data + "latest.json").catch(failedScan)
  ]);
  if (!config) throw new Error("Missing config.json");
  return {config, latest, history, source: "pages"};
}

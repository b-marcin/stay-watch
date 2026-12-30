import {
  createWriter, headOrder, readFiles
} from "./repository.js";
import {
  assembleSnapshot, displayableScan, verifiedHistory
} from "./snapshot.js";

const POLL_MS = 20000;
const GIVE_UP_MS = 10 * 60000;

export function pendingText(p) {
  if (p.gaveUp) return "Still waiting for the scan. Refresh to check again.";
  if (p.sample) return "Saved in sample mode. Nothing was sent to GitHub.";
  return p.saved ? "Saved. Awaiting scan." : "Awaiting a scan of the current settings.";
}

export function createSync({window, state, sampleName, renderApp, apiReady, markTokenInvalid, requireConnected}) {
  const fetch = window.fetch.bind(window);
  const writer = createWriter({state, sampleName, fetch, onRejected: markTokenInvalid});
  let generation = 0;
  let timer = null;
  let reading = false;

  function cancelPoll() {
    window.clearTimeout(timer);
    timer = null;
  }

  function schedulePoll() {
    cancelPoll();
    const pending = state.pending;
    if (!pending || pending.sample) return;
    if (Date.now() - pending.since >= GIVE_UP_MS) {
      pending.gaveUp = true;
      return;
    }
    timer = window.setTimeout(refresh, POLL_MS);
  }

  function beginWait(scope, revision, previous, committed, saved) {
    return {scope, revision, previous, committed, saved, since: Date.now(), sample: !!sampleName};
  }

  // Why commit times say this read is older, or null. A save without a commit
  // time has no lower bound, so only GitHub's ancestry can replace it.
  function predates(snapshot) {
    const pending = state.pending;
    if (snapshot.source === "api" && snapshot.committed < state.committed) {
      return "This read predates the last configuration change.";
    }
    if (pending?.replaced && pending.replaced === snapshot.revision &&
        (!state.committed || snapshot.committed <= state.committed)) {
      return "This read predates the settings found when saving.";
    }
    if (pending?.saved && snapshot.revision !== pending.revision &&
        (!pending.committed || !snapshot.committed || snapshot.committed <= pending.committed)) {
      return "This read predates the saved settings.";
    }
    return null;
  }

  function accept(snapshot) {
    const {config, revision, unavailable, source, scanned} = snapshot;
    let {latest, settled, history, historyFailed} = snapshot;
    const pending = state.pending;
    if (snapshot.order === "before") throw new Error("This read predates the last one.");
    const stale = snapshot.order === "after" ? null : predates(snapshot);
    if (stale) throw new Error(stale);
    const previous = state.latest ? Date.parse(state.latest.scanned_at) : pending?.previous ?? -Infinity;
    if (latest && scanned < previous) {
      if (source !== "api" || revision === state.revision) throw new Error("This read predates the last scan.");
      // The settings advanced independently. Retire the old booking links even if the data went backwards.
      latest = null;
      settled = false;
      history = {};
      historyFailed = false;
    }
    if (state.latest && !latest && revision === state.revision) {
      throw new Error("This read is missing the last verified scan.");
    }
    if (state.unavailable && revision === state.revision) {
      const failedAt = Date.parse(state.unavailable.at);
      if (!(scanned >= failedAt || Date.parse(unavailable?.at) >= failedAt)) {
        throw new Error("This read predates the last failed attempt.");
      }
    }
    // A cached Pages deployment must never roll back an API read or a just-saved draft.
    if (source === "pages" && state.revision) {
      if (state.fromApi && revision !== state.revision) throw new Error("Pages is behind GitHub.");
      if (revision !== state.revision && (scanned < previous || (pending && latest && scanned === previous))) {
        throw new Error("Pages is behind the last scan.");
      }
    }
    // Removing the final search still needs a scan to retire the previous results.
    const waiting = !sampleName && !settled &&
      (config.searches?.length || config.tracked?.length || pending || state.latest || Number.isFinite(scanned));
    const sameRevision = pending && pending.revision === revision;
    // Keep the newest known commit time even if a subsequent poll falls back to Pages.
    if (sameRevision && source === "api" && snapshot.committed > (pending.committed ?? pending.previous)) {
      pending.committed = snapshot.committed;
    }
    // Even an incompatible scan dates the Pages deployment we already saw.
    const baseline = source === "pages" && !latest && Number.isFinite(scanned) ? Math.max(previous, scanned) : previous;
    if (sameRevision && source === "pages" && !latest) pending.previous = baseline;
    state.pending = waiting ? (sameRevision ? pending :
      beginWait("config", revision, baseline, snapshot.committed, false)) : null;
    if (state.pending) state.pending.waitForSearch = snapshot.searchChanged && !latest;
    if (pending?.saved && !sameRevision) {
      state.notice = {kind: "info", text: "The settings changed again. Showing the latest configuration."};
    }
    Object.assign(state, {
      config, revision, latest, history, historyFailed, unavailable,
      scannedConfig: latest ? snapshot.scannedConfig : null,
      committed: snapshot.committed ?? state.committed, head: source === "api" ? snapshot.head : state.head,
      configError: false, error: snapshot.scanFailed, fromApi: state.fromApi || source === "api"
    });
  }

  async function read(verifiedFiles) {
    const epoch = ++generation;
    reading = true;
    cancelPoll();
    try {
      const connection = {repo: state.repo, token: state.token};
      function onRejected(status) {
        if (epoch === generation && connection.token === state.token) markTokenInvalid(status);
      }
      const files = verifiedFiles ?? await readFiles({
        fetch, connection, sampleName,
        location: window.location, useApi: apiReady(), onRejected
      });
      if (epoch !== generation) return;
      // Pages cannot fetch an older Git blob. Reuse its verified config only for that same revision.
      if (files.source === "pages" && state.latest?.config_revision &&
          files.latest?.value?.config_revision === state.latest.config_revision) {
        files.scannedConfig = {value: state.scannedConfig};
      }
      const snapshot = await assembleSnapshot(files, sampleName, state.pending, state.revision && state.config);
      if (epoch !== generation || state.editing) return;
      // Different config revisions can share a timestamp. Skip comparisons for scan-only updates.
      if (snapshot.source === "api" && state.head && snapshot.head !== state.head &&
          (snapshot.revision !== state.revision || snapshot.committed !== state.committed)) {
        snapshot.order = await headOrder(fetch, connection, state.head, snapshot.head, onRejected);
        if (epoch !== generation || state.editing) return;
      }
      // On the first load the validated scan already has the exact rows,
      // labels and calendar geometry. Keep it inert until history is verified.
      // Subsequent refreshes always replace the current view in one pass.
      const preview = state.loading && !state.revision && !state.latest && snapshot.latest;
      if (preview) {
        accept({...snapshot, history: {}, historyFailed: false});
        renderApp();
      }
      const history = snapshot.latest ? await verifiedHistory(await files.history, snapshot.latest) : null;
      if (epoch !== generation || state.editing) return;
      const chartData = {history: history || {}, historyFailed: !!snapshot.latest && !history};
      if (preview) Object.assign(state, chartData);
      else accept({...snapshot, ...chartData});
    } catch (error) {
      if (epoch !== generation) return;
      state.error = true;
      state.configError = !state.revision;
    } finally {
      if (epoch === generation) {
        reading = false;
        state.loading = false;
        schedulePoll();
        if (state.editing) state.refreshAfterEdit = true;
        else renderApp();
      }
    }
  }

  function load({verifiedFiles} = {}) {
    if (state.busy || state.editing) return;
    state.loading = true;
    renderApp();
    return read(verifiedFiles);
  }

  function refresh() {
    if (sampleName || reading) return;
    if (state.editing || state.busy) {
      state.refreshAfterEdit = true;
      if (!state.busy) schedulePoll();
      return;
    }
    return read();
  }

  async function runEdit(scope, mutate, message, onDone) {
    if (state.busy || (state.editing && scope === "tracked") || !requireConnected()) return;
    let resumeRead = false;
    if (reading) state.refreshAfterEdit = true;
    ++generation;
    reading = false;
    cancelPoll();
    state.busy = true;
    state.notice = null;
    renderApp();
    try {
      const result = await writer.commitChange(mutate, message);
      const changed = result.changed || (!sampleName && state.revision !== result.revision);
      if (changed) {
        const previous = state.latest ? Date.parse(state.latest.scanned_at) : state.pending?.previous ?? -Infinity;
        state.pending = beginWait(scope, result.revision, previous, result.committed, result.changed);
        // A no-op can discover another editor's change without receiving a PUT receipt.
        if (!result.changed) state.pending.replaced = state.revision;
        const latest = displayableScan(state.config, result.config, state.latest, !!sampleName);
        // A deletion or a subsequent untrack can also leave a search waiting for new prices.
        state.pending.waitForSearch = !latest;
        Object.assign(state, {
          latest, history: latest ? state.history : {}, historyFailed: !!latest && state.historyFailed,
          revision: result.revision, committed: result.committed ?? state.committed,
          // Without the new commit's identity, no earlier head can prove it is newer.
          head: result.head ?? null,
          error: false, configError: false, fromApi: !sampleName
        });
      } else {
        resumeRead = state.refreshAfterEdit;
        state.notice = {kind: "info", text: "Nothing changed."};
      }
      state.config = result.config;
      if (onDone) onDone(result);
    } catch (error) {
      if (state.editing) state.refreshAfterEdit = true;
      else resumeRead = state.refreshAfterEdit;
      state.notice = {kind: "error", draft: state.editing, text: "Couldn't save. " + (error.message || "Try again.")};
    } finally {
      state.busy = false;
      if (!state.editing) state.refreshAfterEdit = false;
      schedulePoll();
      renderApp();
    }
    if (resumeRead) return refresh();
  }

  return {load, refresh, runEdit};
}

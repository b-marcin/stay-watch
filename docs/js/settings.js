import {
  isValidSlug
} from "./domain.js";
import {
  repoFromLocation, isValidRepo, isFineGrainedToken, maskToken, ghErrorText, ghFileUrl, ghHeaders
} from "./repository.js";

const SLUG_KEY = "stayWatch.bookingSlug";
const TOKEN_KEY = "stayWatch.githubToken";
const REPO_KEY = "stayWatch.githubRepo";
const TOKEN_REJECTED = ghErrorText(401) + " Connect again with a new token.";

/* The settings popover and what it stores in this browser: the booking slug and the GitHub connection. */
export function createSettings({window, state, sampleName, hideTip, renderApp, reloadConnection, load, refresh}) {
  const { document } = window;
  const fetch = window.fetch.bind(window);
  function $(id) { return document.getElementById(id); }

  /* Storage: every access wrapped; a blocked store reads as empty. */
  function storeGet(key) {
    if (sampleName) return "";
    try {
      return window.localStorage.getItem(key) || "";
    } catch (e) {
      return "";
    }
  }

  function storeSet(key, value) {
    if (sampleName) return;
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    } catch (e) {
      /* Storage blocked: the value still works for this page view. */
    }
  }

  function isConnected() {
    return !!state.token;
  }

  /* A 401 from GitHub: the stored token is not accepted. Shown in the settings popover; reads go to Pages until it
     is connected again or a Test passes. */
  function markTokenInvalid() {
    state.connection = {}; // Discard any test started before this rejection.
    state.tokenInvalid = true;
    refreshGhFields();
    setGhStatus(TOKEN_REJECTED, true);
  }

  var gear = $("gear");
  var pop = $("pop");
  var popHint = $("popHint");
  var slugInput = $("slug");
  var slugClear = $("slugClear");
  var repoInput = $("repo");
  var tokenInput = $("token");
  var tokenOn = $("tokenOn");
  var tokenOff = $("tokenOff");
  var tokenMask = $("tokenMask");
  var ghTest = $("ghTest");
  var ghSave = $("ghSave");
  var ghDisconnect = $("ghDisconnect");
  var ghStatusEl = $("ghStatus");

  function setGhStatus(text, isError) {
    ghStatusEl.hidden = !text;
    ghStatusEl.textContent = text;
    ghStatusEl.className = "form-status" + (isError ? " error" : "");
  }

  function refreshGhFields() {
    var on = isConnected();
    tokenOn.hidden = !on;
    tokenOff.hidden = on && !state.tokenInvalid;
    tokenMask.textContent = maskToken(state.token) + (state.tokenInvalid ? " · rejected by GitHub" : "");
    ghSave.textContent = on ? "Save" : "Connect";
  }

  function openPop(hint) {
    pop.hidden = false;
    gear.setAttribute("aria-expanded", "true");
    popHint.hidden = !hint;
    popHint.textContent = hint;
    syncSlugFields();
    repoInput.value = state.repo;
    repoInput.removeAttribute("aria-invalid");
    tokenInput.value = "";
    tokenInput.removeAttribute("aria-invalid");
    refreshGhFields();
    if (state.tokenInvalid) setGhStatus(TOKEN_REJECTED, true);
    else setGhStatus("", false);
    if (hint && (!isConnected() || state.tokenInvalid)) tokenInput.focus();
    else slugInput.focus();
  }

  function closePop(returnFocus) {
    pop.hidden = true;
    gear.setAttribute("aria-expanded", "false");
    if (returnFocus) gear.focus();
  }

  function saveSlug(value) {
    state.slug = value;
    storeSet(SLUG_KEY, value);
  }

  /* The fragment is removed after reading so the slug is not left visible in the address bar. Any link can carry
     one, so a change to the stored slug is always announced. Returns whether the link carried a slug. */
  function applySlugLink() {
    var fragment = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    if (!fragment.has("slug")) return false;
    var value = fragment.get("slug").trim();
    if (!isValidSlug(value)) {
      state.notice = { kind: "error", text: "The booking slug in that link isn't valid. Nothing was changed." };
    } else if (value !== state.slug) {
      saveSlug(value);
      state.notice = { kind: "info", text: "Booking links now use the slug from that link." };
    }
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    return true;
  }

  function syncSlugFields() {
    slugInput.value = state.slug;
    slugInput.removeAttribute("aria-invalid");
    slugClear.hidden = !state.slug;
  }

  function saveFromPop() {
    var value = slugInput.value.trim();
    if (!isValidSlug(value)) {
      slugInput.setAttribute("aria-invalid", "true");
      slugInput.focus();
      return;
    }
    saveSlug(value);
    closePop(true);
    renderApp();
  }

  function clearFromPop() {
    saveSlug("");
    closePop(true);
    renderApp();
  }

  gear.addEventListener("click", function (event) {
    event.stopPropagation();
    if (pop.hidden) openPop("");
    else closePop(false);
  });
  $("slugSave").addEventListener("click", saveFromPop);
  slugClear.addEventListener("click", clearFromPop);
  slugInput.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
      event.preventDefault();
      saveFromPop();
    }
  });
  window.addEventListener("hashchange", function () {
    if (!applySlugLink()) return;
    if (!pop.hidden) syncSlugFields();
    renderApp();
  });

  ghSave.addEventListener("click", function () {
    var repo = repoInput.value.trim();
    if (!isValidRepo(repo)) {
      repoInput.setAttribute("aria-invalid", "true");
      repoInput.focus();
      setGhStatus("Use owner/repo.", true);
      return;
    }
    repoInput.removeAttribute("aria-invalid");
    var changed = !isConnected() || repo.toLowerCase() !== state.repo.toLowerCase();
    const replacing = state.tokenInvalid;
    if (!isConnected() || replacing) {
      var typed = tokenInput.value.trim();
      if (!isFineGrainedToken(typed)) {
        tokenInput.setAttribute("aria-invalid", "true");
        tokenInput.focus();
        setGhStatus("Use a fine-grained token that starts with github_pat_.", true);
        return;
      }
      state.token = typed;
      state.tokenInvalid = false;
      storeSet(TOKEN_KEY, typed);
      tokenInput.value = "";
    }
    state.repo = repo;
    storeSet(REPO_KEY, repo);
    refreshGhFields();
    setGhStatus("Saved.", false);
    if (changed) return reloadConnection();
    if (replacing) {
      state.connection = {};
      if (state.editing) renderApp();
      else return load();
    }
  });

  $("ghForm").addEventListener("submit", function (event) {
    event.preventDefault();
  });

  ghTest.addEventListener("click", async function () {
    const held = {};
    state.connection = held;
    var repo = repoInput.value.trim();
    if (!isValidRepo(repo)) {
      repoInput.setAttribute("aria-invalid", "true");
      setGhStatus("Use owner/repo.", true);
      return;
    }
    var token = tokenOff.hidden ? state.token : tokenInput.value.trim() || state.token;
    if (!isFineGrainedToken(token)) {
      setGhStatus("Add a fine-grained token first.", true);
      return;
    }
    if (sampleName) {
      setGhStatus("Sample mode: no request sent.", false);
      return;
    }
    setGhStatus("Testing…", false);
    try {
      var res = await fetch(ghFileUrl(repo), { headers: ghHeaders(token, false), cache: "no-store" });
      if (held !== state.connection) return;
      if (res.ok) {
        const restored = token === state.token && state.tokenInvalid;
        if (restored) state.tokenInvalid = false;
        refreshGhFields();
        setGhStatus("Connected. config.json is readable.", false);
        if (restored) {
          renderApp();
          return refresh();
        }
      } else if (res.status === 401 && token === state.token) {
        markTokenInvalid();
        renderApp();
      } else {
        setGhStatus(ghErrorText(res.status), true);
      }
    } catch (e) {
      if (held === state.connection) setGhStatus("Couldn't reach GitHub.", true);
    }
  });

  ghDisconnect.addEventListener("click", function () {
    state.token = "";
    state.tokenInvalid = false;
    storeSet(TOKEN_KEY, "");
    refreshGhFields();
    setGhStatus("Disconnected.", false);
    reloadConnection();
  });

  document.addEventListener("pointerdown", function (event) {
    if (pop.hidden) return;
    if (pop.contains(event.target) || gear.contains(event.target)) return;
    closePop(false);
  }, true);
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") return;
    hideTip();
    if (!pop.hidden) closePop(true);
  });

  function stored(key, isValid) {
    var value = storeGet(key);
    return isValid(value) ? value : "";
  }

  function restore() {
    state.slug = stored(SLUG_KEY, isValidSlug);
    applySlugLink();
    state.token = stored(TOKEN_KEY, isFineGrainedToken);
    state.repo = stored(REPO_KEY, isValidRepo) || repoFromLocation(window.location.hostname, window.location.pathname);
  }

  /* A save in progress must finish against the connection it started with. */
  function syncControls() {
    ghSave.disabled = state.busy;
    ghDisconnect.disabled = state.busy;
    gear.classList.toggle("has-slug", !!state.slug);
  }

  return { openPop, markTokenInvalid, restore, syncControls };
}

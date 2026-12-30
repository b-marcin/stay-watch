import {
  isValidSlug
} from "./domain.js";
import {
  repoFromLocation, isValidRepo, isFineGrainedToken, maskToken, ghErrorText, ghFileUrl, ghHeaders, verifyConnection
} from "./repository.js";

const SLUG_KEY = "stayWatch.bookingSlug";
const TOKEN_KEY = "stayWatch.githubToken";
const REPO_KEY = "stayWatch.githubRepo";

function readError(status) {
  if (status === 401) return ghErrorText(401) + " Connect again with a new token.";
  if (status === 403) return "GitHub denied read access (403). Check this token’s access to the repository.";
  return ghErrorText(status);
}

/* The booking slug and the GitHub connection are independent browser settings. */
export function createSettings({window, state, sampleName, hideTip, renderApp, reloadConnection, load, refresh, findByAttr}) {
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
    if (sampleName) return false;
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  function isConnected() {
    return !!state.token;
  }

  function rejectsSavedAccess(status, repo, token) {
    return token === state.token && (status === 401 ||
      ([403, 404].includes(status) && repo.toLowerCase() === state.repo.toLowerCase()));
  }

  // Keep the published prices readable while editing access is unavailable.
  let rejectedStatus;
  function markTokenInvalid(status = 401) {
    state.connection = {}; // Discard any test or connection started before this rejection.
    rejectedStatus = status;
    state.tokenInvalid = true;
    refreshGhFields();
    setGhStatus(readError(status), true);
  }

  var gear = $("gear");
  var pop = $("pop");
  const bookingSection = $("bookingSection");
  const githubSection = $("githubSection");
  const slugError = $("slugError");
  let returnKey = null;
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
    ghStatusEl.textContent = text;
    ghStatusEl.className = "form-status" + (isError ? " error" : "");
  }

  function refreshGhFields() {
    var on = isConnected();
    tokenOn.hidden = !on;
    tokenOff.hidden = on && !state.tokenInvalid;
    tokenMask.textContent = maskToken(state.token);
    ghTest.hidden = !!state.connection.done;
    if (state.connection.done) ghSave.textContent = "Done";
    else if (state.tokenInvalid) ghSave.textContent = rejectedStatus === 401 ? "Replace token" : "Reconnect";
    else ghSave.textContent = on ? "Save changes" : "Connect";
    syncControls();
    if (sampleName) {
      $("ghPurpose").textContent = "Sample mode. Changes stay on this page. No GitHub requests are sent.";
      $("tokenHint").textContent = "Use sample data only. Keep real tokens out of this demo.";
    } else {
      $("tokenHint").textContent = state.tokenInvalid && rejectedStatus !== 401
        ? "Leave blank to retry the saved token or enter a replacement."
        : "Use a trusted device. This browser stores the token.";
    }
  }

  function showSection(section) {
    const github = section === "github";
    bookingSection.setAttribute("aria-pressed", String(!github));
    githubSection.setAttribute("aria-pressed", String(github));
    $("bookingSettings").hidden = github;
    $("ghForm").hidden = !github;
  }

  function openPop(section, trigger = document.activeElement) {
    state.connection = {};
    returnKey = trigger?.getAttribute("data-focus");
    hideTip();
    showSection(section);
    gear.setAttribute("aria-expanded", "true");
    syncSlugFields();
    repoInput.value = state.repo;
    repoInput.removeAttribute("aria-invalid");
    tokenInput.value = "";
    tokenInput.removeAttribute("aria-invalid");
    refreshGhFields();
    if (state.tokenInvalid) setGhStatus(readError(rejectedStatus), true);
    else setGhStatus("", false);
    pop.hidden = false;
    pop.showModal?.();
    if (section !== "github") slugInput.focus();
    else if (!repoInput.value || tokenOff.hidden) repoInput.focus();
    else tokenInput.focus();
  }

  function closePop() {
    state.connection = {};
    pop.close?.();
    pop.hidden = true;
    gear.setAttribute("aria-expanded", "false");
    tokenInput.value = "";
    // Saving a slug replaces the setup shortcut with the booking action.
    const target = returnKey && (findByAttr("data-focus", returnKey) ||
      findByAttr("data-focus", returnKey.replace(/^pick-slug\|/, "pick-act|")));
    (target || gear).focus();
    returnKey = null;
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
    slugError.textContent = "";
    slugClear.hidden = !state.slug;
  }

  function saveFromPop() {
    var value = slugInput.value.trim();
    if (!isValidSlug(value)) {
      slugInput.setAttribute("aria-invalid", "true");
      slugError.textContent = "Enter the hotel ID only. Use letters, numbers, hyphens or underscores.";
      slugInput.focus();
      return;
    }
    saveSlug(value);
    renderApp();
    closePop();
  }

  function clearFromPop() {
    saveSlug("");
    renderApp();
    closePop();
  }

  gear.addEventListener("click", function (event) {
    event.stopPropagation();
    if (pop.hidden) openPop(state.tokenInvalid ? "github" : "booking", gear);
    else closePop();
  });
  bookingSection.addEventListener("click", () => showSection("booking"));
  githubSection.addEventListener("click", () => showSection("github"));
  $("popClose").addEventListener("click", closePop);
  slugInput.addEventListener("input", function () {
    slugError.textContent = "";
    slugInput.removeAttribute("aria-invalid");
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

  function invalid(input, message) {
    input.setAttribute("aria-invalid", "true");
    setGhStatus(message, true);
    input.focus();
  }

  async function saveConnection(event) {
    event.preventDefault();
    if (state.busy || state.connection.connecting) return;
    if (state.connection.done) return closePop();
    var repo = repoInput.value.trim();
    if (!isValidRepo(repo)) {
      return invalid(repoInput, "Use owner/repo.");
    }
    repoInput.removeAttribute("aria-invalid");
    var changed = !isConnected() || repo.toLowerCase() !== state.repo.toLowerCase();
    if (changed && state.editing) {
      return invalid(repoInput, "Save or cancel your search before changing repositories.");
    }
    const sameDashboard = !isConnected() && repo.toLowerCase() ===
      repoFromLocation(window.location.hostname, window.location.pathname).toLowerCase();
    const replacing = state.tokenInvalid;
    const reuse = isConnected() && !(replacing && rejectedStatus === 401);
    const token = tokenInput.value.trim() || (reuse ? state.token : "");
    if (!isFineGrainedToken(token)) {
      return invalid(tokenInput, "Use a fine-grained token that starts with github_pat_.");
    }
    tokenInput.removeAttribute("aria-invalid");
    const held = {connecting: true};
    state.connection = held;
    syncControls();
    setGhStatus("Connecting…", false);
    let verifiedFiles;
    if (!sampleName) {
      try {
        verifiedFiles = await verifyConnection(fetch, {repo, token});
      } catch (error) {
        if (held !== state.connection) return;
        state.connection = {};
        syncControls();
        if (rejectsSavedAccess(error.status, repo, token)) {
          markTokenInvalid(error.status);
          renderApp();
          return;
        }
        const message = error.status ? readError(error.status) : error instanceof TypeError
          ? "Couldn't reach GitHub. Check your connection and try again."
          : "Couldn't read this dashboard. Check the repository and its config.json.";
        if (error.status === 401 || (error.status === 403 && !tokenOff.hidden)) invalid(tokenInput, message);
        else if (error.status === 404) invalid(repoInput, message);
        else {
          setGhStatus(message, true);
          if (!$("ghForm").hidden) ghSave.focus();
        }
        return;
      }
      if (held !== state.connection) return;
    }

    // Keep the previous dashboard, draft and saved credentials until verification succeeds.
    state.connection = {done: true};
    state.token = token;
    state.tokenInvalid = false;
    state.repo = repo;
    tokenInput.value = "";
    const storedToken = storeSet(TOKEN_KEY, token);
    const storedRepo = storeSet(REPO_KEY, repo);
    refreshGhFields();
    const storage = storedToken && storedRepo ? "" : " Browser storage unavailable. Settings apply to this page only.";
    setGhStatus(sampleName ? "Saved on this sample page." :
      "Connected. GitHub read access confirmed. Write access is checked on your first save." + storage, false);
    if (!$("ghForm").hidden) ghSave.focus();
    if (changed) return reloadConnection(sameDashboard, verifiedFiles);
    if (replacing) {
      if (state.editing) renderApp();
      else return load({verifiedFiles});
    }
  }

  ghSave.addEventListener("click", saveConnection);
  $("ghForm").addEventListener("submit", saveConnection);
  [repoInput, tokenInput].forEach(input => {
    input.addEventListener("input", function () {
      state.connection = {};
      input.removeAttribute("aria-invalid");
      setGhStatus("", false);
      refreshGhFields();
    });
  });

  ghTest.addEventListener("click", async function () {
    const held = {};
    state.connection = held;
    var repo = repoInput.value.trim();
    if (!isValidRepo(repo)) {
      return invalid(repoInput, "Use owner/repo.");
    }
    repoInput.removeAttribute("aria-invalid");
    var token = tokenOff.hidden ? state.token : tokenInput.value.trim() || state.token;
    if (!isFineGrainedToken(token)) {
      return invalid(tokenInput, "Add a fine-grained token first.");
    }
    tokenInput.removeAttribute("aria-invalid");
    if (sampleName) {
      setGhStatus("Sample mode: no request sent.", false);
      return;
    }
    setGhStatus("Testing…", false);
    try {
      var res = await fetch(ghFileUrl(repo), { headers: ghHeaders(token, false), cache: "no-store" });
      if (held !== state.connection) return;
      if (res.ok) {
        const saved = token === state.token && repo.toLowerCase() === state.repo.toLowerCase();
        const restored = saved && state.tokenInvalid && rejectedStatus === 401;
        if (restored) state.tokenInvalid = false;
        refreshGhFields();
        setGhStatus("config.json is readable. " + (saved && !state.tokenInvalid
          ? "Write access was not tested."
          : "Choose " + ghSave.textContent + " to save these settings."), false);
        if (restored) {
          renderApp();
          return refresh();
        }
      } else if (rejectsSavedAccess(res.status, repo, token)) {
        markTokenInvalid(res.status);
        renderApp();
      } else if (res.status === 401) {
        invalid(tokenInput, "GitHub rejected this token. Check it or create a new one.");
      } else {
        setGhStatus(readError(res.status), true);
      }
    } catch (e) {
      if (held === state.connection) setGhStatus("Couldn't reach GitHub.", true);
    }
  });

  ghDisconnect.addEventListener("click", function () {
    if (state.editing || state.busy) return;
    state.connection = {};
    state.token = "";
    state.tokenInvalid = false;
    storeSet(TOKEN_KEY, "");
    refreshGhFields();
    setGhStatus("Disconnected.", false);
    tokenInput.focus();
    return reloadConnection();
  });

  pop.addEventListener("click", function (event) {
    if (event.target !== pop || tokenInput.value) return;
    const box = pop.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right ||
        event.clientY < box.top || event.clientY > box.bottom) closePop();
  });
  pop.addEventListener("cancel", function (event) {
    event.preventDefault();
    closePop();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape") return;
    hideTip();
    if (!pop.hidden) {
      event.preventDefault();
      closePop();
    }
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
    ghSave.disabled = state.busy || !!state.connection.connecting;
    ghTest.disabled = !!state.connection.connecting;
    ghDisconnect.disabled = state.busy || !!state.editing;
    repoInput.readOnly = !!state.editing;
    $("repoHint").textContent = state.editing
      ? "Save or cancel your search before switching repositories or disconnecting."
      : "Use the owner and repository name, separated by a slash.";
    gear.classList.toggle("has-slug", !!state.slug);
  }

  return { openPop, markTokenInvalid, restore, syncControls };
}

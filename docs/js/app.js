import {
  DASH, isNumber, isoOffsetMinutes, formatDayMonthTime, freshness, summarize, heatReference,
  isValidSlug
} from "./domain.js";
import {
  clone, findById, todayIso, scanDayOf, searchName, emptyConfig, alertSummary, effectiveConfig,
  newSearchId, defaultSearch, insertSearch, draftFromSearch, checkDraft, applyDraft
} from "./config.js";
import {
  repoFromLocation, isValidRepo, isFineGrainedToken, maskToken, ghErrorText, ghFileUrl,
  ghHeaders
} from "./repository.js";
import {
  pendingText, createSync
} from "./sync.js";
import {
  createResults
} from "./results.js";
import {
  createEditor
} from "./editor.js";
import { createComparison } from "./comparison.js";

export function mount(window) {
  const {document, navigator} = window;
  const fetch = window.fetch.bind(window);
  var SVG_NS = "http://www.w3.org/2000/svg";
  var SLUG_KEY = "stayWatch.bookingSlug";
  var TOKEN_KEY = "stayWatch.githubToken";
  var REPO_KEY = "stayWatch.githubRepo";
  var CONNECT_HINT = "Connect GitHub to edit";
  var TOKEN_REJECTED = ghErrorText(401) + " Connect again with a new token.";
  var params = new URLSearchParams(window.location.search);
  var sampleName = params.get("sample");
  if (sampleName !== null && !/^[a-z0-9-]{1,40}$/.test(sampleName)) sampleName = null;
  var nowParam = params.get("now");
  var renderedDay;

  var state = {
    loading: true,
    error: false,
    configError: false,
    latest: null,
    scannedConfig: null,
    config: emptyConfig(),
    history: {},
    historyFailed: false,
    active: null,
    slug: "",
    token: "",
    tokenInvalid: false,
    repo: "",
    connection: {},
    creating: null,
    unavailable: null,
    revision: null,
    committed: null,
    head: null,
    open: {},
    showAll: Object.create(null),
    openTrip: {},
    compare: new Map(),
    editing: null,
    draft: null,
    confirmDelete: null,
    busy: false,
    notice: null,
    pending: null,
    popHint: "",
    ghStatus: "",
    ghStatusError: false
  };
  function $(id) { return document.getElementById(id); }

  function nowMs() {
    var t = nowParam ? Date.parse(nowParam) : NaN;
    return isNumber(t) ? t : Date.now();
  }

  function scanDay() {
    return scanDayOf(state.latest ? state.latest.scanned_at : "", nowMs());
  }

  function el(tag, attrs, kids) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === "text") node.textContent = String(value);
        else if (key === "class") node.className = value;
        else node.setAttribute(key, value === true ? "" : String(value));
      });
    }
    (kids || []).forEach(function (kid) {
      if (kid === null || kid === undefined || kid === false) return;
      node.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
    });
    if (state.busy && (tag === "button" || tag === "input")) node.disabled = true;
    return node;
  }

  function svgEl(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (key) {
      node.setAttribute(key, String(attrs[key]));
    });
    return node;
  }

  function findByAttr(attr, value) {
    var nodes = document.querySelectorAll("[" + attr + "]");
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute(attr) === value) return nodes[i];
    }
    return null;
  }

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

  /* API reads run only while connected to a valid repo, not in sample mode, and not after GitHub rejected the token. */
  function apiReady() {
    return !sampleName && isConnected() && isValidRepo(state.repo) && !state.tokenInvalid;
  }

  function reloadConnection() {
    state.connection = {};
    if (sampleName) {
      renderApp();
      return;
    }
    state.creating = null;
    state.fromApi = false;
    state.config = emptyConfig();
    state.revision = null;
    state.committed = null;
    state.head = null;
    state.scannedConfig = null;
    state.history = {};
    state.historyFailed = false;
    state.unavailable = null;
    state.pending = null;
    state.editing = null;
    state.draft = null;
    state.confirmDelete = null;
    state.active = null;
    state.open = {};
    state.openTrip = {};
    state.showAll = Object.create(null);
    state.compare.clear();
    state.notice = null;
    state.latest = null;
    return load();
  }

  /* A 401 from GitHub: the stored token is not accepted. Shown in the settings popover; reads go to Pages until it
     is connected again or a Test passes. */
  function markTokenInvalid() {
    state.tokenInvalid = true;
    refreshGhFields();
    setGhStatus(TOKEN_REJECTED, true);
  }

  /* Edit controls: when GitHub is not connected, the click opens the settings popover instead. */
  function canEdit() {
    return !!sampleName || apiReady();
  }

  function requireConnected() {
    if (state.busy || state.loading) return false;
    if (canEdit()) return true;
    openPop(CONNECT_HINT);
    return false;
  }

  function guard(fn) {
    return function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (!requireConnected()) return;
      fn(event);
    };
  }

  /* Tooltip */
  var tipEl = $("tip");
  var tipMain = $("tipMain");
  var tipSub = $("tipSub");

  function showTip(rect, main, sub) {
    tipMain.textContent = main || "";
    tipSub.textContent = sub || "";
    tipEl.hidden = false;
    var w = tipEl.offsetWidth;
    var h = tipEl.offsetHeight;
    var cx = (rect.left + rect.right) / 2;
    var top = rect.top - h - 8;
    if (top < 8) top = rect.bottom + 8;
    var left = Math.min(Math.max(8, cx - w / 2), window.innerWidth - w - 8);
    tipEl.style.left = left + "px";
    tipEl.style.top = top + "px";
  }

  function hideTip() {
    tipEl.hidden = true;
  }

  function tipTarget(node) {
    return node && node.closest ? node.closest("[data-tip]") : null;
  }

  document.addEventListener("pointerover", function (event) {
    if (event.pointerType && event.pointerType !== "mouse") return;
    var target = tipTarget(event.target);
    if (target) showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
  });
  document.addEventListener("pointerout", function (event) {
    var target = tipTarget(event.target);
    if (target && !target.contains(event.relatedTarget)) hideTip();
  });
  document.addEventListener("pointerdown", function (event) {
    var target = tipTarget(event.target);
    if (target && event.pointerType === "touch") showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
    else if (!target) hideTip();
  }, true);
  document.addEventListener("focusin", function (event) {
    var target = tipTarget(event.target);
    if (target && event.target.matches(":focus-visible")) showTip(target.getBoundingClientRect(), target.getAttribute("data-tip"), "");
  });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, { passive: true });

  /* Pill */
  function updatePill() {
    var pill = $("fresh");
    if (!state.latest) {
      pill.hidden = true;
      return;
    }
    var f = freshness(state.latest.scanned_at, nowMs());
    pill.hidden = false;
    pill.className = "pill" + (f.stale ? " stale" : "");
    $("freshText").textContent = f.label;
    var scanned = Date.parse(state.latest.scanned_at);
    var tip = "Last successful scan " + (isNumber(scanned) ? formatDayMonthTime(scanned, isoOffsetMinutes(state.latest.scanned_at)) : DASH);
    if (f.stale) tip += ". More than 7 hours ago.";
    pill.setAttribute("data-tip", tip);
  }

  /* Settings popover: booking slug and GitHub connection */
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
    state.ghStatus = text || "";
    state.ghStatusError = !!isError;
    ghStatusEl.hidden = !state.ghStatus;
    ghStatusEl.textContent = state.ghStatus;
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
    state.popHint = hint || "";
    popHint.hidden = !state.popHint;
    popHint.textContent = state.popHint;
    slugInput.value = state.slug;
    slugInput.removeAttribute("aria-invalid");
    slugClear.hidden = !state.slug;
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
    if (value) storeSet(SLUG_KEY, value);
    else storeSet(SLUG_KEY, "");
  }

  function readSlug() {
    var value = storeGet(SLUG_KEY);
    return isValidSlug(value) ? value : "";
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

  ghSave.addEventListener("click", function () {
    var repo = repoInput.value.trim();
    if (!isValidRepo(repo)) {
      repoInput.setAttribute("aria-invalid", "true");
      repoInput.focus();
      setGhStatus("Use owner/repo.", true);
      return;
    }
    repoInput.removeAttribute("aria-invalid");
    var changed = !isConnected() || repo !== state.repo;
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

  /* focusKey is the editor control that takes focus: the name field unless the caller names another. */
  function openEditor(id, focusKey) {
    if (state.busy || (state.editing && state.editing !== id)) return;
    var search = state.creating || findById(state.config.searches, id);
    if (!search) return;
    state.active = id;
    state.editing = id;
    state.draft = draftFromSearch(search, state.config.defaults);
    state.confirmDelete = null;
    renderApp();
    var first = findByAttr("data-focus", focusKey || "ed|name");
    if (first) first.focus();
  }

  function closeEditor() {
    if (state.busy) return;
    state.creating = null;
    state.editing = null;
    state.draft = null;
    state.confirmDelete = null;
    renderApp();
  }

  function saveEditor() {
    var d = state.draft;
    var id = state.editing;
    if (!d || !id) return;
    var check = checkDraft(d, todayIso(nowMs()));
    if (!check.valid) {
      renderApp();
      return;
    }
    var snapshot = clone(d);
    const creating = state.creating;
    return runEdit("search|" + id, function (c) {
      return applyDraft(c, id, snapshot, creating);
    }, creating ? "Add search" : "Edit search", function () {
      state.creating = null;
      state.editing = null;
      state.draft = null;
      state.confirmDelete = null;
    });
  }

  function addSearchFlow() {
    if (state.editing || !requireConnected()) return;
    const id = newSearchId();
    state.creating = defaultSearch(state.config, id, todayIso(nowMs()));
    openEditor(id);
  }

  function searchPanel(row) {
    var cfg = row.cfg;
    var live = row.live;
    if (live && !sampleName) live = {...live, stays: live.stays.filter(stay => stay.check_in >= renderedDay)};
    var naming = searchName(cfg, live, scanDay());
    var name = naming.name;
    var editing = state.editing === cfg.id;
    var section = el("section", { class: "search", "aria-label": name, "data-search": cfg.id });
    var editButton = el("button", {
      type: "button",
      class: "btn",
      text: "Edit",
      disabled: state.editing && !editing,
      "aria-expanded": editing ? "true" : "false",
      "data-focus": "edit|" + cfg.id
    });
    editButton.addEventListener("click", function () {
      if (!requireConnected()) return;
      if (state.editing === cfg.id) closeEditor();
      else openEditor(cfg.id);
    });
    section.appendChild(el("div", { class: "search-head" }, [
      el("h2", { text: name }),
      searchMeta(cfg, naming.custom),
      canEdit() ? el("div", { class: "search-actions" }, [editButton]) : null
    ]));
    var alertButton = el("button", {
      type: "button",
      class: "link",
      text: "Edit alerts",
      disabled: state.editing && !editing,
      "data-focus": "alert|" + cfg.id
    });
    alertButton.addEventListener("click", function () {
      if (!requireConnected()) return;
      if (state.editing === cfg.id) {
        var price = findByAttr("data-focus", "ed|under");
        if (price) price.focus();
        return;
      }
      openEditor(cfg.id, "ed|under");
    });
    section.appendChild(el("div", { class: "alert-summary" }, [
      el("p", { class: "alert-sum", text: alertSummary(cfg.alert) }),
      canEdit() ? alertButton : null
    ]));
    var status = pendingLine("search|" + cfg.id);
    if (status) section.appendChild(status);
    if (editing && state.draft) section.appendChild(editorPanel(cfg));
    if (live && Array.isArray(live.stays)) {
      var summary = summarize(live);
      section.appendChild(kpiRow(live, summary));
      const comparison = comparePanel(live);
      if (comparison) section.appendChild(comparison);
      var split = el("div", { class: "split" });
      split.appendChild(staysCard(live, summary));
      if (live.stays.length >= 3) split.appendChild(heatCard(live, heatReference(summary)));
      section.appendChild(split);
    } else {
      section.appendChild(scanCard());
    }
    return section;
  }

  function skeleton() {
    return el("div", { "aria-hidden": "true" }, [
      el("div", { class: "skel kpi-skel" }),
      el("div", { class: "skel table-skel" })
    ]);
  }

  function emptyCard(title, body) {
    return el("section", { class: "card empty" }, [
      el("h2", { text: title }),
      body ? el("p", { text: body }) : null
    ]);
  }

  function addRow() {
    var connected = canEdit();
    var button = el("button", {
      type: "button",
      class: connected ? "btn" : "link",
      text: connected ? "Add search" : CONNECT_HINT,
      disabled: !!state.editing || state.configError,
      "data-focus": "add"
    });
    button.addEventListener("click", addSearchFlow);
    return el("div", { class: "add-row" }, [button]);
  }

  function renderBanner() {
    var banner = $("banner");
    if (!sampleName) {
      banner.hidden = true;
      banner.textContent = "";
      return;
    }
    banner.hidden = false;
    banner.textContent = "";
    banner.appendChild(el("span", {}, [el("b", { text: "Sample" }), sampleName, " · changes stay on this page"]));
    banner.appendChild(el("a", { href: window.location.pathname, text: "Hide sample" }));
  }

  function renderNotes() {
    var notes = $("notes");
    notes.textContent = "";
    if (state.notice) {
      var isError = state.notice.kind === "error";
      var noteEl = el("div", { class: "note" + (isError ? " error" : ""), role: isError ? "alert" : "status" }, [
        el("span", { text: state.notice.text })
      ]);
      var dismiss = el("button", { type: "button", class: "link", text: "Dismiss", "data-focus": "dismiss" });
      dismiss.addEventListener("click", function () {
        state.notice = null;
        renderApp();
      });
      noteEl.appendChild(dismiss);
      notes.appendChild(noteEl);
    }
    if (state.busy) notes.appendChild(el("p", { class: "note", role: "status", text: "Saving…" }));
    if (state.error || state.configError) {
      var message = state.error && state.configError
        ? "Couldn't read the scan or the config. Try again in a moment."
        : state.error
          ? "Couldn't read the latest scan. Try again in a moment."
          : "Couldn't read config.json. Try again in a moment.";
      var failed = el("div", { class: "note", role: "alert" }, [el("span", { text: message })]);
      var retry = el("button", { type: "button", class: "link", text: "Try again" });
      retry.addEventListener("click", load);
      failed.appendChild(retry);
      notes.appendChild(failed);
    }
    if (state.unavailable) {
      const status = "Latest scan unavailable. " + (state.latest
        ? "Showing the last successful prices from " + state.latest.scanned_at + "."
        : "Awaiting a successful scan.");
      notes.appendChild(el("p", { class: "note error", role: "alert", text: status }));
    }
    if (state.historyFailed) notes.appendChild(el("p", { class: "note", text: "Price history didn't load." }));
    var p = state.pending;
    if (p && p.scope === "config") notes.appendChild(el("p", { class: "note", role: "status", text: pendingText(p) }));
  }

  function renderApp() {
    renderedDay = todayIso(nowMs());
    disconnectObservers();
    ghSave.disabled = state.busy;
    ghDisconnect.disabled = state.busy;
    gear.classList.toggle("has-slug", !!state.slug);
    var focusKey = document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute("data-focus") : null;
    renderBanner();
    renderNotes();
    var app = $("app");
    app.textContent = "";
    app.setAttribute("aria-busy", state.loading || state.busy ? "true" : "false");

    if (state.loading) {
      app.appendChild(skeleton());
    } else {
      app.appendChild(trackedSection(sampleName ? null : renderedDay));
      const visible = state.creating ? insertSearch(state.config, state.creating) : state.config;
      var rows = effectiveConfig(visible).searches.map(function (cfg) {
        return { cfg: cfg, live: state.latest ? findById(state.latest.searches, cfg.id) : null };
      });
      if (!rows.length) {
        if (!state.latest && !state.error) app.appendChild(emptyCard("No scans yet", "Prices appear here after the first scan."));
        else app.appendChild(emptyCard("No searches", "Add a search to start watching prices."));
      } else if (rows.length > 2) {
        var current = rows[0];
        if (state.active) {
          rows.forEach(function (row) { if (row.cfg.id === state.active) current = row; });
        }
        var picker = el("select", {
          "aria-label": "Choose a search",
          "data-focus": "search-picker",
          disabled: !!state.editing || state.busy
        });
        picker.addEventListener("change", function () {
          state.active = picker.value;
          renderApp();
        });
        var seg = el("div", { class: "seg search-tabs", role: "group", "aria-label": "Searches" });
        rows.forEach(function (row) {
          var tabName = searchName(row.cfg, row.live, scanDay()).name;
          picker.appendChild(el("option", { value: row.cfg.id, selected: row === current, text: tabName }));
          var tab = el("button", {
            type: "button",
            disabled: !!state.editing && row !== current,
            "aria-pressed": row === current ? "true" : "false",
            text: tabName,
            "data-tip": tabName,
            "data-focus": "tab|" + row.cfg.id
          });
          tab.addEventListener("click", function () {
            state.active = row.cfg.id;
            renderApp();
          });
          seg.appendChild(tab);
        });
        if (rows.length <= 6) app.appendChild(seg);
        app.appendChild(el("label", { class: "search-picker" }, [
          el("span", { text: "Search " + (rows.indexOf(current) + 1) + " of " + rows.length }),
          picker
        ]));
        app.appendChild(searchPanel(current));
      } else {
        rows.forEach(function (row) { app.appendChild(searchPanel(row)); });
      }
      app.appendChild(addRow());
    }
    updatePill();
    if (focusKey) {
      var target = findByAttr("data-focus", focusKey);
      if (target) target.focus({ preventScroll: true });
    }
  }

  const { load, runEdit, refresh } = createSync({
    window, state, sampleName, renderApp, apiReady, markTokenInvalid, requireConnected
  });
  const { disconnectObservers, trackedSection, searchMeta, pendingLine, scanCard, kpiRow, staysCard, heatCard } = createResults({
    CONNECT_HINT, state, nowMs, el, svgEl, findByAttr, isConnected: canEdit, requireConnected, guard,
    showTip, hideTip, renderApp, window, document, runEdit, navigator
  });
  const comparePanel = createComparison({ state, el });
  const editorPanel = createEditor({
    state, nowMs, scanDay, el, closeEditor, saveEditor, renderApp, runEdit
  });
  state.slug = readSlug();
  state.token = (function () {
    var v = storeGet(TOKEN_KEY);
    return isFineGrainedToken(v) ? v : "";
  })();
  state.repo = (function () {
    var v = storeGet(REPO_KEY);
    return isValidRepo(v) ? v : repoFromLocation(window.location.hostname, window.location.pathname);
  })();
  window.setInterval(function () {
    if (!sampleName && renderedDay !== todayIso(nowMs())) renderApp();
    else updatePill();
    const stale = state.latest && freshness(state.latest.scanned_at, nowMs()).stale;
    if (!document.hidden && !state.pending && (stale || state.unavailable)) refresh();
  }, 60000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && !sampleName && renderedDay !== todayIso(nowMs())) renderApp();
    if (!document.hidden) return refresh();
  });
  return { state, ready: load(), load, refresh };
}

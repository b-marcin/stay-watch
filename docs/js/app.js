import {
  DASH, isNumber, isoOffsetMinutes, formatDayMonthTime, freshness, summarize
} from "./domain.js";
import {
  clone, findById, todayIso, scanDayOf, searchName, emptyConfig, alertSummary, effectiveConfig,
  newSearchId, defaultSearch
} from "./config.js";
import {
  draftFromSearch, checkDraft, applyDraft
} from "./draft.js";
import {
  isValidRepo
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
import { createSettings } from "./settings.js";
import { createTooltip } from "./tooltip.js";

export function mount(window) {
  const {document, navigator} = window;
  var SVG_NS = "http://www.w3.org/2000/svg";
  var CONNECT_HINT = "Connect GitHub to edit";
  var params = new URLSearchParams(window.location.search);
  var sampleName = params.get("sample");
  if (sampleName !== null && !/^[a-z0-9-]{1,40}$/.test(sampleName)) sampleName = null;
  var nowParam = params.get("now");
  var renderedDay;
  var activeBeforeAdd;
  var editorTrigger;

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
    fromApi: false,
    revision: null,
    committed: null,
    head: null,
    open: {},
    stayView: new Map(),
    openTrip: {},
    compare: new Map(),
    pick: new Map(),
    editing: null,
    refreshAfterEdit: false,
    draft: null,
    confirmDelete: null,
    busy: false,
    notice: null,
    pending: null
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

  /* API reads run only while connected to a valid repo, not in sample mode, and not after GitHub rejected the token. */
  function apiReady() {
    return !sampleName && !!state.token && isValidRepo(state.repo) && !state.tokenInvalid;
  }

  function reloadConnection(keepSelection = false, verifiedFiles) {
    if (sampleName) {
      renderApp();
      return;
    }
    endEdit();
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
    // Connecting to this same public dashboard can keep the selected IDs, never the prices.
    if (!keepSelection) {
      state.active = null;
      state.pick.clear();
    }
    state.open = {};
    state.openTrip = {};
    state.stayView.clear();
    state.compare.clear();
    state.notice = null;
    state.latest = null;
    return load({verifiedFiles});
  }

  /* Edit controls: when GitHub is not connected, the click opens the settings popover instead. */
  function canEdit() {
    return !!sampleName || apiReady();
  }

  function requireConnected(trigger) {
    if (state.busy || state.loading) return false;
    if (canEdit()) return true;
    openPop("github", trigger);
    return false;
  }

  function guard(fn) {
    return function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      if (!requireConnected(event?.currentTarget)) return;
      fn(event);
    };
  }

  /* Pill */
  function updatePill() {
    var pill = $("fresh");
    if (state.loading || state.busy) {
      pill.hidden = false;
      pill.className = "pill";
      pill.removeAttribute("data-tip");
      $("freshText").textContent = state.busy ? "Saving…" : "Loading…";
      return;
    }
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

  /* focusKey is the editor control that takes focus: the From date unless the caller names another. */
  function openEditor(id, focusKey) {
    if (state.busy || (state.editing && state.editing !== id)) return;
    var search = state.creating || findById(state.config.searches, id);
    if (!search) return;
    editorTrigger = state.creating ? "add" : (focusKey === "ed|under" ? "alert|" : "edit|") + id;
    state.active = id;
    state.editing = id;
    state.draft = draftFromSearch(search, state.config.defaults);
    state.confirmDelete = null;
    renderApp();
    var first = findByAttr("data-focus", focusKey || "ed|from");
    if (first) first.focus();
  }

  function endEdit() {
    state.refreshAfterEdit = false;
    state.creating = null;
    state.editing = null;
    state.draft = null;
    state.confirmDelete = null;
  }

  function closeEditor() {
    if (state.busy) return;
    const reload = state.refreshAfterEdit;
    if (state.creating) state.active = activeBeforeAdd;
    if (state.notice?.draft) state.notice = null;
    endEdit();
    renderApp();
    findByAttr("data-focus", editorTrigger)?.focus();
    if (reload) return refresh();
  }

  function saveEditor() {
    var d = state.draft;
    var id = state.editing;
    if (!d || !id) return;
    var check = checkDraft(d, todayIso(nowMs()), !!state.creating);
    if (!check.valid) {
      renderApp();
      return;
    }
    var snapshot = clone(d);
    const creating = state.creating;
    return runEdit("search|" + id, function (c) {
      return applyDraft(c, id, snapshot, creating, todayIso(nowMs()));
    }, creating ? "Add search" : "Edit search", endEdit).then(function () {
      if (!state.editing) findByAttr("data-focus", creating ? "edit|" + id : editorTrigger)?.focus();
    });
  }

  function addSearchFlow(event) {
    if (!requireConnected(event.currentTarget) || state.editing) return;
    const id = newSearchId();
    activeBeforeAdd = state.active;
    state.creating = defaultSearch(state.config, id, todayIso(nowMs()));
    openEditor(id);
  }

  /* addHere: with one or two searches, Add search sits in the first one's header. */
  function searchPanel(row, addHere) {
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
      text: editing ? "Cancel edit" : "Edit",
      disabled: state.editing && !editing,
      "aria-expanded": editing ? "true" : "false",
      "data-focus": "edit|" + cfg.id
    });
    editButton.addEventListener("click", function () {
      if (!requireConnected()) return;
      if (state.editing === cfg.id) return closeEditor();
      openEditor(cfg.id);
    });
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
    section.appendChild(el("div", { class: "search-head" }, [
      el("h2", { text: name }),
      searchMeta(cfg, naming.custom),
      el("div", { class: "alert-summary" }, [
        el("p", { class: "alert-sum", text: alertSummary(cfg.alert) }),
        canEdit() ? alertButton : null
      ]),
      el("div", { class: "search-actions" }, [canEdit() ? editButton : null, addHere ? addButton() : null])
    ]));
    var status = pendingLine("search|" + cfg.id);
    if (status) section.appendChild(status);
    if (editing && state.draft) section.appendChild(editorPanel(cfg));
    if (live && Array.isArray(live.stays)) {
      var summary = summarize(live);
      section.appendChild(boardPanel(live, summary));
      const comparison = comparePanel(live);
      if (comparison) section.appendChild(comparison);
      if (live.stays.length) section.appendChild(staysCard(live, summary));
    } else {
      section.appendChild(scanCard());
    }
    return section;
  }

  function emptyCard(title, body) {
    return el("section", { class: "card empty" }, [
      el("h2", { text: title }),
      body ? el("p", { text: body }) : null
    ]);
  }

  function addButton() {
    var connected = canEdit();
    var button = el("button", {
      type: "button",
      class: connected ? "btn add" : "link setup-edit",
      text: connected ? "Add search" : state.tokenInvalid ? "Reconnect GitHub" : CONNECT_HINT,
      "aria-haspopup": connected ? null : "dialog",
      "aria-controls": connected ? null : "pop",
      disabled: connected && (!!state.editing || state.configError),
      "data-focus": "add"
    });
    button.addEventListener("click", addSearchFlow);
    return button;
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
    if (state.busy) notes.appendChild(el("p", { class: "sr-only", role: "status", text: "Saving…" }));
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
      const last = state.latest && Date.parse(state.latest.scanned_at);
      const status = "Latest scan unavailable. " + (state.latest
        ? "Showing the last successful prices from " + formatDayMonthTime(last, isoOffsetMinutes(state.latest.scanned_at)) + "."
        : "Awaiting a successful scan.");
      notes.appendChild(el("p", { class: "note error", role: "alert", text: status }));
    }
    if (state.historyFailed) notes.appendChild(el("p", { class: "note", text: "Price history didn't load." }));
    var p = state.pending;
    if (p && p.scope === "config") notes.appendChild(el("p", { class: "note", role: "status", text: pendingText(p) }));
  }

  function renderApp() {
    renderedDay = todayIso(nowMs());
    hideTip();
    disconnectObservers();
    syncControls();
    var focusKey = document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute("data-focus") : null;
    renderBanner();
    renderNotes();
    var app = $("app");
    // A tracking save rebuilds the list, including any space reserved by
    // its filters. Keep the visible part of the page through that rebuild
    // so the browser cannot clamp the scroll offset under the pointer.
    if (state.busy && !state.editing && window.scrollY > 0) {
      const rect = app.getBoundingClientRect();
      app.style.minHeight = Math.min(rect.height, window.innerHeight - rect.top) + "px";
    } else if (state.loading || state.editing) {
      app.style.minHeight = "";
    }
    app.textContent = "";
    app.setAttribute("aria-busy", state.loading || state.busy ? "true" : "false");

    app.inert = state.loading;
    if (state.loading && !state.latest && !state.error) {
      updatePill();
      return;
    }
    if (state.creating) {
      app.appendChild(el("section", { class: "search new-search", "aria-labelledby": "newSearchTitle" }, [
        el("h2", { id: "newSearchTitle", text: "New search" }),
        editorPanel(state.creating)
      ]));
    } else {
      // The list can grow after a network round trip. Keep its entry point
      // above the searches, and insert the variable-length rows below them.
      const config = effectiveConfig(state.config);
      app.appendChild(el("a", { class: "trips-link", href: "#trackedHead" }, [
        "Tracked trips", el("span", { text: config.tracked.length })
      ]));
      var rows = config.searches.map(function (cfg) {
        return { cfg: cfg, live: state.latest ? findById(state.latest.searches, cfg.id) : null };
      });
      if (!rows.length) {
        if (!state.latest && !state.error) app.appendChild(emptyCard("No scans yet", "Prices appear here after the first scan."));
        else app.appendChild(emptyCard("No searches", "Add a search to start watching prices."));
        app.appendChild(el("div", { class: "add-row" }, [addButton()]));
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
          app.style.minHeight = "";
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
            app.style.minHeight = "";
            state.active = row.cfg.id;
            renderApp();
          });
          seg.appendChild(tab);
        });
        app.appendChild(el("div", { class: "search-nav" }, [
          rows.length <= 6 ? seg : null,
          el("label", { class: "search-picker" }, [
            el("span", { text: "Search " + (rows.indexOf(current) + 1) + " of " + rows.length }),
            picker
          ]),
          addButton()
        ]));
        app.appendChild(searchPanel(current));
      } else {
        rows.forEach(function (row, i) { app.appendChild(searchPanel(row, i === 0)); });
      }
      app.appendChild(trackedSection(sampleName ? null : renderedDay));
    }
    updatePill();
    if (focusKey) {
      var target = findByAttr("data-focus", focusKey);
      if (target) target.focus({ preventScroll: true });
    }
  }

  const { showTip, hideTip } = createTooltip(window);
  const { openPop, markTokenInvalid, restore, syncControls } = createSettings({
    window, state, sampleName, hideTip, renderApp, reloadConnection, findByAttr,
    load: options => load(options), refresh: () => refresh()
  });
  const { load, runEdit, refresh } = createSync({
    window, state, sampleName, renderApp, apiReady, markTokenInvalid, requireConnected
  });
  const { comparePanel, nearbyPanel, openPair } = createComparison({ state, el, renderApp, findByAttr });
  const { disconnectObservers, trackedSection, searchMeta, pendingLine, scanCard, staysCard, boardPanel } = createResults({
    CONNECT_HINT, state, sampleName, nowMs, el, svgEl, findByAttr, isConnected: canEdit, requireConnected, guard, openPop,
    showTip, hideTip, renderApp, window, document, runEdit, navigator, nearbyPanel, openPair
  });
  const editorPanel = createEditor({
    state, nowMs, scanDay, el, endEdit, closeEditor, saveEditor, renderApp, runEdit, findByAttr
  });
  restore();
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

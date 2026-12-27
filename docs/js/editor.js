import {
  WEEKDAY_NAME
} from "./domain.js";
import {
  DAY_TOKENS, DAY_SHORT, MAX_DROP_PCT, sameJson, findById, todayIso, countLabel, derivedName,
  staysToCheck, orderDays, effectiveConfig, removeSearch
} from "./config.js";
import {
  MAX_PLN, MAX_TOP, checkDraft
} from "./draft.js";

export function createEditor({
  state, nowMs, scanDay, el, endEdit, closeEditor, saveEditor, renderApp, runEdit
}) {
  function setErr(node, message) {
    node.textContent = message || "";
  }

  function nightsHint(tokens) {
    if (!tokens.length) return "Any check-in day";
    var names = tokens.map(function (tok) { return WEEKDAY_NAME[DAY_TOKENS.indexOf(tok)]; });
    var last = names.pop();
    return "Every stay includes " + (names.length ? names.join(", ") + " and " + last + " nights" : last + " night");
  }

  /* The inline editor. Typing updates the draft and the checks in place; structural changes re-render the app. */
  function editorPanel(cfg) {
    var d = state.draft;
    var today = todayIso(nowMs());
    var form = el("form", { class: "editor", novalidate: "", "aria-label": "Edit search" });
    var preview = el("p", { class: "preview", "aria-live": "polite" });
    var fromErr = el("p", { class: "field-err", id: "edFromErr" });
    var toErr = el("p", { class: "field-err", id: "edToErr" });
    var topErr = el("p", { class: "field-err", id: "edTopErr" });
    var saveBtn = el("button", { type: "submit", class: "btn primary", text: "Save", "data-focus": "ed|save", disabled: state.busy });
    var fromInput;
    var toInput;
    var nameInput;
    var ad = d.alert;
    var alertBlock = el("div", { class: "alert-block", role: "group", "aria-labelledby": "edAlertHead" });
    var alertUnderErr = el("p", { class: "field-err", id: "edAlertUnderErr" });
    var alertAgainErr = el("p", { class: "field-err", id: "edAlertAgainErr" });
    var alertDropErr = el("p", { class: "field-err", id: "edAlertDropErr" });
    var underInput;
    var againInput;
    var recentBox;
    var discountBox;
    var dropBox;
    var dropInput;

    function refresh() {
      var now = todayIso(nowMs());
      var check = checkDraft(d, now);
      setErr(fromErr, check.errors.from);
      setErr(toErr, check.errors.to);
      setErr(topErr, check.errors.top);
      fromInput.setAttribute("aria-invalid", check.errors.from ? "true" : "false");
      toInput.setAttribute("aria-invalid", check.errors.to ? "true" : "false");
      var active = ad.under.trim() !== "";
      setErr(alertUnderErr, check.errors.alertUnder);
      setErr(alertAgainErr, check.errors.alertAgain);
      setErr(alertDropErr, check.errors.alertDrop);
      underInput.setAttribute("aria-invalid", check.errors.alertUnder ? "true" : "false");
      againInput.setAttribute("aria-invalid", check.errors.alertAgain ? "true" : "false");
      dropInput.setAttribute("aria-invalid", check.errors.alertDrop ? "true" : "false");
      alertBlock.classList.toggle("inactive", !active);
      againInput.disabled = !active;
      recentBox.disabled = !active;
      discountBox.disabled = !active;
      dropBox.disabled = !active;
      dropInput.disabled = !active || !ad.dropOn;
      nameInput.placeholder = derivedName(d.from, d.to, scanDay()) || "From the dates";
      if (check.errors.from || check.errors.to) {
        preview.textContent = "";
      } else {
        preview.textContent = countLabel(staysToCheck(d.from, d.to, d.nights, d.mustInclude, now));
      }
      saveBtn.disabled = !check.valid || state.busy;
    }

    nameInput = el("input", {
      type: "text",
      name: "name",
      maxlength: "60",
      autocomplete: "off",
      spellcheck: "false",
      "data-focus": "ed|name",
      "aria-label": "Name"
    });
    nameInput.value = d.name;
    nameInput.addEventListener("input", function () { d.name = nameInput.value; });

    function dateInput(key, label, errNode) {
      var input = el("input", { type: "date", name: key, min: today, "data-focus": "ed|" + key, "aria-label": label });
      input.value = d[key];
      function changed() {
        d[key] = input.value;
        refresh();
      }
      input.addEventListener("input", changed);
      input.addEventListener("change", changed);
      return input;
    }
    fromInput = dateInput("from", "From", fromErr);
    toInput = dateInput("to", "To", toErr);

    function stepper(label, key, min, max) {
      var output = el("output", { "aria-label": label, text: String(d[key]) });
      var fewer = el("button", { type: "button", class: "step-btn", "aria-label": "Fewer " + label.toLowerCase(), text: "−", "data-focus": "ed|" + key + "|-" });
      var more = el("button", { type: "button", class: "step-btn", "aria-label": "More " + label.toLowerCase(), text: "+", "data-focus": "ed|" + key + "|+" });
      function sync() {
        output.textContent = String(d[key]);
        fewer.disabled = d[key] <= min;
        more.disabled = d[key] >= max;
      }
      fewer.addEventListener("click", function () {
        if (d[key] > min) { d[key] -= 1; sync(); refresh(); }
      });
      more.addEventListener("click", function () {
        if (d[key] < max) { d[key] += 1; sync(); refresh(); }
      });
      fewer.disabled = d[key] <= min;
      more.disabled = d[key] >= max;
      return el("div", { class: "field" }, [
        el("span", { class: "field-label", text: label }),
        el("div", { class: "step-row" }, [fewer, output, more])
      ]);
    }

    var daysHint = el("p", { class: "field-hint", id: "edDaysHint", text: nightsHint(d.mustInclude) });
    var days = el("div", { class: "days", role: "group", "aria-label": "Required nights", "aria-describedby": "edDaysHint" });
    DAY_TOKENS.forEach(function (tok, i) {
      var button = el("button", {
        type: "button",
        "aria-pressed": d.mustInclude.indexOf(tok) >= 0 ? "true" : "false",
        "aria-label": WEEKDAY_NAME[i],
        text: DAY_SHORT[i],
        "data-focus": "ed|day|" + tok
      });
      button.addEventListener("click", function () {
        var list = d.mustInclude.slice();
        var at = list.indexOf(tok);
        if (at >= 0) list.splice(at, 1);
        else list.push(tok);
        d.mustInclude = orderDays(list);
        button.setAttribute("aria-pressed", d.mustInclude.indexOf(tok) >= 0 ? "true" : "false");
        daysHint.textContent = nightsHint(d.mustInclude);
        refresh();
      });
      days.appendChild(button);
    });

    var topWrap = el("div", { class: "field" });
    var topSeg = el("div", { class: "seg mini", role: "group", "aria-label": "Stays to list" });
    var topAll = el("button", { type: "button", "aria-pressed": d.topAll ? "true" : "false", text: "All", "data-focus": "ed|top|all" });
    var topCount = el("button", { type: "button", "aria-pressed": d.topAll ? "false" : "true", text: "Top", "data-focus": "ed|top|count" });
    topAll.addEventListener("click", function () { d.topAll = true; renderApp(); });
    topCount.addEventListener("click", function () { d.topAll = false; renderApp(); });
    topSeg.appendChild(topAll);
    topSeg.appendChild(topCount);
    topWrap.appendChild(el("span", { class: "field-label", text: "Stays to list" }));
    var topRow = el("div", { class: "top-row" }, [topSeg]);
    topWrap.appendChild(topRow);
    if (!d.topAll) {
      var topInput = el("input", { type: "number", name: "top", inputmode: "numeric", min: "1", step: "1", max: String(MAX_TOP), "aria-label": "Stays to list, number", "data-focus": "ed|top|value" });
      topInput.value = d.top;
      topInput.addEventListener("input", function () { d.top = topInput.value; refresh(); });
      topRow.appendChild(topInput);
      topWrap.appendChild(el("p", { class: "field-hint", text: "Highlighted stays are listed too" }));
    }
    topWrap.appendChild(topErr);

    /* The one alert block: price, the again-limit, then the optional filters. Typing updates the draft in place. */
    function numberInput(name, label, value, min, max, focus, onInput) {
      var input = el("input", {
        type: "number",
        name: name,
        inputmode: "numeric",
        min: String(min),
        step: "1",
        max: String(max),
        "aria-label": label,
        "data-focus": focus
      });
      input.value = value;
      input.addEventListener("input", function () { onInput(input.value); refresh(); });
      return input;
    }

    function checkBox(name, checked, focus, onChange) {
      var box = el("input", { type: "checkbox", name: name, "data-focus": focus });
      box.checked = checked;
      box.addEventListener("change", function () { onChange(box.checked); refresh(); });
      return box;
    }

    function amountLine(text, input, unit) {
      return el("label", { class: "alert-line" }, [
        el("span", { class: "alert-text", text: text }),
        el("span", { class: "val" }, [input, el("span", { class: "suffix", text: unit })])
      ]);
    }

    function checkLine(box, text) {
      return el("label", { class: "check" }, [box, el("span", { text: text })]);
    }

    underInput = numberInput("alert-under", "Email me when a stay costs under, zł", ad.under, 1, MAX_PLN, "ed|under", function (v) {
      ad.under = v;
      // Number inputs also return an empty string for incomplete numbers.
      d.invalidUnder = !!underInput.validity?.badInput;
    });
    againInput = numberInput("alert-again", "Email again only if at least this much cheaper, zł", ad.again, 0, MAX_PLN, "ed|again", function (v) { ad.again = v; });
    recentBox = checkBox("alert-recent-low", ad.recentLow, "ed|recent", function (on) { ad.recentLow = on; });
    discountBox = checkBox("alert-discounted", ad.discounted, "ed|discounted", function (on) { ad.discounted = on; });
    dropBox = checkBox("alert-drop", ad.dropOn, "ed|drop-on", function (on) { ad.dropOn = on; });
    dropInput = numberInput("alert-drop-pct", "Minimum drop since the last scan, %", ad.dropPct, 1, MAX_DROP_PCT, "ed|drop", function (v) { ad.dropPct = v; });

    alertBlock.appendChild(el("h3", { class: "ed-title", id: "edAlertHead", text: "When to email" }));
    alertBlock.appendChild(amountLine("Email me when a stay costs under", underInput, "zł"));
    alertBlock.appendChild(alertUnderErr);
    alertBlock.appendChild(amountLine("Email the same stay again only if it's at least", againInput, "zł cheaper"));
    alertBlock.appendChild(alertAgainErr);
    alertBlock.appendChild(el("div", { class: "alert-only" }, [
      el("span", { class: "alert-text", text: "Only if also:" }),
      checkLine(recentBox, "Cheaper than the hotel's 30-day low"),
      checkLine(discountBox, "Discounted"),
      el("div", { class: "check-row" }, [
        el("label", { class: "check" }, [dropBox, el("span", { text: "Dropped at least" })]),
        dropInput,
        el("span", { class: "suffix", text: "% since the last scan" })
      ]),
      alertDropErr
    ]));

    var cancel = el("button", { type: "button", class: "btn", text: "Cancel", "data-focus": "ed|cancel" });
    cancel.addEventListener("click", closeEditor);
    var actions;
    if (state.confirmDelete === cfg.id) {
      var confirmDelete = el("button", { type: "button", class: "btn danger", text: "Delete", "data-focus": "ed|delete-yes" });
      confirmDelete.addEventListener("click", function () {
        return runEdit("config", function (c) {
          const fresh = findById(effectiveConfig(c).searches, cfg.id);
          if (!sameJson(cfg, fresh)) throw new Error("Search changed. Reload before deleting it.");
          return removeSearch(c, cfg.id);
        }, "Delete search", endEdit);
      });
      var keep = el("button", { type: "button", class: "btn", text: "Keep", "data-focus": "ed|keep" });
      keep.addEventListener("click", function () {
        state.confirmDelete = null;
        renderApp();
      });
      actions = el("div", { class: "ed-actions" }, [
        el("div", { class: "confirm", role: "group", "aria-label": "Confirm delete" }, [el("span", { text: "Delete this search?" }), confirmDelete, keep]),
        preview,
        cancel,
        saveBtn
      ]);
    } else {
      var deleteBtn = el("button", { type: "button", class: "btn danger", text: "Delete search", "data-focus": "ed|delete" });
      deleteBtn.addEventListener("click", function () {
        state.confirmDelete = cfg.id;
        renderApp();
      });
      actions = el("div", { class: "ed-actions" }, [state.creating ? null : deleteBtn, preview, cancel, saveBtn]);
    }

    form.appendChild(el("div", { class: "ed-groups" }, [
      el("div", { class: "ed-group", role: "group", "aria-labelledby": "edWhatHead" }, [
        el("h3", { class: "ed-title", id: "edWhatHead", text: "What to watch" }),
        el("div", { class: "ed-grid" }, [
          el("div", { class: "field" }, [el("span", { class: "field-label", text: "From" }), fromInput, fromErr]),
          el("div", { class: "field" }, [el("span", { class: "field-label", text: "To" }), toInput, toErr]),
          stepper("Nights", "nights", 1, 14),
          stepper("Adults", "adults", 1, 6),
          el("div", { class: "field f-wide" }, [el("span", { class: "field-label", text: "Required nights" }), days, daysHint]),
          topWrap,
          el("div", { class: "field" }, [el("span", { class: "field-label", text: "Name (optional)" }), nameInput])
        ])
      ]),
      alertBlock
    ]));
    form.appendChild(actions);

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      return saveEditor();
    });
    refresh();
    if (state.busy) {
      for (const control of form.querySelectorAll("input, button, select")) control.disabled = true;
    }
    return form;
  }

  return editorPanel;
}

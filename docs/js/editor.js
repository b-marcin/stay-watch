import {
  WEEKDAY_NAME
} from "./domain.js";
import {
  DAY_TOKENS, DAY_SHORT, MAX_DROP_PCT, sameJson, findById, todayIso, countLabel, derivedName,
  orderDays, effectiveConfig, removeSearch
} from "./config.js";
import {
  MAX_PLN, MAX_TOP, checkDraft
} from "./draft.js";

export function createEditor({
  state, nowMs, scanDay, el, endEdit, closeEditor, saveEditor, renderApp, runEdit, findByAttr
}) {
  function showError(input, node, message) {
    if (node.textContent !== (message || "")) node.textContent = message || "";
    input.setAttribute("aria-invalid", message ? "true" : "false");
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
    var form = el("form", { class: "editor", novalidate: "", "aria-label": state.creating ? "New search" : "Edit search" });
    var preview = el("p", { class: "preview", "aria-live": "polite" });
    var fromErr = el("p", { class: "field-err", id: "edFromErr" });
    var toErr = el("p", { class: "field-err", id: "edToErr" });
    var daysErr = el("p", { class: "field-err", id: "edDaysErr", "aria-live": "polite" });
    var topErr = el("p", { class: "field-err", id: "edTopErr" });
    var saveBtn = el("button", { type: "submit", class: "btn primary", text: state.busy ? "Saving…" : "Save search", "data-focus": "ed|save", disabled: state.busy });
    var fromInput;
    var toInput;
    var nameInput;
    var ad = d.alert;
    var alertBlock = el("div", { class: "alert-block", role: "group", "aria-labelledby": "edAlertHead" });
    var alertOptions = el("div", { class: "alert-options" });
    var alertHint = el("p", { class: "field-hint", id: "edAlertHint", "aria-live": "polite" });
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
      var check = checkDraft(d, now, !!state.creating);
      showError(fromInput, fromErr, check.errors.from);
      showError(toInput, toErr, check.errors.to);
      showError(days, daysErr, check.errors.days);
      if (topInput) showError(topInput, topErr, check.errors.top);
      var active = ad.under.trim() !== "" && !check.errors.alertUnder;
      showError(underInput, alertUnderErr, check.errors.alertUnder);
      showError(againInput, alertAgainErr, check.errors.alertAgain);
      showError(dropInput, alertDropErr, check.errors.alertDrop);
      // Editing the price can pass through an empty or invalid value on
      // every keystroke. Keep the criteria in place and disable their inputs.
      alertOptions.setAttribute("aria-disabled", String(!active));
      const hint = check.errors.alertUnder ? "" : active ? "Clear the limit to turn off emails."
        : d.original.alert.under ? "Saving will remove this email alert." : "Leave blank to watch prices without email.";
      if (alertHint.textContent !== hint) alertHint.textContent = hint;
      againInput.disabled = !active;
      recentBox.disabled = !active;
      discountBox.disabled = !active;
      dropBox.disabled = !active;
      dropInput.disabled = !active || !ad.dropOn;
      nameInput.placeholder = derivedName(d.from, d.to, scanDay()) || "From the dates";
      const summary = check.count === null ? "Check the dates" : countLabel(check.count);
      if (preview.textContent !== summary) preview.textContent = summary;
      saveBtn.disabled = !check.valid || state.busy;
    }

    nameInput = el("input", {
      type: "text",
      id: "edName",
      name: "name",
      maxlength: "60",
      autocomplete: "off",
      spellcheck: "false",
      "data-focus": "ed|name"
    });
    nameInput.value = d.name;
    nameInput.addEventListener("input", function () { d.name = nameInput.value; });

    function dateInput(key, id) {
      var input = el("input", { type: "date", id, name: key, min: today, "data-focus": "ed|" + key, "aria-describedby": id + "Err" });
      input.value = d[key];
      function changed() {
        d[key] = input.value;
        refresh();
      }
      input.addEventListener("input", changed);
      input.addEventListener("change", changed);
      return input;
    }
    fromInput = dateInput("from", "edFrom");
    toInput = dateInput("to", "edTo");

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
    var days = el("div", { class: "days", role: "group", "aria-label": "Required nights", "aria-describedby": "edDaysHint edDaysErr" });
    DAY_TOKENS.forEach(function (tok, i) {
      var button = el("button", {
        type: "button",
        "aria-pressed": d.mustInclude.indexOf(tok) >= 0 ? "true" : "false",
        "aria-description": WEEKDAY_NAME[i],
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

    var topWrap = el("div", { class: "field ed-limit" });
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
      var topInput = el("input", { type: "number", name: "top", inputmode: "numeric", min: "1", step: "1", max: String(MAX_TOP), "aria-label": "Stays to list, number", "aria-describedby": "edTopErr", "data-focus": "ed|top|value" });
      topInput.value = d.top;
      topInput.addEventListener("input", function () { d.top = topInput.value; refresh(); });
      topRow.appendChild(topInput);
    }
    topWrap.appendChild(topErr);
    topWrap.appendChild(el("p", { class: "field-hint", text: d.topAll ? "Every stay will be listed" : "You can still view every stay" }));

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

    underInput = numberInput("alert-under", "Stay total under, zł", ad.under, 1, MAX_PLN, "ed|under", function (v) {
      ad.under = v;
      // Number inputs also return an empty string for incomplete numbers.
      d.invalidUnder = !!underInput.validity?.badInput;
    });
    againInput = numberInput("alert-again", "Email again after a drop of at least, zł", ad.again, 0, MAX_PLN, "ed|again", function (v) { ad.again = v; });
    recentBox = checkBox("alert-recent-low", ad.recentLow, "ed|recent", function (on) { ad.recentLow = on; });
    discountBox = checkBox("alert-discounted", ad.discounted, "ed|discounted", function (on) { ad.discounted = on; });
    dropBox = checkBox("alert-drop", ad.dropOn, "ed|drop-on", function (on) { ad.dropOn = on; });
    dropInput = numberInput("alert-drop-pct", "Minimum drop since the last scan, %", ad.dropPct, 1, MAX_DROP_PCT, "ed|drop", function (v) { ad.dropPct = v; });

    underInput.setAttribute("aria-describedby", "edAlertUnderErr edAlertHint");
    againInput.setAttribute("aria-describedby", "edAlertAgainErr edAgainHint");
    dropInput.setAttribute("aria-describedby", "edAlertDropErr");
    alertBlock.appendChild(el("h3", { class: "ed-title", id: "edAlertHead", text: "Email alerts (optional)" }));
    alertBlock.appendChild(amountLine("Stay total under", underInput, "zł"));
    alertBlock.appendChild(alertUnderErr);
    alertBlock.appendChild(alertHint);
    alertOptions.appendChild(amountLine("Email again after a drop of at least", againInput, "zł"));
    alertOptions.appendChild(alertAgainErr);
    alertOptions.appendChild(el("p", { class: "field-hint", id: "edAgainHint", text: "For the same stay, enter 0 for any lower price." }));
    alertOptions.appendChild(el("div", { class: "alert-only" }, [
      el("span", { class: "alert-text", text: "Additional requirements" }),
      checkLine(recentBox, "Cheaper than the hotel's 30-day low"),
      checkLine(discountBox, "Discounted"),
      el("div", { class: "check-row" }, [
        el("label", { class: "check" }, [dropBox, el("span", { text: "Dropped at least" })]),
        dropInput,
        el("span", { class: "suffix", text: "% since the last scan" })
      ]),
      alertDropErr
    ]));
    alertBlock.appendChild(alertOptions);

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
        findByAttr("data-focus", "ed|delete")?.focus({preventScroll: true});
      });
      actions = el("div", { class: "ed-actions" }, [
        el("div", { class: "confirm", role: "group", "aria-label": "Confirm delete" }, [el("span", { text: "Delete this search?" }), keep, confirmDelete])
      ]);
    } else {
      var deleteBtn = el("button", { type: "button", class: "btn danger", text: "Delete search", "data-focus": "ed|delete" });
      deleteBtn.addEventListener("click", function () {
        state.confirmDelete = cfg.id;
        renderApp();
        findByAttr("data-focus", "ed|keep")?.focus({preventScroll: true});
      });
      actions = el("div", { class: "ed-actions" }, [state.creating ? null : deleteBtn, preview, cancel, saveBtn]);
    }

    form.appendChild(el("div", { class: "ed-groups" }, [
      el("div", { class: "ed-group", role: "group", "aria-labelledby": "edWhatHead" }, [
        el("h3", { class: "ed-title", id: "edWhatHead", text: "What to watch" }),
        el("div", { class: "ed-grid" }, [
          el("div", { class: "field ed-date" }, [el("label", { class: "field-label", for: "edFrom", text: "Earliest check-in" }), fromInput, fromErr]),
          el("div", { class: "field ed-date" }, [el("label", { class: "field-label", for: "edTo", text: "Latest check-out" }), toInput, toErr]),
          stepper("Nights", "nights", 1, 14),
          stepper("Adults", "adults", 1, 6),
          el("div", { class: "field f-wide" }, [el("span", { class: "field-label", text: "Required nights" }), days, daysHint, daysErr]),
          topWrap,
          el("div", { class: "field ed-name" }, [el("label", { class: "field-label", for: "edName", text: "Name (optional)" }), nameInput])
        ])
      ]),
      alertBlock
    ]));
    form.appendChild(actions);

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (state.confirmDelete === cfg.id) return;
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

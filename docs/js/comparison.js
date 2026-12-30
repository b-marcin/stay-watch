import { formatPln, formatStay, isPriced, orderStays } from "./domain.js";
import { nightsText, adultsText, nightsBetween } from "./config.js";

export const terms = [
  ["Room", "room_name"], ["Meals", "meal_plan"], ["Offer", "offer_name"], ["Cancellation", "cancel"]
];

// The scanner's wording for details it could not read. Both sides check tests/fixtures/unavailable-terms.json.
// "other (code 176)" is a real meal plan, and "Room 456" still identifies the room.
const unavailable = {
  meal_plan: ["other", "other (code None)"], cancel: ["cancellation terms unavailable"]
};

export function term(stay, key) {
  const text = typeof stay[key] === "string" ? stay[key].trim() : "";
  return unavailable[key]?.includes(text) ? "" : text;
}

// Terms that differ, and terms either stay does not list. Unlisted terms never count as equal.
function compareTerms(a, b) {
  const different = [], unknown = [];
  for (const [label, key] of terms) {
    const left = term(a, key), right = term(b, key);
    if (!left || !right) unknown.push(label);
    else if (left !== right) different.push(label);
  }
  return { different, unknown };
}

// Compare priced dates in one search, including those outside Top N. The scan holds only each date's
// cheapest offer, so a matching offer that costs more than another on its date is not seen here.
// Return every date tied for the cheapest total at the same distance. Farther dates must beat that total.
export function nearbySavings(reference, stays) {
  if (!isPriced(reference)) return null;
  if (compareTerms(reference, reference).unknown.length) return { reason: "missing", choices: [] };
  const nearby = [];
  for (const stay of stays) {
    if (!isPriced(stay)) continue;
    const shift = nightsBetween(reference.check_in, stay.check_in);
    if (!shift || Math.abs(shift) > 7) continue;
    const { different, unknown } = compareTerms(reference, stay);
    if (different.length || unknown.length) continue;
    nearby.push({ stay, shift, saving: reference.price - stay.price });
  }
  if (!nearby.length) return { reason: "no match", choices: [] };
  nearby.sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift) || b.saving - a.saving || a.shift - b.shift);
  const choices = [];
  let saving = 0, distance = 0;
  for (const option of nearby) {
    const days = Math.abs(option.shift);
    if (option.saving < saving || (option.saving === saving && days !== distance)) continue;
    choices.push(option);
    saving = option.saving;
    distance = days;
  }
  return { reason: choices.length ? null : "no lower", choices };
}

function comparisonContext(search) {
  return JSON.stringify([search.history_key, search.adults, search.nights, search.window_start, search.window_end]);
}

// Priced stays by date key, cheapest first. validSnapshot has already checked every stay.
export function pricedByDate(stays) {
  return new Map(orderStays(stays).filter(isPriced).map(stay => [stay.key, stay]));
}

// Select by date, never rank. A fresh scan may change prices, availability and order.
export function compareDates(stays, selected) {
  if (stays.size < 2) return null;
  const options = [...stays.values()];
  const valid = selected && selected[0] !== selected[1] && stays.has(selected[0]) && stays.has(selected[1]);
  const pair = valid ? selected.map(key => stays.get(key)) : options.slice(0, 2);
  return { pair, options, ...compareTerms(pair[0], pair[1]), delta: pair[1].price - pair[0].price, reset: !!selected && !valid };
}

function dateLabel(stay) {
  const label = formatStay(stay.check_in, stay.check_out);
  const from = stay.check_in.slice(0, 4), to = stay.check_out.slice(0, 4);
  return label + " " + (from === to ? from : from + "/" + to.slice(2));
}

const emptyNotes = {
  "missing": "Some terms of this stay aren't listed, so nearby prices can't be compared.",
  "no match": "No matching terms within 7 days. Only each date's cheapest offer in this scan is checked.",
  "no lower": "No lower total with the same listed terms within 7 days. Only each date's cheapest offer in this scan is checked."
};

export function createComparison({ state, el, renderApp, findByAttr }) {
  function openPair(search, a, b) {
    state.compare.set(search.id, { context: comparisonContext(search), keys: [a.key, b.key], open: true });
    renderApp();
    const field = findByAttr("data-focus", "compare|" + search.id + "|B");
    if (!field) return; // Midnight can leave fewer than two dates before the next timed refresh.
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: "center" });
  }

  function nearbyRow(search, stay, { stay: other, shift, saving }) {
    const days = Math.abs(shift);
    const delta = days + (days === 1 ? " day" : " days") + (shift < 0 ? " earlier" : " later");
    const action = el("button", {
      type: "button", class: "link", text: "Compare", "aria-label": "Compare " + dateLabel(other) + ", " + delta,
      "data-focus": "nearby|" + search.id + "|" + stay.key + "|" + other.key
    });
    action.addEventListener("click", function () { openPair(search, stay, other); });
    return el("div", { class: "nearby-row" }, [
      el("div", {}, [el("span", { text: formatStay(other.check_in, other.check_out) }), el("small", { text: delta })]),
      el("div", {}, [el("strong", { text: "Save " + formatPln(saving) }), el("small", { text: formatPln(other.price) + " total" })]),
      action
    ]);
  }

  // Each side follows the same rule on its own, so a cheaper earlier date never hides a later one.
  function nearbyGroup(search, stay, side, stays) {
    const { choices } = nearbySavings(stay, stays);
    return el("div", { class: "nearby-group", role: "group", "aria-label": side + " dates" }, [
      el("strong", { text: side }),
      ...(choices.length ? choices.map(option => nearbyRow(search, stay, option)) : [el("p", { text: "No lower total found." })])
    ]);
  }

  // Cheaper dates near an open stay, or why there are none.
  function nearbyPanel(search, stay) {
    const plan = search.stays.length < 2 ? null : nearbySavings(stay, search.stays);
    if (!plan) return null;
    if (plan.reason) return el("div", { class: "nearby" }, [el("p", { text: emptyNotes[plan.reason] })]);
    return el("div", { class: "nearby" }, [
      el("strong", { text: "Flexible on dates?" }),
      el("p", { text: "Same listed room, meals, offer and cancellation, up to 7 days either way. Only each date's cheapest offer in this scan is checked." }),
      nearbyGroup(search, stay, "Earlier", search.stays.filter(other => other.check_in < stay.check_in)),
      nearbyGroup(search, stay, "Later", search.stays.filter(other => other.check_in > stay.check_in))
    ]);
  }

  // One row per term. A shared value spans both stays. A missing one is never shown as shared.
  function termRow(result, [label, key]) {
    const values = result.pair.map(stay => term(stay, key));
    const head = el("th", { scope: "row", text: label });
    if (values[0] && values[0] === values[1]) {
      return el("tr", {}, [head, el("td", { colspan: "2" }, [
        el("span", { text: values[0] }), el("span", { class: "same", text: "Same" })
      ])]);
    }
    const different = result.different.includes(label);
    return el("tr", { class: different ? "differs" : "" }, [head, ...values.map(value => el("td", {}, [
      value ? el(different ? "strong" : "span", { text: value }) : el("span", { class: "missing", text: "Not listed" })
    ]))]);
  }

  function comparePanel(search) {
    const context = comparisonContext(search);
    const prior = state.compare.get(search.id);
    const selection = prior && prior.context === context ? prior : { context, open: false };
    const stays = pricedByDate(search.stays);
    const first = compareDates(stays, selection.keys);
    if (!first) return null;
    state.compare.set(search.id, selection);
    const prefix = "compare|" + search.id + "|";
    const panel = el("details", { class: "card compare", open: selection.open });
    panel.appendChild(el("summary", { "data-focus": prefix + "summary", text: "Compare dates" }, [
      el("span", { text: first.options.length + " priced stays · " + nightsText(search.nights) + " · " + adultsText(search.adults) })
    ]));

    function build() {
      const row = el("div", { class: "comparison-pair" });
      const status = el("div", { class: "comparison-result", role: "status", "aria-atomic": "true" });
      const table = el("table", { class: "comparison-table", "aria-label": "Price and terms of both stays" });
      const choices = [];
      const reset = el("button", { class: "link", type: "button", text: "Use two cheapest", "data-focus": prefix + "reset" });
      function viewStay(stay, index) {
        const label = "View stay " + "AB"[index];
        const button = el("button", { type: "button", class: "btn", text: label,
          "aria-label": label + ", " + dateLabel(stay), "data-focus": prefix + "view-" + "AB"[index] });
        button.addEventListener("click", function () {
          state.pick.set(search.id, stay.key);
          renderApp();
          // A check-in can expire between scans. Never jump to a different stay.
          const title = findByAttr("data-focus", "pick-title|" + search.id + "|" + stay.key);
          if (!title) return;
          title.focus({ preventScroll: true });
          title.scrollIntoView({ block: "start" });
        });
        return el("td", {}, [button]);
      }
      function update(result) {
        result.pair.forEach((stay, i) => {
          const field = choices[i];
          field.value = stay.key;
          // The table shows the chosen total, so the closed field keeps its room for the full dates.
          first.options.forEach((choice, n) => {
            const option = field.children[n];
            option.disabled = choice === result.pair[1 - i];
            option.textContent = dateLabel(choice) + (choice === stay ? "" : " · " + formatPln(choice.price));
          });
        });
        table.textContent = "";
        table.appendChild(el("thead", {}, [el("tr", {}, [el("td"), ...result.pair.map((stay, i) =>
          el("th", { scope: "col" }, [
            el("span", { class: "side", text: "AB"[i] }),
            el("strong", { text: formatPln(stay.price) }),
            el("span", { class: "night", text: formatPln(stay.per_night) + " a night" })
          ]))])]));
        table.appendChild(el("tbody", {}, terms.map(entry => termRow(result, entry))));
        table.appendChild(el("tfoot", {}, [el("tr", {}, [el("td"), ...result.pair.map(viewStay)])]));
        status.textContent = "";
        if (result.reset) status.appendChild(el("p", { text: "A previous date is unavailable. Showing the two cheapest stays." }));
        const gap = result.delta === 0 ? "Both stays cost the same" :
          (result.delta > 0 ? "A" : "B") + " costs " + formatPln(Math.abs(result.delta)) + " less in total";
        status.appendChild(el("strong", { text: gap }));
        if (result.different.length) status.appendChild(el("p", { text: "Differences · " + result.different.join(", ") }));
        if (result.unknown.length) status.appendChild(el("p", { text: "Missing details · " + result.unknown.join(", ") }));
        if (!result.different.length && !result.unknown.length) status.appendChild(el("p", { text: "All listed terms are the same" }));
      }
      // Only the user replaces the chosen dates. A fallback pair is shown but never saved, so its warning
      // lasts through refreshes and the chosen dates return if they are priced again.
      function choose(keys) {
        const result = compareDates(stays, keys);
        selection.keys = result.pair.map(stay => stay.key);
        update(result);
      }
      ["A", "B"].forEach((name, i) => {
        const field = el("select", { "data-focus": prefix + name, "aria-label": "Stay " + name });
        first.options.forEach(stay => field.appendChild(el("option", { value: stay.key })));
        field.addEventListener("change", function () {
          choose(choices.map(choice => choice.value));
        });
        choices.push(field);
        row.appendChild(el("label", { class: "comparison-stay" }, [el("span", { class: "side", text: name }), field]));
      });
      reset.addEventListener("click", function () { choose(); });
      panel.appendChild(row);
      panel.appendChild(el("div", { class: "comparison-foot" }, [status, reset]));
      panel.appendChild(table);
      panel.appendChild(el("p", { class: "comparison-note", text: "Prices come from the displayed scan. Check availability and terms before booking." }));
      selection.keys ||= first.pair.map(stay => stay.key);
      update(first);
    }
    let built = selection.open;
    if (built) build();
    panel.addEventListener("toggle", function () {
      selection.open = panel.open;
      if (panel.open && !built) {
        build();
        built = true;
      }
    });
    return panel;
  }
  return { comparePanel, nearbyPanel, openPair };
}

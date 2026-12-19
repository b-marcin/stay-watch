import { formatPln, formatStay, isPriced, orderStays } from "./domain.js";
import { nightsText, adultsText } from "./config.js";

const terms = [
  ["Room", "room_name"], ["Meals", "meal_plan"], ["Offer", "offer_name"], ["Cancellation", "cancel"]
];

// The scanner's wording for details it could not read. Both sides check tests/fixtures/unavailable-terms.json.
// "other (code 176)" is a real meal plan, and "Room 456" still identifies the room.
const unavailable = {
  meal_plan: ["other", "other (code None)"], cancel: ["cancellation terms unavailable"]
};

function term(stay, key) {
  const text = typeof stay[key] === "string" ? stay[key].trim() : "";
  return unavailable[key]?.includes(text) ? "" : text;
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
  const different = [], unknown = [];
  for (const [label, key] of terms) {
    const a = term(pair[0], key), b = term(pair[1], key);
    if (!a || !b) unknown.push(label);
    else if (a !== b) different.push(label);
  }
  return { pair, options, different, unknown, delta: pair[1].price - pair[0].price, reset: !!selected && !valid };
}

function dateLabel(stay) {
  const label = formatStay(stay.check_in, stay.check_out);
  const from = stay.check_in.slice(0, 4), to = stay.check_out.slice(0, 4);
  return label + " " + (from === to ? from : from + "/" + to);
}

export function createComparison({ state, el }) {
  return function comparePanel(search) {
    const context = JSON.stringify([search.history_key, search.adults, search.nights, search.window_start, search.window_end]);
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
      const choices = [], bodies = [];
      const reset = el("button", { class: "link", type: "button", text: "Use two cheapest", "data-focus": prefix + "reset" });
      function update(result) {
        result.pair.forEach((stay, i) => {
          const field = choices[i];
          field.value = stay.key;
          for (const option of field.children) option.disabled = option.value === result.pair[1 - i].key;
          const body = bodies[i];
          body.textContent = "";
          body.appendChild(el("div", { class: "comparison-price" }, [
            el("strong", { text: formatPln(stay.price) }),
            el("span", { text: formatPln(stay.per_night) + " a night" })
          ]));
          for (const [label, key] of terms) {
            body.appendChild(el("div", { class: "comparison-term" }, [
              el("span", { text: label }),
              el(result.different.includes(label) ? "strong" : "span", { text: term(stay, key) || "Not listed" })
            ]));
          }
        });
        status.textContent = "";
        if (result.reset) status.appendChild(el("p", { text: "A previous date is unavailable. Showing the two cheapest stays." }));
        const gap = result.delta === 0 ? "Both stays cost the same" :
          (result.delta > 0 ? "A" : "B") + " costs " + formatPln(Math.abs(result.delta)) + " less in total";
        status.appendChild(el("strong", { text: gap }));
        if (result.different.length) status.appendChild(el("p", { text: "Differences · " + result.different.join(", ") }));
        if (result.unknown.length) status.appendChild(el("p", { text: "Missing details · " + result.unknown.join(", ") }));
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
        first.options.forEach(stay => field.appendChild(el("option", { value: stay.key, text: dateLabel(stay) })));
        field.addEventListener("change", function () {
          choose(choices.map(choice => choice.value));
        });
        const body = el("div");
        choices.push(field);
        bodies.push(body);
        row.appendChild(el("div", { class: "comparison-stay" }, [
          el("label", {}, [el("span", { text: name }), field]), body
        ]));
      });
      reset.addEventListener("click", function () { choose(); });
      panel.appendChild(row);
      panel.appendChild(el("div", { class: "comparison-foot" }, [status, reset]));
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
  };
}

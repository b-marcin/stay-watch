const test = require('node:test');
const assert = require('node:assert/strict');
const { compareDates, pricedByDate, nearbySavings } = require('../docs/js/comparison.js');
const { validSnapshot } = require('../docs/js/snapshot.js');
const { page, fixture, original, revision } = require('./dashboard-harness.cjs');
const unavailable = require('./fixtures/unavailable-terms.json');

function stay(day, price, extra = {}) {
  const check_in = '2026-12-' + day, check_out = '2026-12-' + (day + 2);
  return { key: check_in + '_' + check_out, check_in, check_out, price, per_night: Math.floor(price / 2),
    nights: 2, sold_out: false, alert_match: false, room_name: 'Standard', meal_plan: 'Breakfast',
    offer_name: 'Basic', cancel: 'Non-refundable', ...extra };
}

function compare(stays, pair) {
  return compareDates(pricedByDate(stays), pair);
}

test('one week either way, same known terms only, each extra shift must beat a smaller one', () => {
  const ref = stay(19, 110000);
  const rows = [
    ref, stay(11, 100), stay(12, 81000), stay(13, 93000), stay(14, 89000), stay(16, 89000),
    stay(17, 95000), stay(18, 99000), stay(20, 99000), stay(21, 95001), stay(22, 400, {sold_out: true}),
    stay(23, 50, {cancel: 'Other'}), stay(24, 200, {offer_name: ''}), stay(25, 300, {meal_plan: 'other'}),
    stay(27, 1),
  ];
  const result = nearbySavings(ref, Object.freeze(rows));
  assert.deepEqual(result.choices.map(row => [row.shift, row.saving]), [[-1, 11000], [1, 11000], [-2, 15000], [-3, 21000], [-7, 29000]]);
  for (const prop of ['cancel', 'meal_plan', 'room_name', 'offer_name']) {
    const change = {[prop]: 'Different'};
    assert.equal(nearbySavings(ref, [stay(18, 1, change)]).reason, 'no match');
    assert.equal(nearbySavings({...ref, [prop]: null}, rows).reason, 'missing');
  }
  assert.equal(nearbySavings({...ref, sold_out: true}, rows), null);
  assert.deepEqual(nearbySavings(ref, [stay(20, 110000)]), {reason: 'no lower', choices: []});
});

test('each suggested date is cheapest for some permitted shift, across different input orders', () => {
  for (let seed = 0; seed < 180; seed++) {
    const ref = stay(18, 90000);
    const rows = Array.from({length: 15}, (_, i) => stay(11 + i, 89500 + ((i + seed) * (i + 11) % 12) * 100));
    if (seed % 2) rows.reverse();
    const result = nearbySavings(ref, rows).choices;
    for (let d = 1; d <= 7; d++) {
      const prices = rows.filter(r => r.key !== ref.key && Math.abs(Number(r.check_in.slice(-2)) - 18) <= d).map(r => r.price);
      assert.equal(Math.min(ref.price, ...result.filter(row => Math.abs(row.shift) <= d).map(row => row.stay.price)),
        Math.min(ref.price, ...prices));
    }
  }
});

test('a suggestion opens the exact pair, and changing prices recomputes savings without editing watches', async () => {
  const rows = [stay(11, 90000), stay(12, 94000), stay(13, 97000), stay(14, 99000)];
  const repo = published(rows);
  const before = structuredClone(repo.config);
  const app = page(repo.network);
  await app.ready;
  row(app, rows[1]).dispatch();
  const target = 'nearby|s|' + rows[1].key + '|' + rows[0].key;
  app.field(target).dispatch();
  assert.deepEqual(shown(app), [rows[1].key, rows[0].key]);
  assert.match(status(app), /B costs 40\szł less/);
  rows[0].price = 96000;
  rows[0].per_night = 48000;
  await app.refresh();
  assert.equal(app.fields(target).length, 0);
  assert.deepEqual(shown(app), [rows[1].key, rows[0].key]);
  assert.deepEqual(repo.config, before);
});

test('an open stay explains why there is no saving, without claiming more than the scan holds', async () => {
  const unlisted = { meal_plan: unavailable.meal_plan[0] };
  for (const [reference, price, nearby, text] of [
    [unlisted, 70000, {}, "Some terms of this stay aren't listed, so nearby prices can't be compared."],
    [{}, 70000, { room_name: 'Budget' }, "No matching terms within 7 days. Only each date's cheapest offer in this scan is checked."],
    [{}, 110000, {}, "No lower total with the same listed terms within 7 days. Only each date's cheapest offer in this scan is checked."],
  ]) {
    const rows = [stay(11, 100000, reference), stay(12, price, nearby)];
    const app = page(published(rows).network);
    await app.ready;
    row(app, rows[0]).dispatch();
    assert.equal(panel(app).textContent.trim(), text);
  }
});

test('terms the scanner could not read never produce a suggestion', () => {
  for (const [key, texts] of Object.entries(unavailable)) {
    for (const text of texts) {
      const blank = { [key]: text };
      for (const [a, b, reason] of [[blank, {}, 'missing'], [{}, blank, 'no match'], [blank, blank, 'missing']]) {
        const reference = stay(18, 90000, a);
        assert.deepEqual(nearbySavings(reference, [reference, stay(19, 80000, b)]), { reason, choices: [] }, text);
      }
    }
  }
  const coded = { meal_plan: 'other (code 176)' };
  assert.equal(nearbySavings(stay(18, 90000, coded), [stay(19, 80000, coded)]).choices.length, 1);
});

test('a calendar date hidden by Top N opens its row, and Compare moves focus to the hidden alternative', async () => {
  const rows = [stay(11, 50000, { room_name: 'Budget' }), stay(12, 90000), stay(13, 99000), stay(14, 120000)];
  const repo = published(rows, 1);
  const app = page(repo.network);
  await app.ready;
  const before = effects(app, repo);
  assert.equal(row(app, rows[1]), undefined);
  assert.equal(row(app, rows[2]), undefined);
  app.nodes().find(node => node.attrs['data-heat'] === 's|' + rows[2].key).dispatch();
  const history = app.field('history|s|' + rows[2].key);
  assert.equal(history.textContent, 'History & nearby dates');
  history.dispatch();
  assert.ok(row(app, rows[2]));
  assert.equal(app.fields(nearbyKey(rows[2], rows[1])).length, 1);
  const compareButton = app.field(nearbyKey(rows[2], rows[1]));
  assert.match(compareButton.attrs['aria-label'], /^Compare .*2026, 1 day earlier$/);
  compareButton.dispatch();
  assert.deepEqual(shown(app), [rows[2].key, rows[1].key]);
  assert.equal(app.document.activeElement, app.field('compare|s|B'));
  assert.deepEqual(effects(app, repo), before);
});

test('a suggested date that sells out is withdrawn, and its open pair says so', async () => {
  const rows = [stay(11, 90000), stay(12, 94000), stay(13, 97000)];
  const repo = published(rows);
  const app = page(repo.network);
  await app.ready;
  const before = effects(app, repo);
  row(app, rows[1]).dispatch();
  app.field(nearbyKey(rows[1], rows[0])).dispatch();
  repo.snapshot.searches[0].stays = rows.with(0, stay(11, null, { sold_out: true, per_night: null }));
  await app.refresh();
  assert.equal(app.fields(nearbyKey(rows[1], rows[0])).length, 0);
  assert.match(panel(app).textContent, /No lower total/);
  assert.match(status(app), /A previous date is unavailable/);
  assert.deepEqual(effects(app, repo), before);
});

test('Compare is harmless when midnight has just removed the open stay', async t => {
  const rows = [stay(11, 94000), stay(12, 90000)];
  const repo = published(rows);
  repo.snapshot.scanned_at = '2026-12-11T22:00:00+01:00';
  let now = Date.parse('2026-12-11T22:59:30Z');
  t.mock.method(Date, 'now', () => now);
  const app = page(repo.network, null, 'owner.github.io', '', '');
  await app.ready;
  row(app, rows[0]).dispatch();
  const action = app.field(nearbyKey(rows[0], rows[1]));
  now += 60_000;
  action.dispatch();
  assert.equal(row(app, rows[0]), undefined);
  assert.equal(app.fields('compare|s|B').length, 0);
});

test('opening a stay in another search leaves the chosen pair alone', async () => {
  const rows = [stay(11, 90000), stay(12, 94000), stay(13, 97000)];
  const repo = published(rows);
  repo.config.searches.push({ ...repo.config.searches[0], id: 't', adults: 3 });
  repo.snapshot.searches.push({ ...repo.snapshot.searches[0], id: 't', adults: 3, history_key: 'other' });
  repo.snapshot.config_revision = revision(repo.config);
  const app = page(repo.network);
  await app.ready;
  const before = effects(app, repo);
  row(app, rows[2]).dispatch();
  app.field(nearbyKey(rows[2], rows[1])).dispatch();
  row(app, rows[1], 't').dispatch();
  app.field(nearbyKey(rows[1], rows[0], 't')).dispatch();
  assert.deepEqual(shown(app), [rows[2].key, rows[1].key]);
  assert.deepEqual(shown(app, 't'), [rows[1].key, rows[0].key]);
  assert.deepEqual(effects(app, repo), before);
});

test('an open row is one full-width cell holding the chart and the nearby dates', async () => {
  const rows = [stay(11, 90000), stay(12, 94000)];
  const app = page(published(rows).network);
  await app.ready;
  row(app, rows[1]).dispatch();
  const detail = app.nodes().find(node => node.attrs['data-detail'] === 's|' + rows[1].key);
  const cells = [...detail.tree()].filter(node => node.attrs.role === 'cell');
  assert.equal(cells.length, 1);
  assert.equal(cells[0].attrs['aria-colspan'], '5');
  assert.deepEqual(cells[0].children.map(node => node.className), ['chart-box', 'nearby']);
});

const side = (app, name) => app.nodes().find(node => node.attrs.role === 'group' && node.attrs['aria-label'] === name);
const offered = node => [...node.tree()].flatMap(child => child.attrs['data-focus']?.split('|').at(-1) ?? []);

test('a cheaper earlier date does not hide a later saving', async () => {
  const rows = [stay(11, 80000), stay(12, 100000), stay(13, 120000), stay(14, 90000)];
  assert.deepEqual(nearbySavings(rows[1], rows).choices.map(choice => choice.stay), [rows[0]]);
  const app = page(published(rows).network);
  await app.ready;
  row(app, rows[1]).dispatch();
  assert.deepEqual(offered(side(app, 'Earlier dates')), [rows[0].key]);
  assert.deepEqual(offered(side(app, 'Later dates')), [rows[3].key]);
  assert.deepEqual(offered(panel(app)), [rows[0].key, rows[3].key]);
  app.field(nearbyKey(rows[1], rows[3])).dispatch();
  assert.deepEqual(shown(app), [rows[1].key, rows[3].key]);
  assert.equal(app.document.activeElement, app.field('compare|s|B'));
});

test('a side without savings says so', async () => {
  const rows = [stay(11, 100000), stay(12, 90000), stay(13, 110000)];
  const app = page(published(rows).network);
  await app.ready;
  for (const [reference, empty, saving] of [[rows[0], 'Earlier dates', 'Later dates'], [rows[2], 'Later dates', 'Earlier dates']]) {
    row(app, reference).dispatch();
    assert.match(side(app, empty).textContent, /No lower total found\./);
    assert.doesNotMatch(side(app, saving).textContent, /No lower total found/);
    row(app, reference).dispatch();
  }
});

test('each group matches an all-pairs check of its side and keeps every overall suggestion', async () => {
  for (let seed = 0; seed < 24; seed++) {
    const rows = Array.from({ length: 15 }, (_, i) => stay(11 + i, 80000 + ((i + seed) * (i + 7) % 13) * 1000));
    const reference = rows[7];
    const app = page(published(rows, null).network);
    await app.ready;
    row(app, reference).dispatch();
    const plan = nearbySavings(reference, rows);
    if (!plan.choices.length) {
      assert.equal(side(app, 'Earlier dates'), undefined);
      continue;
    }
    const distance = other => Math.abs(rows.indexOf(other) - 7);
    const expected = dates => dates.filter(a => a.price < reference.price && !dates.some(b =>
      distance(b) < distance(a) && b.price <= a.price)).sort((a, b) => distance(a) - distance(b)).map(other => other.key);
    const earlier = offered(side(app, 'Earlier dates')), later = offered(side(app, 'Later dates'));
    assert.deepEqual(earlier, expected(rows.slice(0, 7)));
    assert.deepEqual(later, expected(rows.slice(8)));
    assert.ok(plan.choices.every(choice => [...earlier, ...later].includes(choice.stay.key)));
  }
});

// A published scan of every two-night stay from 11 December, so the real snapshot checks run too.
function published(stays, top = 3) {
  const repo = fixture({ ...original, from: stays[0].check_in, to: stays.at(-1).check_out, must_include: [], top });
  const search = repo.snapshot.searches[0];
  Object.assign(search, { window_start: stays[0].check_in, window_end: stays.at(-1).check_out, stays, top });
  repo.snapshot.config_revision = revision(repo.config);
  return repo;
}

const shown = (app, id = 's') => ['A', 'B'].map(name => app.field('compare|' + id + '|' + name).value);
const row = (app, stay, id = 's') => app.nodes().find(node => node.attrs['data-row'] === id + '|' + stay.key);
const panel = app => app.nodes().find(node => node.className === 'nearby');
const nearbyKey = (from, to, id = 's') => ['nearby', id, from.key, to.key].join('|');
// Everything a comparison must not touch: tracking, alerts, saved files, the editor draft and browser storage.
const effects = (app, repo) => structuredClone({
  config: repo.config, shown: app.state.config, writes: repo.writes, draft: app.state.draft ?? null, local: app.local
});
const status = app => app.nodes().find(node => node.className === 'comparison-result').textContent;

function open(app) {
  const panel = app.nodes().find(node => node.tag === 'details');
  panel.open = true;
  panel.dispatch('toggle');
}

function select(app, name, key) {
  const field = app.field('compare|s|' + name);
  field.value = key;
  field.dispatch('change');
}

test('two distinct lowest totals win with date ties and sold-out rows excluded, regardless of top', () => {
  const early = stay(11, 90000), late = stay(18, 90000), peak = stay(23, 140000);
  const rows = Object.freeze([peak, stay(10, 0, { sold_out: true }), late, early, early]);
  const result = compare(rows);
  assert.deepEqual(result.options, [early, late, peak]);
  assert.deepEqual(result.pair, [early, late]);
  assert.equal(result.delta, 0);
  assert.deepEqual(result.different, []);
  assert.equal(result.reset, false);
});

test('compare the selected dates in their chosen order at one grosz precision', () => {
  const cheap = stay(11, 90100), dear = stay(18, 90101, { cancel: 'Refundable', room_name: 'Suite' });
  assert.equal(cheap.per_night, dear.per_night);
  const all = [stay(12, 0), cheap, dear];
  const result = compare(all, [dear.key, cheap.key]);
  assert.deepEqual(result.pair, [dear, cheap]);
  assert.equal(result.delta, -1);
  assert.deepEqual(result.different, ['Room', 'Cancellation']);
  assert.equal(compare(all, [cheap.key, dear.key]).delta, 1);
});

test('a later scan reprices the same dates or signals an explicit reset if a date disappears', () => {
  const cheap = stay(11, 80000), dear = stay(18, 93000), other = stay(20, 125000);
  const pair = [dear.key, cheap.key];
  const updated = compare([cheap, { ...dear, price: 79999 }, other], pair);
  assert.equal(updated.delta, 1);
  assert.equal(updated.reset, false);
  for (const selection of [pair, [other.key, other.key]]) {
    const changed = compare([cheap, { ...dear, sold_out: true }, other], selection);
    assert.deepEqual(changed.pair, [cheap, other]);
    assert.ok(changed.reset);
  }
  assert.equal(compare([cheap, { ...dear, sold_out: true }], pair), null);
});

test('never assume missing terms match', () => {
  const a = stay(12, 0, { offer_name: undefined, meal_plan: null }), b = stay(15, 14000, { meal_plan: '' });
  const result = compare([a, b]);
  assert.deepEqual(result.options, [a, b]);
  assert.deepEqual(result.unknown, ['Meals', 'Offer']);
  assert.deepEqual(result.different, []);
  assert.equal(compare([a, a]), null);
});

test('incompatible nights, malformed totals and invalid dates never reach the comparison', () => {
  const valid = extra => {
    const { snapshot } = published([stay(11, 90000), stay(12, 95000)]);
    snapshot.searches[0].window_end = '2026-12-31';
    snapshot.searches[0].stays.push(...extra);
    return validSnapshot(snapshot);
  };
  assert.equal(valid([stay(13, 0)]), true);
  for (const bad of [stay(18, -1), stay(20, NaN), stay(20, 100.5), stay(21, 5, { nights: 1, per_night: 5 }),
    stay(30, 200), stay(22, 200, { key: 'other' })]) assert.equal(valid([bad]), false, JSON.stringify(bad));
});

test('a detail the scanner could not read is missing, never equal or different', () => {
  for (const [key, label] of [['meal_plan', 'Meals'], ['cancel', 'Cancellation']]) {
    for (const text of unavailable[key]) {
      const blank = stay(11, 90000, { [key]: text });
      for (const other of [stay(18, 90001), stay(18, 90001, { [key]: text })]) {
        const result = compare([blank, other]);
        assert.deepEqual([result.unknown, result.different], [[label], []], text);
      }
    }
  }
  const known = compare([stay(11, 90000, { meal_plan: 'other (code 176)', cancel: 'free until 3 days before', room_name: 'Room 456' }),
    stay(18, 90001, { meal_plan: 'other (code 177)' })]);
  assert.deepEqual([known.unknown, known.different], [[], ['Room', 'Meals', 'Cancellation']]);
});

test('the panel names the cheaper stay, builds on demand and keeps the chosen dates', async () => {
  const rows = [stay(11, 90000, { cancel: unavailable.cancel[0] }), stay(12, 90001), stay(13, 95000), stay(14, 90000)];
  const app = page(published(rows).network);
  await app.ready;
  assert.equal(app.fields('compare|s|A').length, 0);
  open(app);
  assert.deepEqual(shown(app), [rows[0].key, rows[3].key]);
  assert.match(status(app), /Both stays cost the same.*Missing details · Cancellation/);
  assert.ok(app.nodes().some(node => node.textContent === 'Not listed'));
  select(app, 'B', rows[1].key);
  assert.match(status(app), /A costs 0,01\szł less/);
  select(app, 'A', rows[2].key);
  assert.match(status(app), /B costs 49,99\szł less/);
  await app.refresh();
  assert.deepEqual(shown(app), [rows[2].key, rows[1].key]);
  assert.doesNotMatch(status(app), /unavailable/);
});

test('a date lost at midnight stays disclosed until the user chooses again', async t => {
  const rows = [stay(11, 90000), stay(12, 95000), stay(13, 96000), stay(14, 97000)];
  const repo = published(rows);
  repo.snapshot.scanned_at = '2026-12-11T22:00:00+01:00';
  let now = Date.parse('2026-12-11T22:59:30Z');
  t.mock.method(Date, 'now', () => now);
  const lost = async () => {
    now = Date.parse('2026-12-11T22:59:30Z');
    const app = page(repo.network, null, 'owner.github.io', '', '');
    await app.ready;
    open(app);
    select(app, 'B', rows[3].key);
    now += 60_000;
    app.events.minute();
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(shown(app), [rows[1].key, rows[2].key]);
      assert.match(status(app), /previous date is unavailable/);
      await app.events.visibilitychange();
    }
    return app;
  };
  for (const act of [app => app.field('compare|s|reset').dispatch(), app => select(app, 'B', rows[3].key)]) {
    const app = await lost();
    act(app);
    const chosen = shown(app);
    assert.doesNotMatch(status(app), /unavailable/);
    await app.refresh();
    assert.deepEqual(shown(app), chosen);
    assert.doesNotMatch(status(app), /unavailable/);
  }
});

test('a chosen date returns once it is priced again', async () => {
  const rows = [stay(11, 90000), stay(12, 95000), stay(13, 96000), stay(14, 97000)];
  const repo = published(rows);
  const app = page(repo.network);
  await app.ready;
  open(app);
  select(app, 'B', rows[3].key);
  repo.snapshot.searches[0].stays = rows.with(3, stay(14, null, { sold_out: true, per_night: null, alert_match: false }));
  await app.refresh();
  assert.deepEqual(shown(app), [rows[0].key, rows[1].key]);
  assert.match(status(app), /previous date is unavailable/);
  repo.snapshot.searches[0].stays = rows;
  await app.refresh();
  assert.deepEqual(shown(app), [rows[0].key, rows[3].key]);
  assert.doesNotMatch(status(app), /unavailable/);
});

test('another repository with the same search starts its own comparison', async () => {
  const rows = [stay(11, 90000), stay(12, 95000), stay(13, 96000), stay(14, 97000)];
  const old = published(rows), next = published(rows.map((row, i) => stay(11 + i, 99000 - i * 1000)));
  const app = page((url, opts) => (url.includes('/owner/old/') ? old : next).network(url, opts),
    null, 'owner.github.io', 'owner/old');
  await app.ready;
  open(app);
  select(app, 'B', rows[3].key);
  app.get('repo').value = 'owner/new';
  await app.get('ghSave').dispatch();
  assert.equal(app.state.latest.searches[0].stays[0].price, 99000);
  assert.equal(app.fields('compare|s|A').length, 0);
  open(app);
  assert.deepEqual(shown(app), [rows[3].key, rows[2].key]);
  assert.doesNotMatch(status(app), /unavailable/);
});

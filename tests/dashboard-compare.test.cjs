const test = require('node:test');
const assert = require('node:assert/strict');
const { compareDates, pricedByDate } = require('../docs/js/comparison.js');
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

// A published scan of every two-night stay from 11 December, so the real snapshot checks run too.
function published(stays) {
  const repo = fixture({ ...original, from: stays[0].check_in, to: stays.at(-1).check_out, must_include: [] });
  const search = repo.snapshot.searches[0];
  Object.assign(search, { window_start: stays[0].check_in, window_end: stays.at(-1).check_out, stays });
  repo.snapshot.config_revision = revision(repo.config);
  return repo;
}

const shown = app => ['A', 'B'].map(name => app.field('compare|s|' + name).value);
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

const test = require('node:test');
const assert = require('node:assert/strict');
const { page, fixture, original, revision } = require('./dashboard-harness.cjs');
const { createBoard } = require('../docs/js/board.js');
const { summarize } = require('../docs/js/domain.js');

function stay(day, price, extra = {}) {
  const check_in = '2026-12-' + day, check_out = '2026-12-' + (day + 2);
  return { key: check_in + '_' + check_out, check_in, check_out, price, per_night: price === null ? null : Math.floor(price / 2),
    nights: 2, sold_out: price === null, alert_match: false, room_name: 'Standard', meal_plan: 'Breakfast',
    offer_name: 'Basic', cancel: 'Non-refundable', ...extra };
}

const week = () => [stay(11, 100000), stay(12, 90000), stay(13, 120000), stay(14, 110000)];

function published(stays, top = null) {
  const window = { from: stays[0].check_in, to: stays.at(-1).check_out };
  const repo = fixture({ ...original, ...window, must_include: [], top });
  Object.assign(repo.snapshot.searches[0], { window_start: window.from, window_end: window.to, stays, top });
  repo.snapshot.config_revision = revision(repo.config);
  return repo;
}

async function start(repo) {
  const app = page(repo.network);
  await app.ready;
  return app;
}

const labelled = (app, label) => app.nodes().find(node => node.attrs['aria-label'] === label);
const panel = app => labelled(app, 'Chosen stay').textContent;
const cell = (app, row, id = 's') => app.nodes().find(node => node.attrs['data-heat'] === id + '|' + row.key);
const pressed = app => app.nodes().filter(node => node.attrs['data-heat'] && node.attrs['aria-pressed'] === 'true')
  .map(node => node.attrs['data-heat']);
const details = app => app.nodes().filter(node => node.attrs['data-detail']).length;
const booking = app => app.nodes().filter(node => node.tag === 'a' && node.textContent === 'Book these dates');
const effects = (app, repo) => structuredClone({ config: repo.config, shown: app.state.config, writes: repo.writes, local: app.local });

test('the panel opens on the cheapest stay, and a calendar click only changes the shown stay', async () => {
  const rows = week(), repo = published(rows);
  const app = await start(repo);
  const before = effects(app, repo);
  assert.match(panel(app), /Cheapest of 4.*Sat\s12\sDec.*900\szł.*Lowest total in this search/);
  assert.deepEqual(pressed(app), ['s|' + rows[1].key]);
  const chosen = cell(app, rows[0]);
  chosen.dispatch();
  assert.match(panel(app), /Your pick.*Fri\s11\sDec.*1\s000\szł.*100\szł more than the cheapest/);
  assert.deepEqual(pressed(app), ['s|' + rows[0].key]);
  assert.equal(cell(app, rows[0]), chosen, 'the calendar is not rebuilt');
  assert.equal(details(app), 0);
  assert.ok(app.nodes().some(node => node.attrs.role === 'status' && /Fri\s11\sDec.*1\s000\szł, 100\szł more/.test(node.textContent)));
  assert.deepEqual(effects(app, repo), before);
});

test('a refresh keeps the pick at its new price, and Back to cheapest returns to the calendar', async () => {
  const rows = week(), repo = published(rows);
  const app = await start(repo);
  cell(app, rows[0]).dispatch();
  Object.assign(rows[0], { price: 95000, per_night: 47500 });
  await app.refresh();
  assert.match(panel(app), /Your pick.*950\szł.*50\szł more/);
  app.field('pick-back|s').dispatch();
  assert.match(panel(app), /Cheapest of 4.*900\szł/);
  assert.equal(app.document.activeElement, cell(app, rows[1]));
  assert.equal(app.state.pick.size, 0);
});

test('Back to cheapest and Clear pick bring the focused date into view, and choosing a date does not', async () => {
  for (const rows of [week(), [stay(11, null), stay(12, null), stay(13, null)]]) {
    const app = await start(published(rows));
    const scrolled = [];
    rows.forEach(row => { cell(app, row).scrollIntoView = options => scrolled.push([row.key, options.block]); });
    cell(app, rows[2]).dispatch();
    assert.deepEqual(scrolled, []);
    app.field('pick-back|s').dispatch();
    const target = rows[0].price === null ? rows[2] : rows[1];
    assert.equal(app.document.activeElement, cell(app, target));
    assert.deepEqual(scrolled, [[target.key, 'nearest']]);
  }
});

test('the calendar carries its colour key and makes room when a price rounds to five digits', async () => {
  for (const [price, long] of [[999949, false], [999950, true]]) {
    const app = await start(published([stay(11, price), stay(12, 90000), stay(13, 95000)]));
    const grid = app.nodes().find(node => node.className?.split(' ')[0] === 'cal');
    assert.equal(grid.className.split(' ').includes('long'), long);
    assert.match(grid.children.at(-1).className, /^legend/);
    assert.match(grid.children.at(-1).textContent, /Sold out$/);
  }
});

test('the history link takes an optional label for priced stays only', () => {
  class Node {
    constructor(attrs) { this.attrs = attrs; this.children = []; }
    set textContent(value) { this.children = []; }
    appendChild(child) { this.children.push(child); }
    addEventListener() {}
    *tree() { yield this; for (const child of this.children) if (child instanceof Node) yield* child.tree(); }
  }
  function el(tag, attrs, kids = []) {
    const node = new Node(attrs || {});
    kids.filter(Boolean).forEach(kid => node.appendChild(kid));
    return node;
  }
  const make = () => el('div');
  const label = (shown, options) => {
    const board = createBoard({ state: { pick: new Map([['s', shown.key]]) }, el, window: {}, kpi: make, bookAction: make,
      bookingSetup: make, trackButton: make, flagChips: make, starIcon: make, showHistory() {}, openPair() {}, ...options });
    const search = { id: 's', name: 'Test', adults: 2, stays: [shown] };
    return [...board(search, summarize(search)).tree()].find(node => node.attrs['data-focus']?.startsWith('history|')).attrs.text;
  };
  const historyLabel = 'History & nearby dates';
  assert.equal(label(stay(11, 90000)), 'Price history');
  assert.equal(label(stay(11, 90000), { historyLabel }), historyLabel);
  assert.equal(label(stay(11, null), { historyLabel }), 'Price history');
});

test('an equal total is not called more expensive', async () => {
  const rows = [stay(11, 90000), stay(12, 90000), stay(13, 95000)];
  const app = await start(published(rows));
  cell(app, rows[1]).dispatch();
  assert.match(panel(app), /Your pick.*Same total as the cheapest/);
});

test('a pick that sells out says so and offers no booking', async () => {
  const rows = week(), repo = published(rows);
  const app = await start(repo);
  cell(app, rows[0]).dispatch();
  assert.equal(booking(app).length, 2, 'the panel and its phone bar');
  repo.snapshot.searches[0].stays = rows.with(0, stay(11, null));
  await app.refresh();
  assert.match(panel(app), /Your pick.*Sold out/);
  assert.equal(booking(app).length, 0);
  assert.equal(app.fields('pick-compare|s').length, 0);
  assert.ok(app.field('pick-track|s|' + rows[0].key));
  assert.ok(app.field('history|s|' + rows[0].key));
});

test('a fully sold-out search still lets each date be opened', async () => {
  const rows = [stay(11, null), stay(12, null), stay(13, null)];
  const app = await start(published(rows));
  assert.match(panel(app), /Everything is sold out.*3 stays checked/);
  assert.deepEqual(pressed(app), []);
  cell(app, rows[1]).dispatch();
  assert.match(panel(app), /Your pick.*Sat\s12\sDec.*Sold out/);
  app.field('pick-back|s').dispatch();
  assert.match(panel(app), /Everything is sold out/);
});

test('a pick lost at midnight gives way to the cheapest stay', async t => {
  const rows = [stay(11, 100000), stay(12, 95000), stay(13, 90000), stay(14, 97000)];
  const repo = published(rows);
  repo.snapshot.scanned_at = '2026-12-11T22:00:00+01:00';
  let now = Date.parse('2026-12-11T22:59:30Z');
  t.mock.method(Date, 'now', () => now);
  const app = page(repo.network, null, 'owner.github.io', '', '');
  await app.ready;
  cell(app, rows[0]).dispatch();
  assert.match(panel(app), /Your pick/);
  now += 60_000;
  app.events.minute();
  assert.match(panel(app), /Cheapest of 3.*Sun\s13\sDec.*900\szł/);
});

test('another repository starts without the earlier pick', async () => {
  const rows = week(), old = published(rows), next = published(week());
  const app = page((url, opts) => (url.includes('/owner/old/') ? old : next).network(url, opts),
    null, 'owner.github.io', 'owner/old');
  await app.ready;
  cell(app, rows[0]).dispatch();
  app.get('repo').value = 'owner/new';
  await app.get('ghSave').dispatch();
  assert.match(panel(app), /Cheapest of 4/);
  assert.deepEqual(pressed(app), ['s|' + rows[1].key]);
});

test('Price history reveals a stay hidden by Top N and never closes an open row', async () => {
  const rows = week();
  const app = await start(published(rows, 1));
  const row = () => app.nodes().find(node => node.attrs['data-row'] === 's|' + rows[2].key);
  cell(app, rows[2]).dispatch();
  assert.equal(row(), undefined);
  for (let i = 0; i < 2; i++) {
    app.field('history|s|' + rows[2].key).dispatch();
    assert.ok(row());
    assert.equal(details(app), 1);
    assert.equal(app.document.activeElement, app.field('stay|s|' + rows[2].key));
  }
});

test('Compare with cheapest opens the pick as A and the cheapest as B without saving anything', async () => {
  const rows = week(), repo = published(rows);
  const app = await start(repo);
  const before = effects(app, repo);
  assert.equal(app.fields('pick-compare|s').length, 0);
  cell(app, rows[2]).dispatch();
  app.field('pick-compare|s').dispatch();
  assert.deepEqual(['A', 'B'].map(name => app.field('compare|s|' + name).value), [rows[2].key, rows[1].key]);
  assert.equal(app.document.activeElement, app.field('compare|s|B'));
  assert.match(app.nodes().find(node => node.className === 'comparison-result').textContent, /B costs 300\szł less/);
  assert.equal(app.nodes().filter(node => node.className === 'same').length, 4);
  assert.deepEqual(effects(app, repo), before);
});

function openCompare(app) {
  const compare = app.nodes().find(node => node.tag === 'details' && /^card compare/.test(node.className));
  compare.open = true;
  compare.dispatch('toggle');
}
const choices = (app, name) => app.field('compare|s|' + name).children.map(option => ({
  key: option.attrs.value, text: option.textContent.replace(/\s/g, ' '), disabled: option.disabled
}));

test('a chosen Compare date shows no price, and every other choice keeps its own total', async () => {
  const rows = week(), repo = published(rows);
  const app = await start(repo);
  const before = effects(app, repo);
  // In price order, as the fields list them.
  const label = {
    [rows[1].key]: ['Sat 12 Dec → Mon 14 Dec 2026', '900 zł'],
    [rows[0].key]: ['Fri 11 Dec → Sun 13 Dec 2026', '1 000 zł'],
    [rows[3].key]: ['Mon 14 Dec → Wed 16 Dec 2026', '1 100 zł'],
    [rows[2].key]: ['Sun 13 Dec → Tue 15 Dec 2026', '1 200 zł'],
  };
  const check = (a, b) => {
    for (const [name, own, other] of [['A', a, b], ['B', b, a]]) {
      assert.equal(app.field('compare|s|' + name).value, own.key);
      assert.deepEqual(choices(app, name), Object.entries(label).map(([key, [dates, price]]) => ({
        key, text: key === own.key ? dates : dates + ' · ' + price, disabled: key === other.key
      })), 'Stay ' + name);
    }
  };
  openCompare(app);
  check(rows[1], rows[0]);
  const field = app.field('compare|s|A');
  field.value = rows[2].key;
  field.dispatch('change');
  check(rows[2], rows[0]);
  app.field('compare|s|reset').dispatch();
  check(rows[1], rows[0]);
  assert.equal(app.field('compare|s|A'), field, 'the native field is not rebuilt');
  assert.deepEqual(effects(app, repo), before);
});

test('a stay across New Year shows both years in Compare', async () => {
  const newYear = { key: '2026-12-30_2027-01-01', check_out: '2027-01-01' };
  const app = await start(published([stay(29, 95000), stay(30, 90000, newYear)]));
  openCompare(app);
  assert.equal(choices(app, 'A')[0].text, 'Wed 30 Dec → Fri 1 Jan 2026/27');
  assert.equal(choices(app, 'B')[0].text, 'Wed 30 Dec → Fri 1 Jan 2026/27 · 900 zł');
  assert.equal(choices(app, 'B')[1].text, 'Tue 29 Dec → Thu 31 Dec 2026');
});

test('unknown terms read Not listed and are never marked the same', async () => {
  const blank = { cancel: 'cancellation terms unavailable', meal_plan: 'other' };
  const rows = [stay(11, 100000, blank), stay(12, 90000, blank), stay(13, 120000)];
  const app = await start(published(rows));
  assert.match(panel(app), /Meals Not listed.*Cancellation Not listed/);
  cell(app, rows[0]).dispatch();
  app.field('pick-compare|s').dispatch();
  assert.equal(app.nodes().filter(node => node.className === 'same').length, 2);
  assert.equal(app.nodes().filter(node => node.className === 'missing').length, 4);
});

test('the main action books with a slug, and copies dates without one', async () => {
  const rows = [...week(), stay(15, null)], app = await start(published(rows));
  cell(app, rows[2]).dispatch();
  assert.match(booking(app)[0].attrs.href, /\/example\/.*check-in=2026-12-13&check-out=2026-12-15&r1_adults=2/);
  assert.equal(app.fields('pick-slug|s').length, 0);
  app.get('slugClear').dispatch();
  assert.equal(booking(app).length, 0);
  assert.equal(app.field('pick-act|s').textContent, 'Copy dates');
  const setup = app.field('pick-slug|s');
  assert.equal(setup.textContent, 'Set up booking link');
  assert.equal(app.fields('pick-slug|s').length, 1, 'only the chosen stay offers setup');
  assert.ok(setup.parent === app.field('history|s|' + rows[2].key).parent);
  assert.ok(setup.parent === app.field('pick-compare|s').parent);
  assert.equal(app.field('pick-act|s').parent.className, 'pick-acts');
  cell(app, rows[4]).dispatch();
  assert.equal(app.fields('pick-slug|s').length, 0, 'sold out stays cannot be booked');
});

test('the required-nights hint follows the selection, and each edit control has its starting field', async () => {
  const app = await start(published(week()));
  app.field('edit|s').dispatch();
  assert.equal(app.document.activeElement, app.field('ed|from'));
  const hint = () => app.nodes().find(node => node.attrs.id === 'edDaysHint').textContent;
  assert.equal(hint(), 'Any check-in day');
  app.field('ed|day|sat').dispatch();
  assert.equal(hint(), 'Every stay includes Saturday night');
  app.field('ed|day|fri').dispatch();
  assert.equal(hint(), 'Every stay includes Friday and Saturday nights');
  app.field('ed|cancel').dispatch();
  app.field('alert|s').dispatch();
  assert.equal(app.document.activeElement, app.field('ed|under'));
});

test('two searches keep separate picks', async () => {
  const rows = week(), repo = published(rows);
  repo.config.searches.push({ ...repo.config.searches[0], id: 't', adults: 3 });
  repo.snapshot.searches.push({ ...repo.snapshot.searches[0], id: 't', adults: 3, history_key: 'other' });
  repo.snapshot.config_revision = revision(repo.config);
  const app = await start(repo);
  cell(app, rows[0]).dispatch();
  cell(app, rows[3], 't').dispatch();
  assert.deepEqual(pressed(app), ['s|' + rows[0].key, 't|' + rows[3].key]);
});

test('Add search exists exactly once for any number of searches', async () => {
  for (const count of [0, 1, 2, 5]) {
    const repo = published(week());
    repo.config.searches = Array.from({ length: count }, (_, i) => ({ ...repo.config.searches[0], id: 's' + i }));
    const app = await start(repo);
    assert.equal(app.fields('add').length, 1, count + ' searches');
  }
});

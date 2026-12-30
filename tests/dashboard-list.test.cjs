const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {page, fixture, original, revision} = require('./dashboard-harness.cjs');

const rows = app => app.nodes().filter(n => n.attrs['data-row']).map(n => n.attrs['data-row']);
const note = app => app.nodes().find(n => n.className === 'stay-count').textContent;
const pressed = app => app.nodes().find(n => n.className === 'seg stay-views').children
  .filter(n => n.attrs['aria-pressed'] === 'true').map(n => n.textContent);

async function sample(name) {
  const app = page(async file => new Response(fs.readFileSync(path.join(__dirname, '../docs', file))), name);
  await app.ready;
  return app;
}

test('Top N, alert matches and all stays use distinct counts and leave the watch alone', async () => {
  const app = await sample('live');
  const before = structuredClone({config: app.state.config, local: app.local});
  const id = 'winter-weekends';
  assert.deepEqual(pressed(app), ['Top 3']);
  assert.equal(rows(app).length, 3);
  assert.match(note(app), /7 below 1\s300\szł.*2 matching all filters/);
  const filter = app.field('matches|' + id);
  filter.focus();
  filter.dispatch();
  assert.equal(app.document.activeElement, app.field('matches|' + id));
  assert.deepEqual(pressed(app), ['Alert matches 2']);
  assert.deepEqual(rows(app), [id + '|2026-12-18_2026-12-20', id + '|2027-01-02_2027-01-04']);
  app.field('showall|' + id).dispatch();
  assert.deepEqual(pressed(app), ['All 26']);
  assert.match(note(app), /7 below/);
  assert.equal(rows(app).length, 26);
  assert.equal(app.nodes().filter(n => n.className?.startsWith('tr sold')).length, 2);
  app.field('showtop|' + id).dispatch();
  assert.equal(rows(app).length, 3);
  assert.deepEqual({config: app.state.config, local: app.local}, before);
});

test('zero matches explain why below-limit stays are missing and All keeps every highlight', async () => {
  const app = await sample('attention');
  assert.equal(rows(app).length, 3);
  app.field('matches|winter-weekends').dispatch();
  assert.deepEqual(pressed(app), ['Alert matches 0']);
  assert.deepEqual(rows(app), []);
  assert.match(note(app), /No stays meet all alert filters.*All/);
  assert.equal(app.nodes().find(n => n.className === 'stay-count').attrs.role, 'status');
  app.field('showall|winter-weekends').dispatch();
  assert.equal(rows(app).length, 14);
  assert.ok(app.nodes().some(n => n.className === 'chip rooms' && n.textContent === '2 left'));
});

test('history reveals a non-match in All and hiding an expanded row releases its chart', async () => {
  const app = await sample('live');
  const key = 'winter-weekends|2026-12-19_2026-12-21';
  app.field('matches|winter-weekends').dispatch();
  assert.ok(!rows(app).includes(key));
  app.field('history|' + key).dispatch();
  assert.deepEqual(pressed(app), ['All 26']);
  assert.equal(app.document.activeElement, app.field('stay|' + key));
  assert.equal(app.observers.size, 1);
  app.field('matches|winter-weekends').dispatch();
  assert.equal(app.observers.size, 0);
  app.field('showtop|winter-weekends').dispatch();
  assert.equal(app.field('stay|' + key).attrs['aria-expanded'], 'true');
  assert.equal(app.observers.size, 1);
});

test('single and sold-out scans do not add redundant controls or hide dates', async () => {
  for (const [name, count] of [['single', 1], ['soldout', 4]]) {
    const app = await sample(name);
    assert.equal(rows(app).length, count);
    assert.equal(app.nodes().some(n => n.className === 'seg stay-views'), false);
  }
});

test('switching searches keeps their choices separate and skips filters without an alert or limit', async () => {
  const app = await sample('many');
  app.field('showall|winter-weekends').dispatch();
  app.field('tab|late-december').dispatch();
  assert.deepEqual(pressed(app), ['Top 2']);
  app.field('tab|long-name').dispatch();
  assert.equal(app.nodes().some(n => n.className === 'seg stay-views'), false);
  assert.equal(rows(app).length, 3);
  app.field('tab|winter-weekends').dispatch();
  assert.deepEqual(pressed(app), ['All 5']);
});

function published(top) {
  const repo = fixture({...original, to: '2027-01-12', top, must_include: []});
  const search = repo.snapshot.searches[0];
  const first = search.stays[0];
  Object.assign(search, {window_end: repo.config.searches[0].to, top, stays: [
    first,
    {...first, check_in: '2027-01-09', check_out: '2027-01-11', key: '2027-01-09_2027-01-11',
      alert_match: false, price: 140000, per_night: 70000},
    {...first, check_in: '2027-01-10', check_out: '2027-01-12', key: '2027-01-10_2027-01-12',
      alert_match: false, sold_out: true, price: null, per_night: null}
  ]});
  repo.snapshot.config_revision = revision(repo.config);
  return repo;
}

test('an unrestricted search starts on All and a refresh recomputes the selected subset', async () => {
  const repo = published(null);
  const app = page(repo.network);
  await app.ready;
  assert.equal(app.fields('showtop|s').length, 0);
  assert.deepEqual(pressed(app), ['All 3']);
  app.field('matches|s').dispatch();
  assert.equal(rows(app).length, 1);
  repo.snapshot.searches[0].stays[0].alert_match = false;
  repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  await app.refresh();
  assert.deepEqual(pressed(app), ['Alert matches 0']);
  assert.equal(rows(app).length, 0);
  assert.deepEqual(repo.writes, []);
});

test('a different repository with the same search id starts on its own default list', async () => {
  const old = published(1), next = published(2);
  const app = page((url, opts) => (url.includes('/owner/old/') ? old : next).network(url, opts),
    null, 'owner.github.io', 'owner/old');
  await app.ready;
  app.field('showall|s').dispatch();
  assert.equal(rows(app).length, 3);
  app.get('repo').value = 'owner/new';
  await app.get('ghSave').dispatch();
  assert.deepEqual(pressed(app), ['Top 2']);
  assert.equal(rows(app).length, 2);
});

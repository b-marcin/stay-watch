const test = require('node:test');
const assert = require('node:assert/strict');
const {page, fixture, connected, response, key} = require('./dashboard-harness.cjs');

const controls = app => app.nodes().filter(n => n.attrs['data-focus']).map(n => n.attrs['data-focus']);

test('opening a stay without chart points renders the empty state immediately', async () => {
  const app = await connected();
  app.nodes().find(n => n.attrs['data-row'] === 's|' + key).dispatch();
  assert.match(app.get('app').textContent, /No prices recorded/);
  assert.equal(app.observers.size, 0);
});

test('a late history file reveals the exact dashboard that was reserved, without enabling early edits', async t => {
  const repo = fixture();
  const history = Promise.withResolvers();
  const app = page(async url => {
    if (url.endsWith('history.json')) return history.promise;
    return response(url.endsWith('config.json') ? repo.config : repo.snapshot);
  }, 'live');
  await t.waitFor(() => assert.ok(app.state.latest));
  const reserved = controls(app);
  assert.ok(reserved.includes('stay|s|' + key));
  assert.equal(app.get('app').inert, true);
  assert.equal(app.get('app').attrs['aria-busy'], 'true');
  assert.equal(app.get('freshText').textContent, 'Loading…');
  assert.equal(app.state.historyFailed, false);
  history.resolve(response({}));
  await app.ready;
  assert.equal(app.get('app').inert, false);
  assert.equal(app.get('app').attrs['aria-busy'], 'false');
  assert.deepEqual(controls(app), reserved);
});

test('saving a trip uses the header for progress and inserts the new row after the triggering controls', async () => {
  const saved = Promise.withResolvers();
  const app = await connected(undefined, () => saved.promise);
  const pending = app.field('pick-track|s|' + key).dispatch();
  assert.equal(app.get('freshText').textContent, 'Saving…');
  assert.equal(app.get('notes').children[0].className, 'sr-only');
  assert.equal(app.get('app').attrs['aria-busy'], 'true');
  saved.resolve();
  await pending;
  const nodes = app.nodes();
  const trip = nodes.find(n => n.attrs['data-trip']);
  assert.ok(trip);
  assert.ok(nodes.indexOf(trip) > nodes.indexOf(app.field('stay|s|' + key)));
  assert.equal(nodes.find(n => n.attrs.href === '#trackedHead').children.at(-1).textContent, '1');
  assert.equal(app.get('app').attrs['aria-busy'], 'false');
});

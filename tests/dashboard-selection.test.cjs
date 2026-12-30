const test = require('node:test');
const assert = require('node:assert/strict');
const {page, fixture, original, revision} = require('./dashboard-harness.cjs');

async function calendar(sold = false) {
  const search = {...original, from: '2027-01-29', to: '2027-02-08', top: 1, must_include: ['sat'],
    alert: {under: 1200, require: {discounted: true}}};
  const repo = fixture(search);
  const stays = ['01-29', '01-30', '02-05', '02-06'].map((day, i) => {
    const check_in = '2027-' + day;
    const check_out = new Date(Date.parse(check_in) + 2 * 86400000).toISOString().slice(0, 10);
    const unavailable = sold || i === 1;
    return {key: check_in + '_' + check_out, check_in, check_out, nights: 2, sold_out: unavailable,
      price: unavailable ? null : 95000 + 1000 * i, original: i === 2 ? 110000 : null,
      per_night: unavailable ? null : 47500 + 500 * i, alert_match: !sold && i === 2};
  });
  Object.assign(repo.snapshot.searches[0], {stays, top: 1, window_start: search.from, window_end: search.to,
    must_include: search.must_include, alert: search.alert});
  repo.snapshot.config_revision = revision(repo.config);
  const app = page(repo.network);
  await app.ready;
  const cell = i => app.field('heat|s|' + stays[i].key);
  const stop = () => stays.map((_, i) => cell(i)).filter(node => node.attrs.tabindex === '0');
  return {app, repo, cell, stays, stop};
}

test('one Tab entry, weekday and date arrows cross months, native activation picks the stay', async () => {
  const {app, repo, cell, stays, stop} = await calendar();
  function move(i, key, to) {
    let prevented = false;
    cell(i).handlers.keydown({key, preventDefault() { prevented = true; }});
    assert.ok(prevented);
    assert.equal(app.document.activeElement, cell(to));
    assert.deepEqual(stop(), [cell(to)]);
  }
  assert.deepEqual(stop(), [cell(0)]);
  move(0, 'ArrowDown', 1);
  move(1, 'ArrowRight', 3);
  move(3, 'ArrowUp', 2);
  move(2, 'ArrowLeft', 0);
  move(0, 'End', 3);
  move(3, 'Home', 0);
  move(0, 'ArrowRight', 2);
  cell(2).handlers.keydown({key: 'Tab', preventDefault() { assert.fail('Tab must exit the calendar'); }});
  assert.equal(app.state.pick.size, 0);
  assert.equal(cell(0).attrs['aria-pressed'], 'true');
  assert.match(cell(2).attrs['aria-description'], /Alert match/);
  assert.match(cell(0).attrs['aria-description'], /No alert match/);
  cell(2).dispatch();
  assert.equal(app.state.pick.get('s'), stays[2].key);
  app.field('bar-details|s').dispatch();
  assert.equal(app.document.activeElement, app.field('pick-title|s|' + stays[2].key));
  assert.deepEqual(repo.writes, []);
});

test('all sold out still has one keyboard entry and a path to stay history', async () => {
  const {app, cell, stays, stop} = await calendar(true);
  assert.deepEqual(stop(), [cell(0)]);
  cell(3).dispatch();
  app.field('bar-details|s').dispatch();
  assert.equal(app.document.activeElement, app.field('pick-title|s|' + stays[3].key));
  assert.equal(app.fields('bar-act|s').length, 0);
  app.field('pick-back|s').dispatch();
  assert.deepEqual(stop(), [cell(3)]);
});

test('focus restored on refresh keeps one keyboard entry even away from the pick', async () => {
  const {app, cell, stop} = await calendar();
  app.field('pick-calendar|s').dispatch();
  assert.equal(app.document.activeElement, cell(0));
  cell(0).handlers.keydown({key: 'ArrowRight', preventDefault() {}});
  await app.refresh();
  assert.equal(app.document.activeElement, cell(2));
  // The minimal harness restores the element without dispatching the browser focus event.
  cell(2).dispatch('focus');
  assert.deepEqual(stop(), [cell(2)]);
  cell(2).handlers.keydown({key: 'ArrowDown', preventDefault() {}});
  assert.deepEqual(stop(), [cell(3)]);
  assert.equal(cell(0).attrs['aria-pressed'], 'true');
});

test('viewing either compared stay follows the current column, even outside Top 1', async () => {
  const {app, repo, cell, stays} = await calendar();
  cell(3).dispatch();
  app.field('pick-compare|s').dispatch();
  const field = app.field('compare|s|A');
  field.value = stays[2].key;
  field.dispatch('change');
  for (const [label, i] of [['A', 2], ['B', 0]]) {
    app.field('compare|s|view-' + label).dispatch();
    assert.equal(app.state.pick.get('s'), stays[i].key);
    assert.equal(app.document.activeElement, app.field('pick-title|s|' + stays[i].key));
    for (const action of ['pick-act|s', 'bar-act|s']) {
      const params = new URL(app.field(action).attrs.href).searchParams;
      assert.equal(params.get('check-in'), stays[i].check_in);
      assert.equal(params.get('check-out'), stays[i].check_out);
      assert.equal(params.get('r1_adults'), '2');
    }
    assert.equal(cell(i).attrs['aria-pressed'], 'true');
  }
  assert.deepEqual(repo.writes, []);
});

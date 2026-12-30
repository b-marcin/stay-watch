const test = require('node:test');
const assert = require('node:assert/strict');
const {connected, original} = require('./dashboard-harness.cjs');

const byId = (app, id) => app.nodes().find(node => node.attrs.id === id);
const byClass = (app, name) => app.nodes().find(node => node.className === name);

test('Add opens a standalone draft without saved results or a premature scan status', async () => {
  const app = await connected();
  app.field('add').dispatch();
  assert.equal(byId(app, 'newSearchTitle').textContent, 'New search');
  assert.equal(app.document.activeElement, app.field('ed|from'));
  assert.equal(byClass(app, 'search-head'), undefined);
  assert.equal(app.fields('edit|s').length, 0);
  assert.doesNotMatch(app.get('app').textContent, /Awaiting scan|Cheapest|Edit alerts/);
  app.field('ed|cancel').dispatch();
  assert.equal(app.document.activeElement, app.field('add'));
  assert.equal(app.repo.writes.length, 0);
});

test('a blank email limit disables the criteria in place and restoring it preserves the draft', async () => {
  const app = await connected();
  app.field('add').dispatch();
  const options = byClass(app, 'alert-options');
  assert.equal(options.attrs['aria-disabled'], 'true');
  assert.equal(app.field('ed|again').disabled, true);
  assert.match(byId(app, 'edAlertHint').textContent, /without email/);
  app.type('ed|under', '1100');
  assert.equal(options.attrs['aria-disabled'], 'false');
  assert.equal(app.field('ed|again').disabled, false);
  assert.equal(app.field('ed|again').value, '50');
  app.type('ed|again', '75');
  const filter = app.field('ed|discounted');
  filter.checked = true;
  filter.dispatch('change');
  app.type('ed|under', '');
  assert.equal(options.attrs['aria-disabled'], 'true');
  assert.equal(byClass(app, 'alert-options'), options);
  assert.equal(filter.disabled, true);
  app.type('ed|under', '1250');
  assert.equal(options.attrs['aria-disabled'], 'false');
  assert.equal(filter.disabled, false);
  assert.equal(filter.checked, true);
  await app.submit();
  const saved = app.repo.config.searches.at(-1);
  assert.equal(saved.alert.under, 1250);
  assert.equal(saved.alert.again_cheaper_by, 75);
  assert.equal(saved.alert.require.discounted, true);
  assert.equal(app.document.activeElement, app.field('edit|' + saved.id));
});

test('removing an existing alert is explained before committing and can be cancelled', async () => {
  const app = await connected();
  app.field('alert|s').dispatch();
  assert.equal(app.document.activeElement, app.field('ed|under'));
  app.type('ed|under', '');
  assert.match(byId(app, 'edAlertHint').textContent, /remove this email alert/);
  app.field('ed|cancel').dispatch();
  assert.equal(app.document.activeElement, app.field('alert|s'));
  assert.equal(app.repo.writes.length, 0);
});

test('invalid inputs expose their own errors and recover when fixed', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|drop-on').checked = true;
  app.field('ed|drop-on').dispatch('change');
  for (const [field, error, bad, good] of [
    ['from', 'edFromErr', '', original.from],
    ['to', 'edToErr', original.from, original.to],
    ['top|value', 'edTopErr', '0', '3'],
    ['under', 'edAlertUnderErr', '0', '1200'],
    ['again', 'edAlertAgainErr', '-5', '20'],
    ['drop', 'edAlertDropErr', '101', '12']
  ]) {
    const key = 'ed|' + field;
    app.type(key, bad);
    assert.equal(app.field(key).attrs['aria-invalid'], 'true');
    assert.ok(app.field(key).attrs['aria-describedby'].split(' ').includes(error));
    assert.ok(byId(app, error).textContent);
    app.type(key, good);
    assert.equal(app.field(key).attrs['aria-invalid'], 'false');
    assert.equal(byId(app, error).textContent, '');
  }
  assert.equal(app.field('ed|save').disabled, false);
});

test('incompatible nights and too-short windows explain the fix and block writes', async () => {
  const app = await connected();
  app.field('add').dispatch();
  app.field('ed|day|mon').dispatch(); // A 2-night stay cannot span Saturday and Monday.
  assert.match(byId(app, 'edDaysErr').textContent, /Remove a required night/);
  assert.equal(app.field('ed|save').disabled, true);
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  app.field('ed|day|mon').dispatch();
  app.type('ed|to', '2026-12-12');
  assert.match(byId(app, 'edToErr').textContent, /Extend the date range/);
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  app.type('ed|to', '2026-12-13');
  assert.equal(byClass(app, 'preview').textContent, '1 stay to check');
  await app.submit();
  assert.equal(app.repo.writes.length, 1);
});

test('new searches validate inherited defaults even before the first change', async () => {
  const app = await connected();
  app.state.config.defaults = {nights: 70};
  app.field('add').dispatch();
  assert.equal(app.field('ed|save').disabled, true);
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
});

test('an expired window does not block unrelated edits', async () => {
  const app = await connected({...original, from: '2026-11-06', to: '2026-11-08'});
  app.field('edit|s').dispatch();
  app.type('ed|name', 'November');
  await app.submit();
  assert.equal(app.repo.config.searches[0].name, 'November');
});

test('independent edits cannot combine into an impossible window on save', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|day|fri').dispatch();
  assert.equal(app.field('ed|save').disabled, false);
  Object.assign(app.repo.config.searches[0], {from: '2027-01-09', to: '2027-01-11'});
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  assert.match(app.get('notes').textContent, /No stays fit/);
  assert.equal(app.field('ed|day|fri').attrs['aria-pressed'], 'true');
});

test('delete confirmation focuses Keep and does not also submit a search', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|delete').dispatch();
  assert.equal(app.document.activeElement, app.field('ed|keep'));
  assert.equal(app.fields('ed|save').length, 0);
  assert.equal(app.fields('ed|cancel').length, 0);
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  app.field('ed|keep').dispatch();
  assert.equal(app.document.activeElement, app.field('ed|delete'));
});

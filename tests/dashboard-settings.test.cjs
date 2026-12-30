const assert = require('node:assert/strict');
const test = require('node:test');
const {connected, fixture, key, page, response} = require('./dashboard-harness.cjs');

test('booking setup opens from the chosen stay and returns to the same action after saving', async () => {
  const app = await connected();
  app.get('slugClear').dispatch();
  assert.equal(app.field('pick-act|s').textContent, 'Copy dates');
  const shortcut = app.field('pick-slug|s');
  shortcut.dispatch();
  assert.equal(app.get('bookingSettings').hidden, false);
  assert.equal(app.get('ghForm').hidden, true);
  app.events.keydown({key: 'Escape', preventDefault() {}});
  assert.equal(app.get('pop').hidden, true);
  assert.equal(app.document.activeElement, shortcut);

  shortcut.dispatch();
  app.get('slug').value = 'a full URL';
  app.get('slugSave').dispatch();
  assert.equal(app.get('slug').attrs['aria-invalid'], 'true');
  assert.match(app.get('slugError').textContent, /hotel ID/);
  assert.equal(app.get('pop').hidden, false);
  assert.equal(app.state.slug, '');
  app.get('slug').value = 'sample-hotel';
  app.get('slugSave').dispatch();
  assert.equal(app.get('pop').hidden, true);
  assert.equal(app.document.activeElement, app.field('pick-act|s'));
  assert.match(app.field('pick-act|s').attrs.href, /\/sample-hotel\/.*check-in=2027-01-08/);
  assert.equal(app.fields('pick-slug|s').length, 0);
  assert.equal(app.repo.writes.length, 0);
});

test('disconnected visitors get one connect entry and tracking opens editing settings without writing', async () => {
  const app = await connected();
  await app.get('ghDisconnect').dispatch();
  assert.equal(app.nodes().filter(n => n.textContent === 'Connect GitHub to edit' && n.tag === 'button').length, 1);
  app.field('add').dispatch();
  assert.equal(app.get('ghForm').hidden, false);
  assert.equal(app.get('bookingSettings').hidden, true);
  app.get('bookingSection').dispatch();
  assert.equal(app.get('bookingSettings').hidden, false);
  app.get('popClose').dispatch();

  const track = app.field('pick-track|s|' + key);
  track.dispatch();
  assert.equal(app.get('githubSection').attrs['aria-pressed'], 'true');
  app.get('popClose').dispatch();
  assert.equal(app.document.activeElement, track);
  assert.equal(app.repo.writes.length, 0);
});

test('testing read access never saves credentials or claims to have connected', async () => {
  const app = await connected();
  await app.get('ghDisconnect').dispatch();
  app.field('add').dispatch();
  app.get('token').value = 'github_pat_' + 'Y'.repeat(28);
  await app.get('ghTest').dispatch();
  assert.match(app.get('ghStatus').textContent, /readable.*Choose Connect/);
  assert.equal(app.state.token, '');
  assert.equal(app.local['stayWatch.githubToken'], undefined);
  assert.equal(app.fields('edit|s').length, 0);
  await app.get('ghForm').dispatch('submit');
  assert.equal(app.fields('edit|s').length, 1);
  assert.equal(app.get('token').value, '');
  assert.equal(app.repo.writes.length, 0);
});

test('a late read test cannot replace feedback for changed settings', async () => {
  const repo = fixture();
  const pending = Promise.withResolvers();
  const app = page((url, opts) => url.endsWith('config.json') ? pending.promise : repo.network(url, opts));
  await app.ready;
  app.get('gear').dispatch();
  app.get('githubSection').dispatch();
  const slow = app.get('ghTest').dispatch();
  app.get('repo').value = 'another/watch';
  app.get('repo').dispatch('input');
  pending.resolve(response({}, 401));
  await slow;
  assert.equal(app.state.tokenInvalid, false);
  assert.equal(app.get('ghStatus').textContent, '');
});

test('an unfinished search prevents disconnect and repository changes', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.type('ed|name', 'March weekends');
  app.get('gear').dispatch();
  app.get('githubSection').dispatch();
  assert.ok(app.get('ghDisconnect').disabled);
  assert.ok(app.get('repo').readOnly);
  app.get('repo').value = 'other/repository';
  await app.get('ghSave').dispatch();
  assert.match(app.get('ghStatus').textContent, /Save or cancel/);
  assert.equal(app.state.repo, 'owner/watch');
  assert.equal(app.field('ed|name').value, 'March weekends');
  assert.equal(app.repo.writes.length, 0);
});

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
  assert.match(app.get('ghStatus').textContent, /Connected.*read access.*first save/);
  assert.equal(app.get('ghSave').textContent, 'Done');
  assert.equal(app.document.activeElement, app.get('ghSave'));
  await app.get('ghSave').dispatch();
  assert.equal(app.get('pop').hidden, true);
  assert.equal(app.repo.writes.length, 0);
});

const token = 'github_pat_' + 'Y'.repeat(28);

test('Connect requires a real GitHub read even when the published page works', async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    const app = await connected();
    await app.get('ghDisconnect').dispatch();
    app.field('add').dispatch();
    app.get('token').value = token;
    app.repo.apiError = status;
    await app.get('ghSave').dispatch();
    assert.match(app.get('ghStatus').textContent, new RegExp(status));
    assert.equal(app.get('pop').hidden, false);
    assert.equal(app.get('token').value, token);
    assert.equal(app.state.token, '');
    assert.equal(app.local['stayWatch.githubToken'], undefined);
    assert.equal(app.fields('edit|s').length, 0);
    assert.equal(app.fields('pick-act|s').length, 1);
    assert.equal(app.get('ghSave').textContent, 'Connect');
    app.repo.apiError = 0;
    await app.get('ghSave').dispatch();
    assert.equal(app.state.fromApi, true);
    assert.equal(app.local['stayWatch.githubToken'], token);
    assert.equal(app.fields('edit|s').length, 1);
    assert.equal(app.repo.writes.length, 0);
  }
});

test('Connect verifies the pinned config, handles network failures and reuses a successful read', async () => {
  const repo = fixture();
  let fault;
  const app = page((url, opts) => {
    if (url.includes('/contents/docs/config.json?ref=')) {
      if (fault === 'offline') throw new TypeError('Network unavailable');
      if (fault === 'invalid') return response({version: 0});
      if (fault) return response({}, fault);
    }
    return repo.network(url, opts);
  });
  await app.ready;
  await app.get('ghDisconnect').dispatch();
  app.field('add').dispatch();
  app.get('token').value = token;
  for (const [failure, expected] of [['offline', /reach GitHub/], ['invalid', /config.json/], [404, /404/]]) {
    fault = failure;
    await app.get('ghSave').dispatch();
    assert.match(app.get('ghStatus').textContent, expected);
    assert.equal(app.state.token, '');
    assert.equal(app.local['stayWatch.githubToken'], undefined);
  }
  fault = null;
  repo.reads.length = 0;
  await app.get('ghSave').dispatch();
  assert.equal(repo.reads.filter(r => r.file === 'config.json').length, 1);
  assert.ok(repo.reads.every(r => r.api && r.ref === repo.head));
  assert.equal(app.state.fromApi, true);
});

test('a failed replacement keeps the rejected token disabled and the unsaved draft intact', async () => {
  const app = await connected(undefined, () => response({}, 401));
  app.field('edit|s').dispatch();
  app.type('ed|name', 'March weekends');
  await app.submit();
  const previous = app.local['stayWatch.githubToken'];
  app.get('gear').dispatch();
  app.get('token').value = token;
  app.repo.apiError = 403;
  await app.get('ghSave').dispatch();
  assert.equal(app.local['stayWatch.githubToken'], previous);
  assert.equal(app.state.tokenInvalid, true);
  assert.match(app.get('ghStatus').textContent, /403/);
  assert.equal(app.field('ed|name').value, 'March weekends');
  assert.equal(app.repo.writes.length, 1);
});

test('an interrupted Connect keeps the current dashboard and discards late results', async () => {
  for (const cancel of ['close', 'edit']) {
    const repo = fixture();
    const slow = Promise.withResolvers();
    const app = page((url, opts) => url.includes('/other/watch/commits?per_page=1') && !url.includes('&')
      ? slow.promise : repo.network(url, opts));
    await app.ready;
    app.get('gear').dispatch();
    app.get('githubSection').dispatch();
    app.get('repo').value = 'other/watch';
    const pending = app.get('ghSave').dispatch();
    assert.equal(app.get('ghStatus').textContent, 'Connecting…');
    assert.ok(app.get('ghSave').disabled);
    if (cancel === 'close') app.get('popClose').dispatch();
    else {
      app.get('repo').value = 'second/watch';
      app.get('repo').dispatch('input');
    }
    slow.resolve(response([{sha: repo.head, commit: {committer: {date: repo.committed}}}]));
    await pending;
    assert.equal(app.state.repo, 'owner/watch');
    assert.equal(app.local['stayWatch.githubRepo'], '');
    assert.ok(app.fields('edit|s').length);
    if (cancel === 'edit') {
      assert.equal(app.get('ghStatus').textContent, '');
      assert.equal(app.get('ghSave').disabled, false);
    }
  }
});

test('failure to access another repository leaves the working connection intact', async () => {
  const app = await connected();
  app.get('gear').dispatch();
  app.get('githubSection').dispatch();
  app.get('repo').value = 'other/watch';
  app.repo.apiError = 404;
  await app.get('ghSave').dispatch();
  assert.match(app.get('ghStatus').textContent, /404/);
  assert.equal(app.state.repo, 'owner/watch');
  assert.equal(app.state.tokenInvalid, false);
  assert.equal(app.local['stayWatch.githubRepo'], '');
  assert.equal(app.fields('edit|s').length, 1);
});

test('denied access on reload keeps public prices and prevents edits until verified', async () => {
  for (const status of [403, 404]) {
    const repo = fixture();
    repo.apiError = status;
    const app = page(repo.network);
    await app.ready;
    assert.equal(app.fields('edit|s').length, 0);
    assert.equal(app.fields('pick-act|s').length, 1);
    app.field('add').dispatch();
    assert.match(app.get('ghStatus').textContent, new RegExp(status));
    await app.get('ghTest').dispatch();
    assert.equal(app.fields('edit|s').length, 0);
    repo.apiError = 0;
    await app.get('ghSave').dispatch();
    assert.equal(app.fields('edit|s').length, 1);
    assert.equal(repo.writes.length, 0);
  }
});

test('an accidental backdrop click keeps the typed token until explicit close', async () => {
  const app = await connected();
  await app.get('ghDisconnect').dispatch();
  app.field('add').dispatch();
  const pop = app.get('pop');
  pop.getBoundingClientRect = () => ({left: 20, right: 100, top: 20, bottom: 100});
  app.get('token').value = token;
  pop.handlers.click({target: pop, clientX: 0, clientY: 0});
  assert.equal(pop.hidden, false);
  assert.equal(app.get('token').value, token);
  app.get('popClose').dispatch();
  assert.equal(app.get('token').value, '');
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

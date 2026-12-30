const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const test = require('node:test');
const {page, connected, fixture, key, original, response, revision} = require('./dashboard-harness.cjs');
const {heatTier, stayFlags, calendarLayout, calendarMonths} = require('../docs/js/domain.js');
const docs = path.resolve(__dirname, '../docs');
const booked = app => app.nodes().find(n => n.tag === 'a' && n.textContent === 'Book');
const card = (app, trip) => app.nodes().find(n => n.attrs['data-trip'] === trip.id)?.textContent;
const trip = {id: '2027-02-05_2027-02-07_a2', check_in: '2027-02-05', check_out: '2027-02-07',
              adults: 2, codes: [], added: '2026-12-01'};
const tripRow = (trip, price) => ({...trip, key: trip.check_in + '_' + trip.check_out, nights: 2,
                                   price, per_night: price / 2, sold_out: false, history_key: 'trip'});
const history = price => ({group: {[key]: [['2026-12-11T09:00:00Z', price, null, null]]}});

test('phone prices stay with their check-in month when one week crosses New Year', () => {
  const dates = ['2027-01-08', '2027-01-01', '2026-12-31', '2026-12-10'];
  const layout = calendarLayout(dates.map(check_in => ({check_in, price: 97000})), 97000, null);
  const [dec, jan] = calendarMonths(layout.cells);
  assert.deepEqual(dec.cells.map(c => c.day), [10, 31]);
  assert.deepEqual(jan.cells.map(c => c.day), [1, 8]);
  assert.equal(dec.month, '2026-12');
  assert.equal(jan.month, '2027-01');
  assert.equal(dec.cols, 4);
  assert.equal(jan.cols, 2);
  assert.equal(dec.cells[1].col, jan.first);
  assert.deepEqual(layout.cells.map(c => c.stay.check_in), dates);
  assert.deepEqual(calendarMonths([]), []);
});

test('a first-run placeholder without a failed attempt is an empty scan', async () => {
  const repo = fixture();
  repo.snapshot = {scanned_at: null, searches: [], tracked: []};
  const app = page(repo.network);
  await app.ready;
  assert.equal(app.state.error, false);
  assert.equal(app.state.latest, null);
  assert.match(app.get('app').textContent, /Awaiting scan/);
  assert.equal(app.timers.size, 1);
});

test('a cold load cannot mix the latest config with an earlier priced stay', async () => {
  const app = await connected({...original, from: '2027-02-05', to: '2027-02-07', adults: 3,
                               codes: ['NEW'], alert: {under: 700}});
  assert.equal(app.state.latest, null);
  assert.match(app.get('app').textContent, /Awaiting scan/);
  assert.match(app.get('app').textContent, /700/);
  assert.equal(booked(app), undefined);
  assert.equal(app.fields('track|s|' + key).length, 0);
  assert.equal(app.timers.size, 1);
  assert.ok(app.repo.reads.every(r => r.ref === app.repo.head));
  app.repo.snapshot.config_revision = revision(app.repo.config);
  await app.refresh();
  assert.equal(app.state.latest, null, 'even a matching hash cannot legitimize inconsistent occupancy');
});

test('tracking uses the displayed dates, party and promo codes and aborts if the context changed', async () => {
  const app = await connected();
  assert.ok(booked(app));
  app.repo.config.searches[0].adults = 4;
  await app.field('track|s|' + key).dispatch();
  assert.equal(app.repo.writes.length, 0);
  assert.match(app.get('notes').textContent, /Stay changed/);
  app.repo.config.searches[0].adults = 2;
  await app.field('track|s|' + key).dispatch();
  const trip = app.repo.config.tracked[0];
  assert.equal(trip.adults, 2);
  assert.equal(trip.check_in, original.from);
  assert.equal(trip.check_out, original.to);
  assert.ok(booked(app));
});

test('starring keeps the prices through polls, reloads and more stars until its scan arrives', async () => {
  const repo = fixture();
  repo.config.tracked = [trip];
  repo.snapshot.tracked = [tripRow(trip, 70000)];
  repo.snapshot.config_revision = revision(repo.config);
  repo.history = history(90000);
  const star = app => app.field('track|s|' + key);
  const open = async () => {
    const app = page(repo.network);
    await app.ready;
    return app;
  };
  const waits = (app, pressed) => {
    assert.ok(app.nodes().some(n => n.attrs['data-row'] === 's|' + key), 'search prices stay');
    assert.match(card(app, trip), /700.*Book/);
    assert.equal(star(app).attrs['aria-pressed'], String(pressed));
    assert.deepEqual(app.state.history, repo.history);
    assert.ok(app.state.pending);
    assert.equal(app.timers.size, 1);
    if (pressed) assert.match(card(app, repo.config.tracked[1]), /Scanning/);
  };
  let app = await open();
  assert.equal(app.state.pending, null);
  for (const pressed of [true, false, true]) {
    await star(app).dispatch();
    waits(app, pressed);
    assert.match(app.get('app').textContent, /Saved\. Awaiting scan\./);
    await app.refresh();
    waits(app, pressed);
    assert.match(app.get('app').textContent, /Saved\. Awaiting scan\./);
    app = await open();
    waits(app, pressed);
  }
  const starred = repo.config.tracked[1];
  repo.snapshot.tracked.push(tripRow(starred, 90000));
  repo.snapshot.scanned_at = '2026-12-11T12:01:00Z';
  repo.snapshot.config_revision = revision(repo.config);
  await app.refresh();
  assert.equal(app.state.pending, null);
  assert.equal(app.timers.size, 0);
  assert.match(card(app, starred), /900.*Book/);
  repo.config = {...repo.config, tracked: [{...trip, added: '2026-12-11'}, starred]};
  await app.refresh();
  assert.match(card(app, trip), /Scanning/, 'a restarted trip cannot reuse its earlier tracking period');
  assert.match(card(app, starred), /900.*Book/);
});

test('reordering JSON fields during a tracking edit keeps verified prices until the next scan', async () => {
  const app = await connected();
  const {repo} = app;
  const reordered = Object.fromEntries(Object.entries(original).reverse());
  repo.config = {searches: [reordered], tracked: [trip], version: 2};
  repo.committed = '2026-12-11T11:00:00Z';
  await app.refresh();
  assert.ok(booked(app));
  assert.match(card(app, trip), /Scanning/);
  assert.equal(app.state.pending.revision, revision(repo.config));
  assert.notEqual(app.state.pending.revision, repo.snapshot.config_revision);
  repo.config.searches[0].rooms = ['Suite'];
  await app.refresh();
  assert.equal(booked(app), undefined);
});

test('a star cannot bring back prices from before a pending search edit', async () => {
  const app = await connected();
  const other = page(app.repo.network);
  await other.ready;
  app.field('edit|s').dispatch();
  app.type('ed|under', '1250');
  await app.submit();
  await other.field('track|s|' + key).dispatch();
  assert.equal(app.repo.config.tracked.length, 1);
  const reopened = page(app.repo.network);
  await Promise.all([app.refresh(), reopened.ready]);
  for (const tab of [other, app, reopened]) {
    assert.equal(tab.state.latest, null);
    assert.ok(tab.state.pending);
  }
  await other.refresh();
  assert.equal(other.state.latest, null);
});

test('prices held after a star survive failed reads but need the scanned config on a cold load', async () => {
  const app = await connected();
  await app.field('track|s|' + key).dispatch();
  app.repo.snapshot.last_attempt = {at: '2026-12-11T12:01:00Z', status: 'unavailable'};
  await app.refresh();
  assert.match(app.get('notes').textContent, /Latest scan unavailable.*last successful/);
  assert.ok(app.state.pending);
  app.repo.blobError = 503;
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.error, true);
  assert.equal(app.timers.size, 1);
  app.repo.blobError = 0;
  app.repo.blobs.clear();
  const cold = page(app.repo.network);
  await cold.ready;
  assert.equal(cold.state.error, false);
  assert.equal(cold.state.fromApi, true);
  assert.equal(cold.state.latest, null);
  assert.ok(cold.state.pending);
});

test('an expanded tracked trip leaves out unreadable terms and keeps known ones', async () => {
  const repo = fixture();
  repo.config.tracked = [trip];
  repo.snapshot.config_revision = revision(repo.config);
  repo.snapshot.tracked = [{...tripRow(trip, 70000), room_name: 'Suite', offer_name: 'Weekend',
                            meal_plan: 'other (code None)', cancel: 'cancellation terms unavailable'}];
  const app = page(repo.network);
  await app.ready;
  app.field('trip|' + trip.id).dispatch();
  assert.match(card(app, trip), /350\szł a night.*Suite.*Weekend/);
  assert.doesNotMatch(card(app, trip), /code None|cancellation terms unavailable/);
});

test('a stale untrack cannot delete a trip another editor started tracking again', async () => {
  const id = key + '_a2';
  for (const control of ['track|s|' + key, 'untrack|' + id]) {
    const repo = fixture();
    const trip = {id, check_in: original.from, check_out: original.to, adults: 2, added: '2026-12-10'};
    repo.config.tracked.push(trip);
    repo.snapshot.config_revision = revision(repo.config);
    repo.snapshot.tracked.push({...repo.snapshot.searches[0].stays[0], ...trip, codes: [], history_key: 'group'});
    const app = page(repo.network);
    await app.ready;
    trip.added = '2026-12-11';
    await app.field(control).dispatch();
    await new Promise(setImmediate);
    assert.equal(repo.writes.length, 0, control);
    assert.match(app.get('notes').textContent, /changed/i);
  }
});

test('a matching revision cannot hide duplicate searches or missing active trips', async () => {
  for (const issue of ['duplicate', 'missing', 'expired', 'top', 'weekday']) {
    const repo = fixture();
    if (issue === 'duplicate') {
      repo.config.searches.push({...original, id: 'second'});
      repo.snapshot.searches.push(structuredClone(repo.snapshot.searches[0]));
    } else if (issue === 'top') {
      repo.snapshot.searches[0].top = null;
    } else if (issue === 'weekday') {
      repo.snapshot.searches[0].must_include = ['thu'];
    } else {
      repo.config.tracked.push({check_in: issue === 'expired' ? '2026-12-10' : '2026-12-11',
                                check_out: '2026-12-13', adults: 2, added: '2026-12-01'});
    }
    repo.snapshot.config_revision = revision(repo.config);
    const app = page(repo.network);
    await app.ready;
    assert.equal(!!app.state.latest, issue === 'expired', issue);
    assert.equal(!!app.state.pending, issue !== 'expired', issue);
  }
});

test('only a complete set of planned stays can supply booking links', async () => {
  for (const issue of ['missing', 'duplicate', 'weekday', 'no rooms']) {
    const repo = fixture();
    const search = repo.snapshot.searches[0];
    if (issue === 'missing') search.stays = [];
    if (issue === 'duplicate') {
      repo.config.searches[0].to = search.window_end = '2027-01-11';
      search.stays.push(structuredClone(search.stays[0]));
    }
    if (issue === 'weekday') repo.config.searches[0].must_include = search.must_include = ['thu'];
    if (issue === 'no rooms') search.stays[0].rooms_left = 0;
    repo.snapshot.config_revision = revision(repo.config);
    const app = page(repo.network);
    await app.ready;
    assert.equal(!!app.state.latest, false, issue);
    assert.equal(!!booked(app), false, issue);
  }
});

test('a 409 cannot re-enable a disabled alert, and the draft survives', async () => {
  const app = await connected(original, repo => {
    repo.config.searches[0].alert = null;
    return response({}, 409);
  });
  app.field('edit|s').dispatch();
  const discount = app.field('ed|discounted');
  discount.checked = true;
  discount.dispatch('change');
  await app.submit();
  assert.equal(app.repo.writes.length, 1);
  assert.equal(app.repo.config.searches[0].alert, null);
  assert.equal(app.field('ed|discounted').checked, true);
  assert.match(app.get('notes').textContent, /Alert changed/);
});

test('a browser reporting an incomplete number must not clear an alert', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|under').validity = {badInput: true};
  app.type('ed|under', '');
  assert.equal(app.field('ed|save').disabled, true);
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  app.field('ed|under').validity = {badInput: false};
  app.type('ed|under', '');
  await app.submit();
  assert.equal(app.repo.writes.length, 1);
  assert.equal(app.repo.config.searches[0].alert, undefined);
});

test('a search named constructor respects the top count until expanded', async () => {
  const repo = fixture({...original, id: 'constructor', to: '2027-01-11', top: 1, alert: null});
  const search = repo.snapshot.searches[0];
  Object.assign(search, {id: 'constructor', window_end: '2027-01-11', top: 1, alert: null});
  search.stays[0].alert_match = false;
  search.stays.push({...search.stays[0], key: '2027-01-09_2027-01-11', check_in: '2027-01-09', check_out: '2027-01-11'});
  repo.snapshot.config_revision = revision(repo.config);
  const app = page(repo.network);
  await app.ready;
  const rows = () => app.nodes().filter(n => n.attrs['data-row']).length;
  assert.equal(rows(), 1);
  app.field('showall|constructor').dispatch();
  assert.equal(rows(), 2);
});

test('same-field edits and deleted searches conflict while disjoint edits merge on retry', async () => {
  for (const change of ['name', 'deleted', 'other']) {
    const app = await connected(original, repo => {
      if (repo.writes.length > 1) return;
      if (change === 'deleted') repo.config.searches = [];
      else repo.config.searches[0][change] = 'Server value';
      return response({}, 409);
    });
    app.field('edit|s').dispatch();
    app.type('ed|name', 'Local value');
    await app.submit();
    if (change === 'other') {
      assert.equal(app.repo.writes.length, 2);
      assert.equal(app.repo.config.searches[0].other, 'Server value');
      assert.equal(app.repo.config.searches[0].name, 'Local value');
    } else {
      assert.equal(app.repo.writes.length, 1);
      assert.equal(app.field('ed|name').value, 'Local value');
      assert.match(app.get('notes').textContent, /changed elsewhere/);
    }
  }
});

test('in-flight submission disables input, cancel and navigation until its receipt', async () => {
  const slow = Promise.withResolvers();
  const app = await connected(original, () => slow.promise);
  app.field('edit|s').dispatch();
  app.type('ed|name', 'First');
  const save = app.submit();
  for (const id of ['ed|name', 'ed|cancel', 'ed|discounted', 'ed|adults|+', 'add']) {
    assert.equal(app.field(id).disabled, true, id);
  }
  slow.resolve();
  await save;
  assert.equal(app.repo.config.searches[0].name, 'First');
  assert.equal(app.fields('ed|name').length, 0);
});

test('cancelled creation makes no writes and each saved creation opens its own tab and writes once', async () => {
  const app = await connected();
  app.field('add').dispatch();
  assert.equal(app.fields('ed|delete').length, 0);
  app.field('ed|cancel').dispatch();
  assert.equal(app.repo.writes.length, 0);
  assert.equal(app.state.config.searches.length, 1);
  assert.equal(app.timers.size, 0);
  for (const count of [2, 3, 4]) {
    app.field('add').dispatch();
    const id = app.state.editing;
    assert.equal(app.state.active, id);
    app.type('ed|name', 'New trip ' + count);
    await app.submit();
    assert.equal(app.repo.writes.length, count - 1);
    assert.equal(app.repo.config.searches.at(-1).id, id);
    assert.equal(app.repo.config.searches.at(-1).name, 'New trip ' + count);
    assert.equal(app.repo.config.searches.at(-1).from, '2026-12-11');
  }
});

test('returning to the same config bytes waits for a new scan, even across a reload', async () => {
  const app = await connected();
  for (const value of ['1250', '1200']) {
    app.field('edit|s').dispatch();
    app.type('ed|under', value);
    await app.submit();
  }
  assert.equal(app.state.pending.revision, app.repo.snapshot.config_revision);
  await app.refresh();
  assert.ok(app.state.pending);
  const reopened = page(app.repo.network);
  await reopened.ready;
  assert.ok(reopened.state.pending);
  app.repo.snapshot.scanned_at = '2026-12-11T12:01:00Z';
  delete app.repo.snapshot.config_revision;
  await app.refresh();
  assert.ok(app.state.pending);
  app.repo.snapshot.config_revision = revision(app.repo.config);
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.pending, null);
  assert.equal(app.timers.size, 0);
});

test('deleting a just-added search cannot bring back a scan from before the edits', async () => {
  const app = await connected();
  app.field('add').dispatch();
  const id = app.state.editing;
  await app.submit();
  app.field('edit|' + id).dispatch();
  app.field('ed|delete').dispatch();
  await app.field('ed|delete-yes').dispatch();
  assert.equal(app.state.pending.revision, app.repo.snapshot.config_revision);
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
  app.repo.snapshot.scanned_at = '2026-12-11T12:05:00Z';
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.pending, null);
});

test('a scan cannot finish the wrong edit, and polling stops after ten minutes', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Changed');
  await app.submit();
  app.repo.snapshot.scanned_at = '2026-12-11T12:02:00Z';
  const timer = [...app.timers.values()][0];
  await timer();
  assert.equal(app.state.latest, null);
  app.state.pending.since = Date.now() - 600001;
  await app.refresh();
  assert.equal(app.timers.size, 0);
  assert.match(app.get('app').textContent, /Still waiting/);
  app.repo.snapshot.config_revision = revision(app.repo.config);
  await app.refresh();
  assert.ok(booked(app));
});

test('a missing PUT receipt falls back to the exact encoded configuration identity', async () => {
  const app = await connected(original, () => response({}));
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Łódź');
  await app.submit();
  assert.equal(app.state.pending.revision, revision(app.repo.writes[0]));
  assert.notEqual(app.state.pending.revision, app.repo.snapshot.config_revision);
});

test('a successful PUT without a response body can settle using the GitHub commit time', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-11T12:15:00Z'));
  const app = await connected(original, repo => {
    repo.config = repo.writes.at(-1);
    repo.committed = '2026-12-11T12:00:00Z';
    return response('');
  });
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Updated');
  await app.submit();
  assert.equal(app.state.pending?.revision, revision(app.repo.config));
  assert.equal(app.fields('ed|name').length, 0);
  app.repo.snapshot.config_revision = revision(app.repo.config);
  app.repo.snapshot.scanned_at = '2026-12-11T12:01:00Z';
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.pending, null);
  assert.equal(app.repo.writes.length, 1);
});

test('a token rejected while saving disables further writes and preserves the draft', async () => {
  const app = await connected(original, () => response({}, 401));
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Keep this draft');
  await app.submit();
  assert.equal(app.state.tokenInvalid, true);
  assert.equal(app.field('ed|name').value, 'Keep this draft');
  await app.submit();
  assert.equal(app.repo.writes.length, 1);
});

test('replacing a rejected token for the same repository retains the unsaved draft', async () => {
  const app = await connected(original, repo => repo.writes.length === 1 ? response({}, 401) : undefined);
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Keep this draft');
  await app.submit();
  app.get('gear').dispatch();
  assert.equal(app.get('tokenOff').hidden, false);
  const replacement = 'github_pat_' + 'Y'.repeat(28);
  app.get('token').value = replacement;
  await app.get('ghSave').dispatch();
  assert.equal(app.state.token, replacement);
  assert.equal(app.state.tokenInvalid, false);
  assert.equal(app.field('ed|name').value, 'Keep this draft');
  app.repo.config.searches[0].top = 5;
  await app.submit();
  assert.equal(app.repo.config.searches[0].name, 'Keep this draft');
  assert.equal(app.repo.config.searches[0].top, 5);
});

test('changing only repository capitalization while reconnecting preserves the draft', async () => {
  const app = await connected(original, () => response({}, 401));
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Unsaved name');
  await app.submit();
  app.get('gear').dispatch();
  app.get('repo').value = 'Owner/Watch';
  app.get('token').value = 'github_pat_' + 'Y'.repeat(28);
  await app.get('ghSave').dispatch();
  assert.equal(app.state.tokenInvalid, false);
  assert.equal(app.field('ed|name').value, 'Unsaved name');
});

test('visibility refreshes a stale scan and shows a failed attempt separately', async () => {
  const app = await connected();
  app.repo.snapshot.last_attempt = {at: '2026-12-11T11:00:00Z', status: 'unavailable'};
  await app.events.visibilitychange();
  assert.match(app.get('notes').textContent, /Latest scan unavailable.*last successful/);
  assert.equal(app.state.latest.scanned_at, '2026-12-11T10:00:00Z');
});

test('before the midnight refresh, expired check-ins cannot be booked or newly tracked', async t => {
  let now;
  t.mock.method(Date, 'now', () => now);
  for (const action of ['click', 'auxclick', 'Track', 'Copy']) {
    now = Date.parse('2027-01-08T22:59:45Z');
    const repo = fixture();
    const app = page(repo.network, null, 'owner.github.io', '', '');
    await app.ready;
    if (action === 'Copy') app.get('slugClear').dispatch();
    now += 20_000;
    if (action === 'Track') {
      await app.field('track|s|' + key).dispatch();
      assert.equal(repo.writes.length, 0);
    } else if (action !== 'Copy') {
      const link = booked(app);
      let blocked = false;
      link.handlers[action]({preventDefault() { blocked = true; }});
      assert.equal(blocked, true);
    } else {
      const button = app.field('pick-act|s');
      button.dispatch();
      assert.equal(button.textContent, 'Copy dates');
    }
    assert.equal(app.fields('track|s|' + key).length, 0, action);
    assert.equal(booked(app), undefined, action);
  }
});

test('a track request that crosses Warsaw midnight rechecks the date before writing', async t => {
  let now = Date.parse('2027-01-08T22:59:59Z');
  t.mock.method(Date, 'now', () => now);
  const repo = fixture();
  const app = page((url, opts) => {
    if (url.endsWith('/docs/config.json') && !opts.method) now += 2000;
    return repo.network(url, opts);
  }, null, 'owner.github.io', '', '');
  await app.ready;
  await app.field('track|s|' + key).dispatch();
  assert.equal(repo.writes.length, 0);
  assert.match(app.get('notes').textContent, /Check-in has passed/);
  assert.equal(booked(app), undefined);
});

test('Warsaw midnight retires past check-ins even before the next scan', async t => {
  const repo = fixture();
  const tracked = {...trip, id: key + '_a2', check_in: original.from, check_out: original.to};
  repo.config.tracked.push(tracked);
  repo.snapshot.tracked.push(tripRow(tracked, 90000));
  repo.config.searches[0].to = repo.snapshot.searches[0].window_end = '2027-01-11';
  const stays = repo.snapshot.searches[0].stays;
  stays.push({...stays[0], key: '2027-01-09_2027-01-11', check_in: '2027-01-09', check_out: '2027-01-11',
              price: 99000, per_night: 49500});
  repo.snapshot.config_revision = revision(repo.config);
  repo.snapshot.scanned_at = '2027-01-08T22:00:00+01:00';
  let now = Date.parse('2027-01-08T22:59:30Z');
  t.mock.method(Date, 'now', () => now);
  const app = page(repo.network, null, 'owner.github.io', '', '');
  await app.ready;
  const links = () => app.nodes().filter(n => n.textContent === 'Book' && n.tag === 'a');
  assert.equal(links().length, 3);
  now += 60_000;
  app.events.minute();
  assert.equal(links().length, 1);
  assert.match(links()[0].attrs.href, /check-in=2027-01-09/);
  assert.equal(app.fields('track|s|' + key).length, 0);
  assert.match(card(app, tracked), /Check-in passed/);
  assert.match(app.get('app').textContent, /Cheapest.*990/);
  assert.equal(app.state.latest.searches[0].stays.length, 2, 'the verified snapshot remains intact');
  await app.events.visibilitychange();
  assert.equal(links().length, 1);
});

test('tracking and untracking keep the displayed rows of a partial sample scan', async () => {
  for (const sample of ['single', 'many', 'scanning', 'soldout', 'attention', 'stale']) {
    const app = page(async file => response(fs.readFileSync(path.join(docs, file), 'utf8')), sample);
    await app.ready;
    const rows = () => app.nodes().filter(n => n.attrs['data-row']).map(n => n.attrs['data-row']);
    const before = rows();
    assert.ok(before.length, sample);
    const focus = 'track|' + before[0];
    const pressed = app.field(focus).attrs['aria-pressed'];
    for (const expected of [String(pressed !== 'true'), pressed]) {
      await app.field(focus).dispatch();
      assert.deepEqual(rows(), before, sample);
      assert.equal(app.field(focus).attrs['aria-pressed'], expected);
    }
  }
});

test('sample settings leave the real connection and booking slug alone', async () => {
  const app = page(async file => response(fs.readFileSync(path.join(docs, file), 'utf8')), 'live');
  await app.ready;
  const originalSettings = {...app.local};
  assert.equal(app.state.token, '');
  assert.equal(app.state.slug, '');
  app.get('slug').value = 'demo';
  app.get('slugSave').dispatch();
  assert.equal(app.state.slug, 'demo');
  app.get('repo').value = 'example/demo';
  app.get('token').value = 'github_pat_' + 'Y'.repeat(28);
  await app.get('ghSave').dispatch();
  app.get('ghDisconnect').dispatch();
  assert.deepEqual(app.local, originalSettings);
});

test('a setup link saves the booking slug, produces booking links and leaves only the query in the address bar', async () => {
  const repo = fixture();
  const app = page(repo.network, null, 'owner.github.io', '', '2026-12-11T12:00:00Z', '#slug=%20example-hotel%20');
  await app.ready;
  assert.equal(app.state.slug, 'example-hotel');
  assert.equal(app.local['stayWatch.bookingSlug'], 'example-hotel');
  assert.match(booked(app).attrs.href, /booking\.profitroom\.com\/pl\/example-hotel\//);
  assert.deepEqual(app.history.calls, [[null, '/watch/?now=2026-12-11T12:00:00Z']]);
  assert.equal(app.location.hash, '');
});

test('an invalid setup link keeps the stored booking slug and still clears the hash', async () => {
  const repo = fixture();
  const app = page(repo.network, null, 'owner.github.io', '', '2026-12-11T12:00:00Z', '#slug=bad%20slug!');
  await app.ready;
  assert.equal(app.state.slug, 'example');
  assert.equal(app.local['stayWatch.bookingSlug'], 'example');
  assert.match(booked(app).attrs.href, /booking\.profitroom\.com\/pl\/example\//);
  assert.equal(app.location.hash, '');
  assert.equal(app.location.search, '?now=2026-12-11T12:00:00Z');
  assert.match(app.get('notes').textContent, /slug in that link isn't valid/);
});

test('a link that changes the stored booking slug says so, and repeating it does not', async () => {
  const app = page(fixture().network, null, 'owner.github.io', '', '2026-12-11T12:00:00Z', '#slug=example');
  await app.ready;
  assert.equal(app.state.notice, null);
  app.navigate('#slug=another-hotel');
  assert.match(app.get('notes').textContent, /now use the slug from that link/);
  app.state.notice = null;
  app.navigate('#slug=another-hotel');
  assert.equal(app.state.notice, null);
});

test('a hash without a booking slug stays in the address bar', async () => {
  const repo = fixture();
  const app = page(repo.network, null, 'owner.github.io', '', '2026-12-11T12:00:00Z', '#trips');
  await app.ready;
  assert.equal(app.state.slug, 'example');
  app.navigate('#trips=2');
  assert.equal(app.state.slug, 'example');
  assert.equal(app.location.hash, '#trips=2');
  assert.deepEqual(app.history.calls, []);
});

test('a setup link opened in an open tab applies without reloading and updates the settings popover', async () => {
  const repo = fixture();
  const app = page(repo.network);
  await app.ready;
  const reads = repo.reads.length;
  app.get('gear').dispatch();
  app.get('slugClear').dispatch();
  app.get('gear').dispatch();
  assert.equal(app.get('slugClear').hidden, true);
  app.navigate('#slug=example-hotel');
  assert.equal(app.state.slug, 'example-hotel');
  assert.equal(app.local['stayWatch.bookingSlug'], 'example-hotel');
  assert.equal(app.get('slug').value, 'example-hotel');
  assert.equal(app.get('slugClear').hidden, false);
  assert.match(booked(app).attrs.href, /\/pl\/example-hotel\//);
  assert.equal(app.location.hash, '');
  assert.equal(repo.reads.length, reads);
});

test('a setup link in sample mode applies to this page view only', async () => {
  const app = page(async file => response(fs.readFileSync(path.join(docs, file), 'utf8')), 'live',
                   'owner.github.io', '', '2026-12-11T12:00:00Z', '#slug=example-hotel');
  await app.ready;
  assert.equal(app.state.slug, 'example-hotel');
  assert.equal(app.local['stayWatch.bookingSlug'], 'example');
  assert.equal(app.location.search, '?now=2026-12-11T12:00:00Z&sample=live');
  assert.equal(app.location.hash, '');
});

test('testing the connected token updates editing controls after rejection and recovery', async () => {
  const repo = fixture();
  let rejected = false;
  const app = page((url, opts) => rejected ? response({}, 401) : repo.network(url, opts));
  await app.ready;
  app.get('repo').value = app.state.repo;
  rejected = true;
  await app.get('ghTest').dispatch();
  assert.equal(app.state.tokenInvalid, true);
  assert.equal(app.fields('edit|s').length, 0);
  rejected = false;
  await app.get('ghTest').dispatch();
  assert.equal(app.state.tokenInvalid, false);
  assert.equal(app.fields('edit|s').length, 1);
});

test('a 401 on the history request also disables editing until reconnection', async () => {
  const repo = fixture();
  repo.historyStatus = 401;
  const app = page(repo.network, null, 'custom.example', 'owner/watch');
  await app.ready;
  assert.equal(app.state.tokenInvalid, true);
  assert.equal(app.fields('edit|s').length, 0);
  assert.equal(app.state.historyFailed, true);
  assert.ok(booked(app));
});

test('a rejected scan or blob request cannot hide a verified change of party', async () => {
  for (const path of ['data/latest.json', '/git/blobs/']) {
    const repo = fixture();
    let reject = false;
    const app = page((url, opts) => reject && url.includes(path)
      ? response({}, 401) : repo.network(url, opts), null, 'custom.example', 'owner/watch');
    await app.ready;
    assert.ok(booked(app));
    repo.config.searches[0].adults = 3;
    repo.committed = '2026-12-11T11:00:00Z';
    reject = true;
    await app.refresh();
    assert.equal(app.state.tokenInvalid, true, path);
    assert.equal(app.state.config.searches[0].adults, 3, path);
    assert.equal(booked(app), undefined, path);
    assert.ok(app.state.pending);
  }
});

test('a token rejected while comparing commits disables further edits', async () => {
  const repo = fixture();
  const app = page((url, opts) => url.includes('/compare/') ? response({}, 401) : repo.network(url, opts));
  await app.ready;
  repo.head = 'next';
  repo.committed = '2026-12-11T11:00:00Z';
  repo.config.searches[0].adults = 4;
  await app.refresh();
  assert.equal(app.state.tokenInvalid, true);
  assert.equal(app.fields('edit|s').length, 0);
  assert.equal(booked(app), undefined);
});

test('an older token test cannot invalidate the result of a newer one', async () => {
  const repo = fixture();
  let release;
  const app = page((url, opts) => {
    if (url.endsWith('config.json') && !release) return new Promise(resolve => { release = resolve; });
    return repo.network(url, opts);
  });
  await app.ready;
  app.get('gear').dispatch();
  const slow = app.get('ghTest').dispatch();
  await app.get('ghTest').dispatch();
  release(response({}, 401));
  await slow;
  assert.equal(app.state.tokenInvalid, false);
  assert.match(app.get('ghStatus').textContent, /readable/);
  assert.ok(app.field('edit|s'));
});

test('a late successful token test cannot undo a rejection while saving', async () => {
  const repo = fixture(original, () => response({}, 401));
  let release;
  const app = page((url, opts) => {
    if (url.endsWith('config.json') && !release) return new Promise(resolve => { release = resolve; });
    return repo.network(url, opts);
  });
  await app.ready;
  app.get('gear').dispatch();
  const slow = app.get('ghTest').dispatch();
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Keep');
  await app.submit();
  assert.equal(app.state.tokenInvalid, true);
  release(response({}));
  await slow;
  assert.equal(app.state.tokenInvalid, true);
  assert.match(app.get('ghStatus').textContent, /rejected/);
  assert.equal(app.field('ed|name').value, 'Keep');
});

test('an older copy of the same scan cannot dismiss a known outage', async () => {
  const app = await connected();
  app.repo.snapshot.last_attempt = {at: '2026-12-11T11:00:00Z', status: 'unavailable'};
  await app.refresh();
  app.repo.apiError = 503;
  delete app.repo.snapshot.last_attempt;
  await app.refresh();
  assert.match(app.get('notes').textContent, /Latest scan unavailable/);
  app.repo.snapshot.scanned_at = '2026-12-11T12:00:00Z';
  await app.refresh();
  assert.equal(app.state.unavailable, null);
});

test('a later outage cannot hide a successful scan of the saved settings while polling', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.type('ed|under', '1100');
  await app.submit();
  app.repo.snapshot.searches[0].alert.under = 1100;
  app.repo.snapshot.config_revision = revision(app.repo.config);
  app.repo.snapshot.last_attempt = {at: '2026-12-11T15:00:00Z', status: 'unavailable'};
  await app.refresh();
  assert.equal(booked(app), undefined, 'the old scan still predates the save');
  app.repo.snapshot.scanned_at = '2026-12-11T12:05:00Z';
  await app.refresh();
  assert.ok(booked(app));
  assert.match(app.get('notes').textContent, /Latest scan unavailable.*last successful/);
  assert.equal(app.state.pending, null);
  assert.equal(app.timers.size, 0);
});

test('public refresh retires old booking links and can follow a second edit while waiting', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  assert.ok(booked(app));
  repo.config.searches[0].adults = 3;
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(app.timers.size, 1);
  repo.config.searches[0].adults = 4;
  repo.snapshot.searches[0].adults = 4;
  repo.snapshot.scanned_at = '2026-12-11T12:15:00Z';
  repo.snapshot.config_revision = revision(repo.config);
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=4/);
  assert.equal(app.timers.size, 0);
});

test('public refresh keeps verified prices across tracking edits but retires them for filter changes', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  assert.ok(booked(app));
  repo.config.tracked.push(trip);
  for (let poll = 0; poll < 2; poll++) {
    await app.refresh();
    assert.ok(booked(app));
    assert.match(card(app, trip), /Scanning/);
    assert.ok(app.state.pending);
    assert.equal(app.state.error, false);
  }
  repo.config.searches[0].rooms = ['Suite'];
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.deepEqual(app.state.config.searches[0].rooms, ['Suite']);
});

test('a stale Pages deployment cannot undo settings first seen while awaiting a scan', async () => {
  const repo = fixture({...original, adults: 3});
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  assert.ok(app.state.pending);
  repo.config.searches[0].adults = 2;
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.equal(app.state.config.searches[0].adults, 3);
  repo.config.searches[0].adults = 3;
  scanOf(repo, 3, '2026-12-11T12:05:00Z');
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
});

test('an older Pages scan cannot roll back settings when its own config is missing', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  repo.config.searches[0].adults = 3;
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  repo.config.searches[0].adults = 2;
  repo.snapshot.config_revision = 'older-config';
  repo.snapshot.scanned_at = '2026-12-11T08:00:00Z';
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
});

test('a delayed public deployment cannot roll back a settled search with an incompatible scan', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  assert.ok(booked(app));
  repo.config.searches[0].adults = 3;
  repo.snapshot.config_revision = 'older-config';
  repo.snapshot.scanned_at = '2026-12-11T08:00:00Z';
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 2);
  assert.match(booked(app).attrs.href, /r1_adults=2/);
  assert.equal(app.state.pending, null);
});

test('a stale public copy cannot restore the last deleted search while it awaits a scan', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  const searches = repo.config.searches;
  repo.config.searches = [];
  await app.refresh();
  assert.equal(app.state.config.searches.length, 0);
  repo.config.searches = searches;
  await app.refresh();
  assert.equal(app.state.config.searches.length, 0);
  assert.ok(!booked(app));
  repo.config.searches = [];
  // An intervening scan still used the old list. It dates this deployment
  // even though the results themselves cannot be shown.
  repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  await app.refresh();
  repo.config.searches = searches;
  repo.snapshot.scanned_at = '2026-12-11T10:30:00Z';
  await app.refresh();
  assert.equal(app.state.config.searches.length, 0);
  assert.ok(!booked(app));
  repo.config.searches = [];
  repo.snapshot.searches = [];
  repo.snapshot.scanned_at = '2026-12-11T12:05:00Z';
  repo.snapshot.config_revision = revision(repo.config);
  await app.refresh();
  assert.equal(app.state.pending, null);
  assert.equal(app.timers.size, 0);
});

test('a fallback uses the latest known GitHub commit time for the same saved settings', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.type('ed|under', '1250');
  await app.submit();
  const {repo} = app;
  repo.snapshot.searches[0].alert.under = 1250;
  repo.snapshot.config_revision = revision(repo.config);
  repo.snapshot.scanned_at = '2026-12-11T12:02:00Z';
  repo.committed = '2026-12-11T12:10:00Z';
  await app.refresh();
  assert.ok(!booked(app));
  repo.apiError = 503;
  await app.refresh();
  assert.ok(!booked(app));
  assert.ok(app.state.pending);
  repo.snapshot.scanned_at = '2026-12-11T12:15:00Z';
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.pending, null);
});

test('a save already made in another tab cannot be undone by intervening scan commits', async () => {
  const app = await connected();
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  app.repo.lineage.push('scan-only', app.repo.head = 'other-tab');
  await addAdult(app);
  assert.equal(app.repo.writes.length, 0);
  assert.equal(booked(app), undefined);
  app.repo.config.searches[0].adults = 2;
  app.repo.committed = '2026-12-11T09:00:00Z';
  for (const head of ['test-head', 'scan-only']) {
    app.repo.head = head;
    await app.refresh();
    assert.equal(app.state.config.searches[0].adults, 3);
    assert.equal(booked(app), undefined);
  }
  app.repo.head = 'other-tab';
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  scanOf(app.repo, 3, '2026-12-11T11:05:00Z');
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
  assert.equal(app.state.pending, null);
});

test('a newer GitHub configuration retires booking links even when its data was rolled back', async () => {
  const app = await connected();
  app.repo.lineage.push(app.repo.head = 'restored');
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  scanOf(app.repo, 3, '2026-12-11T08:30:00Z');
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.ok(app.state.pending);
  scanOf(app.repo, 3, '2026-12-11T11:10:00Z');
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
});

test('a remote search change cannot reuse a matching scan that predates the change', async () => {
  for (const pollFirst of [false, true]) {
    const app = await connected();
    const {repo} = app;
    repo.config.searches[0].adults = 3;
    repo.committed = '2026-12-11T11:00:00Z';
    if (pollFirst) await app.refresh();
    scanOf(repo, 3, '2026-12-11T10:30:00Z');
    await app.refresh();
    assert.ok(!booked(app));
    assert.ok(app.state.pending);
    await app.refresh();
    assert.ok(!booked(app));
    scanOf(repo, 3, '2026-12-11T11:05:00Z');
    await app.refresh();
    assert.match(booked(app).attrs.href, /r1_adults=3/);
    assert.equal(app.state.pending, null);
  }
});

test('opening during a search change keeps pre-edit prices hidden on later polls', async () => {
  const repo = fixture({...original, adults: 3});
  repo.committed = '2026-12-11T11:00:00Z';
  const app = page(repo.network);
  await app.ready;
  assert.ok(app.state.pending);
  assert.equal(booked(app), undefined);
  scanOf(repo, 3, '2026-12-11T10:30:00Z');
  await app.refresh();
  assert.equal(!!booked(app), false);
  scanOf(repo, 3, '2026-12-11T11:05:00Z');
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
  assert.equal(app.state.pending, null);
});

test('a remote tracking edit cannot restore prices hidden by a pending search edit', async () => {
  const app = await connected();
  for (const under of ['1250', '1200']) {
    app.field('edit|s').dispatch();
    app.type('ed|under', under);
    await app.submit();
  }
  const {repo} = app;
  assert.equal(booked(app), undefined);
  repo.config.tracked.push(trip);
  repo.committed = '2026-12-11T12:01:00Z';
  await app.refresh();
  assert.equal(app.state.config.tracked.length, 1);
  assert.equal(!!booked(app), false);
  assert.ok(app.state.pending);
  repo.snapshot.tracked.push(tripRow(trip, 70000));
  scanOf(repo, 2, '2026-12-11T12:05:00Z');
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.pending, null);
});

test('a change discovered on save also supersedes the config initially read from Pages', async () => {
  const repo = fixture();
  repo.apiError = 503;
  const app = page(repo.network);
  await app.ready;
  assert.equal(app.state.fromApi, false);
  repo.apiError = 0;
  repo.config.searches[0].adults = 3;
  await addAdult(app);
  assert.equal(repo.writes.length, 0);
  repo.config.searches[0].adults = 2;
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(booked(app), undefined);
});

test('an older API result cannot roll back a newer observation of the same settings', async () => {
  const app = await connected();
  app.repo.snapshot.scanned_at = '2026-12-11T09:30:00Z';
  await app.refresh();
  assert.equal(app.state.latest.scanned_at, '2026-12-11T10:00:00Z');
});

test('a late API read cannot undo a remote edit while its first scan is pending', async () => {
  const app = await connected();
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  await app.refresh();
  assert.equal(booked(app), undefined);
  app.repo.config.searches[0].adults = 2;
  app.repo.committed = '2026-12-11T09:00:00Z';
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  app.repo.snapshot.searches[0].adults = 3;
  app.repo.snapshot.scanned_at = '2026-12-11T12:05:00Z';
  app.repo.snapshot.config_revision = revision(app.repo.config);
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
});

test('an unavailable old config blob cannot keep links for a superseded party', async () => {
  const app = await connected();
  app.repo.config.searches[0].adults = 3;
  app.repo.committed = '2026-12-11T11:00:00Z';
  app.repo.blobError = 503;
  await app.refresh();
  assert.equal(booked(app), undefined);
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.ok(app.state.pending);
  assert.equal(app.timers.size, 1);
});

test('a blob with the wrong identity cannot pass off a filter change as a star', async () => {
  const repo = fixture();
  repo.config.searches[0].rooms = ['Suite'];
  repo.blobs.set(repo.snapshot.config_revision, require('../docs/js/config.js').encodeConfig(repo.config));
  const app = page(repo.network);
  await app.ready;
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
});

test('a missing API snapshot cannot erase a confirmed scan of the same config', async () => {
  const repo = fixture();
  let missing = false;
  const app = page((url, opts) => missing && url.includes('data/latest.json')
    ? response({}, 404) : repo.network(url, opts));
  await app.ready;
  assert.ok(booked(app));
  missing = true;
  await app.refresh();
  assert.ok(booked(app));
  assert.equal(app.state.error, true);
});

test('cancelling a conflicted draft reloads the remote party and retires stale booking links', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|adults|+').dispatch();
  app.repo.config.searches[0].adults = 4;
  await app.submit();
  assert.match(app.get('notes').textContent, /draft is still open/);
  assert.equal(app.state.draft.adults, 3);
  await app.field('ed|cancel').dispatch();
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.equal(booked(app), undefined);
  assert.doesNotMatch(app.get('notes').textContent, /draft is still open/);
  assert.equal(app.repo.writes.length, 0);
});

test('a refresh deferred while editing runs when the draft closes', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Unsaved name');
  app.repo.config.searches[0].adults = 4;
  await app.events.visibilitychange();
  assert.equal(app.state.draft.name, 'Unsaved name');
  await app.field('edit|s').dispatch();
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.equal(booked(app), undefined);
  assert.equal(app.repo.writes.length, 0);
});

test('a failed tracking change cannot swallow an in-flight refresh of the booking party', async () => {
  const repo = fixture();
  const delayed = Promise.withResolvers();
  let holdNext = false;
  const app = page(async (url, opts) => {
    if (holdNext) {
      holdNext = false;
      await delayed.promise;
    }
    return repo.network(url, opts);
  });
  await app.ready;
  repo.config.searches[0].adults = 4;
  repo.committed = '2026-12-11T11:00:00Z';
  holdNext = true;
  const old = app.refresh();
  await app.field('track|s|' + key).dispatch();
  delayed.resolve();
  await old;
  assert.equal(repo.writes.length, 0);
  assert.match(app.get('notes').textContent, /Stay changed/);
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
});

test('returning to the tab during a failed tracking save still refreshes the prices', async () => {
  const saving = Promise.withResolvers(), release = Promise.withResolvers();
  const app = await connected(original, async () => {
    saving.resolve();
    await release.promise;
    return response({}, 503);
  });
  const save = app.field('track|s|' + key).dispatch();
  await saving.promise;
  app.repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  Object.assign(app.repo.snapshot.searches[0].stays[0], {price: 80000, per_night: 40000});
  await app.events.visibilitychange();
  release.resolve();
  await save;
  assert.match(app.get('notes').textContent, /Couldn't save/);
  assert.equal(app.state.latest.searches[0].stays[0].price, 80000);
  assert.equal(app.state.config.tracked.length, 0);
});

test('dismissing a conflict notice does not cancel the refresh after editing', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.field('ed|adults|+').dispatch();
  app.repo.config.searches[0].adults = 4;
  await app.submit();
  const dismiss = [...app.get('notes').tree()].find(n => n.attrs['data-focus'] === 'dismiss');
  dismiss.dispatch();
  await app.field('ed|cancel').dispatch();
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.equal(booked(app), undefined);
});

test('saving an unchanged draft still picks up the scan deferred while editing', async () => {
  const app = await connected();
  app.field('edit|s').dispatch();
  app.repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  await app.events.visibilitychange();
  await app.submit();
  assert.equal(app.repo.writes.length, 0);
  assert.equal(app.state.latest.scanned_at, app.repo.snapshot.scanned_at);
});

test('a broken scan cannot hide an independently verified settings change', async () => {
  for (const broken of [response({}, 503), response('{'), response({searches: [null]})]) {
    const repo = fixture();
    let fail = false;
    const app = page((url, opts) => fail && url.includes('data/latest.json')
      ? broken.clone() : repo.network(url, opts));
    await app.ready;
    assert.ok(booked(app));
    repo.config.searches[0].adults = 3;
    repo.committed = '2026-12-11T11:00:00Z';
    fail = true;
    await app.refresh();
    assert.equal(app.state.config.searches[0].adults, 3);
    assert.ok(!booked(app));
    assert.ok(app.state.error);
    assert.equal(app.timers.size, 1);
    fail = false;
    repo.snapshot.searches[0].adults = 3;
    repo.snapshot.scanned_at = '2026-12-11T12:05:00Z';
    repo.snapshot.config_revision = revision(repo.config);
    await app.refresh();
    assert.match(booked(app).attrs.href, /r1_adults=3/);
    assert.equal(app.state.error, false);
  }
});

test('repeated fallback reads cannot roll back an API configuration', async () => {
  const app = await connected();
  app.repo.apiError = 503;
  await app.refresh();
  app.repo.config.searches[0].adults = 3;
  app.repo.snapshot.searches[0].adults = 3;
  app.repo.snapshot.config_revision = revision(app.repo.config);
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 2);
});

test('history follows the accepted scan, never a held or invalid copy', async () => {
  const app = await connected();
  app.repo.history = history(90000);
  await app.refresh();
  assert.deepEqual(app.state.history, app.repo.history);
  app.repo.apiError = 503;
  app.repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  app.repo.snapshot.searches[0].stays[0].price = 80000;
  app.repo.snapshot.searches[0].stays[0].per_night = 40000;
  app.repo.history = history(80000);
  const bytes = JSON.stringify(app.repo.history);
  app.repo.snapshot.history_revision = createHash('sha256').update(bytes).digest('hex');
  await app.refresh();
  assert.equal(app.state.history.group[key].at(-1)[1], 80000);
  app.repo.history = history(90000);
  await app.refresh();
  assert.deepEqual(app.state.history, {});
  assert.equal(app.state.historyFailed, true);
  delete app.repo.snapshot.history_revision;
  await app.refresh();
  assert.equal(app.state.historyFailed, true, 'legacy price mismatch');
  app.repo.historyStatus = 503;
  await app.refresh();
  assert.deepEqual(app.state.history, {});
  assert.ok(booked(app));
});

test('a matching tail cannot legitimize a later or invalid observation hidden earlier in history', async () => {
  const app = await connected();
  for (const when of ['2026-12-11T13:00:00Z', '2026-02-29T12:00:00Z', '2026-12-10T00:00:00']) {
    app.repo.history = history(90000);
    app.repo.history.group[key].unshift([when, 77000, null, null]);
    await app.refresh();
    assert.equal(app.state.historyFailed, true, when);
    assert.deepEqual(app.state.history, {});
    assert.ok(booked(app));
  }
});

test('a damaged history revision cannot bypass verification as a legacy snapshot', async () => {
  const repo = fixture();
  repo.history = history(90000);
  for (const invalid of ['', null, false, 0]) {
    repo.snapshot.history_revision = invalid;
    const app = page(repo.network);
    await app.ready;
    assert.ok(booked(app));
    assert.equal(app.state.historyFailed, true);
    assert.deepEqual(app.state.history, {});
  }
});

test('a verified history file must include a price series for every displayed stay', async () => {
  const app = await connected();
  app.repo.history = {group: {[key]: []}};
  app.repo.snapshot.history_revision = createHash('sha256').update(JSON.stringify(app.repo.history)).digest('hex');
  await app.refresh();
  assert.equal(app.state.historyFailed, true);
  assert.deepEqual(app.state.history, {});
  assert.ok(booked(app));
});

test('a sold-out chart describes current availability and keeps the original summer time', async () => {
  const repo = fixture();
  repo.snapshot.scanned_at = '2026-12-11T10:00:00+01:00';
  Object.assign(repo.snapshot.searches[0].stays[0], {price: null, sold_out: true, per_night: null, alert_match: false});
  repo.history = {group: {[key]: [
    ['2026-10-24T00:15:00+02:00', 90000, null, null],
    ['2026-12-11T09:00:00+01:00', null, null, null]
  ]}};
  const app = page(repo.network);
  await app.ready;
  app.nodes().find(n => n.attrs['data-row'] === 's|' + key).dispatch();
  const svg = app.nodes().find(n => n.attrs.class === 'chart');
  assert.match(svg.attrs['aria-label'], /sold out/i);
  assert.match(svg.textContent, /24\sOct/);
  svg.getBoundingClientRect = () => ({width: 400, height: 184, left: 0, top: 0});
  svg.handlers.keydown({key: 'Home', preventDefault() {}});
  assert.match(app.get('tipSub').textContent, /24\sOct\s00:15/);
});

test('a tooltip cannot keep showing the old price after its chart is replaced', async () => {
  const repo = fixture();
  repo.history = history(90000);
  const app = page(repo.network);
  await app.ready;
  app.nodes().find(n => n.attrs['data-row'] === 's|' + key).dispatch();
  const svg = app.nodes().find(n => n.attrs.class === 'chart');
  svg.getBoundingClientRect = () => ({width: 400, height: 184, left: 0, top: 0});
  svg.handlers.focus();
  assert.equal(app.get('tip').hidden, false);
  Object.assign(repo.snapshot.searches[0].stays[0], {price: 80000, per_night: 40000});
  repo.history = history(80000);
  repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  await app.refresh();
  assert.equal(app.get('tip').hidden, true);
});

test('bad rows do not crash the page and a failed fallback retains the previous full snapshot', async () => {
  const app = await connected();
  app.repo.apiError = 503;
  app.repo.snapshot.searches[0].stays = [null];
  await app.load();
  assert.ok(booked(app));
  assert.equal(app.state.error, true);
  const cold = page(app.repo.network);
  await cold.ready;
  assert.equal(cold.state.error, true);
  assert.equal(cold.state.latest, null);
});

test('unknown or different published repository blocks fallback without a Pages request', async () => {
  for (const host of ['owner.github.io', 'custom.example']) {
    const repo = fixture();
    repo.apiError = 503;
    const app = page(repo.network, null, host, 'owner/alternate');
    await app.ready;
    assert.equal(app.state.error, true);
    assert.equal(repo.reads.length, 0);
    assert.equal(app.state.latest, null);
  }
});

test('switching repositories discards a late response from the previous connection', async () => {
  const slow = Promise.withResolvers();
  const old = fixture();
  const next = fixture();
  next.config.searches[0].name = 'New';
  next.snapshot.config_revision = revision(next.config);
  const app = page(async (url, opts) => {
    if (url.includes('/owner/old/')) {
      await slow.promise;
      return old.network(url, opts);
    }
    return next.network(url, opts);
  }, null, 'owner.github.io', 'owner/old');
  app.get('repo').value = 'owner/new';
  await app.get('ghSave').dispatch();
  slow.resolve();
  await app.ready;
  assert.equal(app.state.repo, 'owner/new');
  assert.equal(app.state.config.searches[0].name, 'New');
  assert.ok(booked(app));
});

test('a price below the amount can still fail an additional alert filter', () => {
  const stay = {price: 60000, alert_match: false};
  assert.equal(heatTier(stay, 120000, 1200), 'great');
  assert.deepEqual(stayFlags(stay), []);
});

test('calendar colours are green only below the limit and end in red', () => {
  const tiers = prices => prices.map(price => heatTier({price: price * 100}, 120000, 1200));
  assert.deepEqual(tiers([900, 1079, 1080, 1199]), ['great', 'great', 'good', 'good']);
  assert.deepEqual(tiers([1200, 1319, 1320, 1499, 1500, 3000]), ['fair', 'fair', 'high', 'high', 'steep', 'steep']);
});

test('without a limit the cheapest stay is green', () => {
  const tiers = prices => prices.map(price => heatTier({price: price * 100}, 100000, null));
  assert.deepEqual(tiers([1000, 1049, 1050, 1099, 1100, 1250, 1500]),
    ['great', 'great', 'good', 'good', 'fair', 'high', 'steep']);
});

test('a scan without the scanner’s alert verdict is not shown', async () => {
  const repo = fixture();
  delete repo.snapshot.searches[0].stays[0].alert_match;
  const app = page(repo.network);
  await app.ready;
  assert.equal(app.state.latest, null);
  assert.equal(app.state.error, true);
  assert.equal(booked(app), undefined);
});

test('invalid comparison amounts cannot appear as discounts, drops or tracking records', async () => {
  for (const [field, value] of [['original', '123456'], ['previous_price', 2 ** 53], ['recent_lowest', 1.5],
                                ['first_price', -1], ['lowest_seen', -1]]) {
    const repo = fixture();
    repo.config.tracked = [trip];
    repo.snapshot.config_revision = revision(repo.config);
    repo.snapshot.tracked = [tripRow(trip, 70000)];
    const row = field === 'first_price' || field === 'lowest_seen'
      ? repo.snapshot.tracked[0] : repo.snapshot.searches[0].stays[0];
    row[field] = value;
    const app = page(repo.network);
    await app.ready;
    assert.equal(app.state.error, true, field);
    assert.equal(app.state.latest, null, field);
  }
});

test('the compact search picker and tabs share a selection and lock while editing', async () => {
  const app = page(async file => response(fs.readFileSync(path.join(docs, file), 'utf8')), 'many');
  await app.ready;
  const picker = app.field('search-picker');
  const searches = app.state.config.searches;
  assert.equal(picker.children.length, searches.length);
  const id = searches[1].id;
  picker.value = id;
  picker.dispatch('change');
  assert.equal(app.state.active, id);
  assert.equal(app.field('tab|' + id).attrs['aria-pressed'], 'true');
  app.field('edit|' + id).dispatch();
  assert.ok('disabled' in app.field('search-picker').attrs);
});

test('cancelling Add search returns to the search that was open', async () => {
  const app = page(async file => response(fs.readFileSync(path.join(docs, file), 'utf8')), 'many');
  await app.ready;
  const id = app.state.config.searches[1].id;
  app.field('tab|' + id).dispatch();
  app.field('add').dispatch();
  app.field('ed|cancel').dispatch();
  assert.equal(app.field('tab|' + id).attrs['aria-pressed'], 'true');
  assert.equal(app.state.active, id);
});

for (const sample of fs.readdirSync(path.join(docs, 'data-samples'))) {
  test('sample renders offline: ' + sample, async () => {
    const app = page(async file => {
      const fixture = path.join(docs, file);
      return fs.existsSync(fixture) ? response(fs.readFileSync(fixture, 'utf8')) : response(null, 404);
    }, sample);
    await app.ready;
    assert.equal(app.state.error, sample === 'broken');
    if (!['broken', 'firstrun'].includes(sample)) assert.ok(app.state.latest);
  });
}

test('a late read of the previous commit cannot cancel a more recent edit', async () => {
  const app = await connected();
  const old = structuredClone(app.repo.config);
  app.field('edit|s').dispatch();
  app.type('ed|name', 'Second version');
  await app.submit();
  const expected = app.state.pending.revision;
  app.repo.config = old;
  app.repo.committed = '2026-12-11T09:00:00Z';
  await app.refresh();
  assert.equal(app.state.pending.revision, expected);
  assert.equal(app.state.config.searches[0].name, 'Second version');
  assert.equal(booked(app), undefined);
});

test('expanded rows draw their verified history and release observers on close and reload', async () => {
  const app = await connected();
  app.repo.history = history(90000);
  await app.refresh();
  const row = () => app.nodes().find(n => n.attrs['data-row'] === 's|' + key);
  row().dispatch();
  assert.equal(app.observers.size, 1);
  assert.ok(app.nodes().some(n => n.tag === 'svg' && n.attrs['aria-label']?.includes('Price history')));
  row().dispatch();
  assert.equal(app.observers.size, 0);
  row().dispatch();
  await app.load();
  assert.equal(app.observers.size, 1);
  row().dispatch();
  assert.equal(app.observers.size, 0);
});

test('expanded histories do not transfer to unrelated repositories with the same keys', async () => {
  const app = await connected();
  app.repo.history = history(90000);
  await app.refresh();
  app.nodes().find(n => n.attrs['data-row'] === 's|' + key).dispatch();
  assert.equal(app.observers.size, 1);
  app.get('repo').value = 'owner/another';
  await app.get('ghSave').dispatch();
  assert.equal(app.observers.size, 0);
  assert.equal(app.field('stay|s|' + key).attrs['aria-expanded'], 'false');
});

// A successful PUT whose receipt has no commit: at most the content identity.
const receiptless = withSha => repo => {
  repo.config = repo.writes.at(-1);
  repo.committed = '2026-12-11T12:00:00Z';
  return response(withSha ? {content: {sha: revision(repo.config)}} : '');
};
const addAdult = async app => {
  app.field('edit|s').dispatch();
  app.field('ed|adults|+').dispatch();
  await app.submit();
};
const scanOf = (repo, adults, at) => {
  repo.snapshot.searches[0].adults = adults;
  repo.snapshot.scanned_at = at;
  repo.snapshot.config_revision = revision(repo.config);
};

test('a stale read cannot undo a save whose receipt has no commit time, even after a Pages load', async t => {
  let now;
  t.mock.method(Date, 'now', () => now);
  for (const clock of ['2026-12-11T11:00:00Z', '2026-12-11T12:30:00Z']) {
    now = Date.parse(clock);
    const repo = fixture(original, receiptless(true));
    const stale = fixture();
    let route = repo.network;
    const app = page((url, opts) => route(url, opts));
    repo.apiError = 503;
    await app.ready;
    assert.equal(app.state.fromApi, false);
    assert.ok(booked(app));
    repo.apiError = 0;
    await addAdult(app);
    assert.equal(repo.config.searches[0].adults, 3);
    route = stale.network;
    await app.refresh();
    assert.equal(app.state.config.searches[0].adults, 3, clock);
    assert.equal(app.state.pending?.revision, revision(repo.config));
    assert.equal(booked(app), undefined);
    assert.equal(app.timers.size, 1);
    route = repo.network;
    scanOf(repo, 3, '2026-12-11T12:05:00Z');
    await app.refresh();
    assert.match(booked(app).attrs.href, /r1_adults=3/, 'the matching revision still settles despite clock skew');
    assert.equal(app.state.pending, null);
  }
});

test('a delayed read of an edit merged into a receipt-less save cannot replace it', async () => {
  for (const withSha of [false, true]) {
    const repo = fixture(original, receiptless(withSha));
    const between = fixture({...original, top: 5});
    between.committed = '2026-12-11T10:00:00Z';
    between.snapshot.searches[0].top = 5;
    scanOf(between, 2, '2026-12-11T10:30:00Z');
    let route = repo.network;
    const app = page((url, opts) => route(url, opts));
    await app.ready;
    assert.ok(booked(app));
    repo.config.searches[0].top = 5; // Another editor saves between our load and our save.
    await addAdult(app);
    assert.deepEqual([repo.config.searches[0].adults, repo.config.searches[0].top], [3, 5]);
    route = between.network;
    await app.refresh();
    assert.equal(app.state.config.searches[0].adults, 3);
    assert.equal(booked(app), undefined);
    assert.ok(app.state.pending?.saved);
    route = repo.network;
    scanOf(repo, 3, '2026-12-11T12:05:00Z');
    repo.snapshot.searches[0].top = 5;
    await app.refresh();
    assert.match(booked(app).attrs.href, /r1_adults=3/);
  }
});

test('a verified config commit dates a receipt-less save even before its scan arrives', async () => {
  const app = await connected(original, receiptless(false));
  await addAdult(app);
  await app.refresh();
  assert.ok(app.state.pending);
  assert.equal(app.state.config.searches[0].adults, 3);
  app.repo.head = 'later-without-comparison';
  app.repo.committed = '2026-12-11T13:00:00Z';
  app.repo.config.searches[0].adults = 4;
  scanOf(app.repo, 4, '2026-12-11T13:05:00Z');
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.match(booked(app).attrs.href, /r1_adults=4/);
  assert.equal(app.state.pending, null);
});

test('GitHub ancestry orders configuration commits with inconsistent timestamps', async () => {
  const direct = await connected();
  direct.repo.lineage.push(direct.repo.head = 'merge');
  direct.repo.config.searches[0].adults = 3;
  direct.repo.committed = '2026-12-11T08:59:58Z';
  scanOf(direct.repo, 3, '2026-12-11T11:05:00Z');
  await direct.refresh();
  assert.match(booked(direct).attrs.href, /r1_adults=3/);
  assert.equal(direct.state.error, false);

  const app = await connected();
  const {repo} = app;
  const at = (head, adults, committed) => {
    repo.head = head;
    repo.config.searches[0].adults = adults;
    repo.committed = committed;
  };
  repo.lineage.push('merge');
  at('forced', 3, '2026-12-11T08:59:58Z');
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 2, 'unknown ancestry falls back to commit times');
  at('merge', 3, '2026-12-11T08:59:58Z');
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(booked(app), undefined);
  assert.ok(app.state.pending);
  at('test-head', 2, '2026-12-11T09:00:00Z');
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3, 'an older head cannot roll back the newer settings');
  assert.equal(booked(app), undefined);
  at('merge', 3, '2026-12-11T08:59:58Z');
  scanOf(repo, 3, '2026-12-11T11:05:00Z');
  await app.refresh();
  assert.match(booked(app).attrs.href, /r1_adults=3/);
  assert.equal(app.state.pending, null);
});

test('different settings committed in the same second are ordered even before the next scan', async () => {
  const repo = fixture();
  let comparisons = 0;
  const app = page((url, opts) => {
    if (url.includes('/compare/')) comparisons++;
    return repo.network(url, opts);
  });
  await app.ready;
  repo.lineage.push(repo.head = 'scan-only');
  repo.snapshot.scanned_at = '2026-12-11T11:00:00Z';
  await app.refresh();
  assert.equal(comparisons, 0);
  assert.match(booked(app).attrs.href, /r1_adults=2/);

  repo.lineage.push(repo.head = 'party-change');
  repo.config.searches[0].adults = 3;
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.equal(booked(app), undefined);

  repo.head = 'scan-only';
  repo.config.searches[0].adults = 2;
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 3);
  assert.ok(app.state.pending);
  assert.equal(booked(app), undefined);
});

test('the saved commit orders later reads even when their commit times disagree', async () => {
  const app = await connected(original, repo => {
    repo.config = repo.writes.at(-1);
    repo.committed = '2026-12-11T12:00:00Z';
    repo.lineage.push(repo.head = 'saved');
    return response({content: {sha: revision(repo.config)}, commit: {sha: 'saved', committer: {date: repo.committed}}});
  });
  const {repo} = app;
  await addAdult(app);
  const ours = revision(repo.config);
  Object.assign(repo, {head: 'test-head', committed: '2026-12-11T12:00:01Z'});
  repo.config.searches[0].adults = 2;
  await app.refresh();
  assert.equal(app.state.pending?.revision, ours, 'the replaced head cannot undo the save');
  repo.lineage.push(repo.head = 'other');
  repo.config.searches[0].adults = 4;
  repo.committed = '2026-12-11T11:59:59Z';
  await app.refresh();
  assert.equal(app.state.config.searches[0].adults, 4);
  assert.match(app.get('notes').textContent, /changed again/);
});

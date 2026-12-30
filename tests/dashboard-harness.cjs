// Exercise the real event handlers with a minimal DOM, deterministic timers and no network.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {mount} = require('../docs/js/app.js');
const {encodeConfig} = require('../docs/js/config.js');

function revision(config) {
  const bytes = Buffer.from(encodeConfig(config));
  return createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function response(data, status = 200) {
  return new Response(typeof data === 'string' ? data : JSON.stringify(data), {status});
}

class Element {
  constructor(tag = 'div', document = {}) {
    this.tag = tag;
    this.document = document;
    this.attrs = {};
    this.handlers = {};
    this.children = [];
    this.style = { setProperty() {} };
    this.classList = { toggle() {}, add() {}, remove() {} };
    this.clientWidth = 400;
    this.value = '';
    this.label = '';
  }
  get textContent() { return this.label + this.children.map(n => n.textContent).join(' '); }
  set textContent(value) { this.label = value || ''; this.children = []; }
  appendChild(node) { node.parent = this; this.children.push(node); return node; }
  querySelector(selector) { return [...this.tree()].find(n => n.className === selector.slice(1)); }
  insertAdjacentElement(where, node) {
    assert.equal(where, 'afterend');
    node.parent = this.parent;
    this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node);
  }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  setAttribute(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(event, fn) { this.handlers[event] = fn; }
  dispatch(event = 'click') {
    assert.ok(!('disabled' in this.attrs) && !this.disabled, 'Control is disabled');
    return this.handlers[event]({ target: this, preventDefault() {}, stopPropagation() {} });
  }
  focus() { this.document.activeElement = this; }
  scrollIntoView() {}
  querySelectorAll(selector) { return [...this.tree()].filter(node => selector.split(', ').includes(node.tag)); }
  *tree() {
    yield this;
    for (const child of this.children) yield* child.tree();
  }
}

function page(network, sample = null, host = 'owner.github.io', selectedRepo = '', now = '2026-12-11T12:00:00Z', hash = '') {
  const elements = new Map();
  function get(id) {
    if (!elements.has(id)) elements.set(id, new Element('div', document));
    return elements.get(id);
  }
  const nodes = () => [...get('app').tree()];
  const fields = key => nodes().filter(n => n.attrs['data-focus'] === key);
  const timers = new Map();
  let tick = 0;
  const token = 'github_pat_' + 'X'.repeat(28);
  const local = { 'stayWatch.githubToken': token, 'stayWatch.bookingSlug': 'example',
    'stayWatch.githubRepo': selectedRepo };
  const events = {};
  const windowEvents = {};
  const observers = new Set();
  const location = { hostname: host, pathname: '/watch/',
                     search: '?now=' + now + (sample ? '&sample=' + sample : ''), hash };
  const history = {
    state: null,
    calls: [],
    replaceState(state, title, url) {
      history.calls.push([state, url]);
      const next = new URL(url, 'https://' + host + location.pathname);
      Object.assign(location, {pathname: next.pathname, search: next.search, hash: next.hash});
      history.state = state;
    },
  };
  const document = {
    addEventListener(name, fn) { events[name] = fn; }, getElementById: get,
    createElement: tag => new Element(tag, document), createElementNS: (_, tag) => new Element(tag, document),
    createTextNode(value) { const node = new Element('text'); node.textContent = value; return node; },
    querySelectorAll: selector => nodes().filter(n => selector.slice(1, -1) in n.attrs),
  };
  const ctx = {
    ResizeObserver: class {
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    setTimeout(fn) { timers.set(++tick, fn); return tick; },
    clearTimeout(id) { timers.delete(id); },
    document,
    location,
    history,
    localStorage: { getItem: key => local[key], setItem: (k,v) => { local[k] = v; }, removeItem: k => { delete local[k]; } },
    addEventListener(name, fn) { (windowEvents[name] ??= []).push(fn); }, setInterval(fn) { events.minute = fn; },
    fetch: network,
  };
  get('pop').hidden = true; // Matches the initial settings dialog in index.html.
  const app = mount(ctx);
  function field(key) {
    const found = fields(key)[0];
    assert.ok(found, 'Missing dashboard control ' + key);
    return found;
  }
  function submit() { return nodes().find(node => node.tag === 'form').dispatch('submit'); }
  function type(key, value) {
    const input = field(key);
    input.value = value;
    input.dispatch('input');
  }
  function navigate(next) {
    location.hash = next;
    (windowEvents.hashchange || []).forEach(fn => fn({type: 'hashchange'}));
  }
  return {...app, document, get, field, fields, nodes, timers, observers, submit, type, events, local, location, history, navigate};
}

const key = '2027-01-08_2027-01-10';
const original = { id: 's', from: '2027-01-08', to: '2027-01-10', adults: 2, alert: { under: 1200 } };
const latest = {
  scanned_at: '2026-12-11T10:00:00Z', config_revision: 'A', tracked: [],
  searches: [{
    id: 's', window_start: original.from, window_end: original.to, name: '8 Jan – 10 Jan',
    adults: 2, nights: 2, top: 3, codes: [], alert: { under: 1200 }, history_key: 'group',
    stays: [{ key, check_in: original.from, check_out: original.to, nights: 2,
              price: 90_000, per_night: 45_000, sold_out: false, alert_match: true }],
  }],
};

function fixture(search = original, intercept) {
  const repo = {
    config: { version: 2, searches: [structuredClone(search)], tracked: [] },
    writes: [], reads: [], snapshot: structuredClone(latest), history: {},
    committed: '2026-12-11T09:00:00Z', head: 'test-head', blobs: new Map(),
    lineage: ['test-head'] // Heads in commit order, for the compare endpoint.
  };
  const keep = config => {
    const sha = revision(config);
    repo.blobs.set(sha, encodeConfig(config));
    return sha;
  };
  repo.snapshot.config_revision = keep({version: 2, searches: [original], tracked: []});
  repo.network = async (url, opts) => {
    keep(repo.config);
    const location = new URL(url, 'https://owner.github.io/watch/');
    if (location.pathname.endsWith('/commits')) {
      if (repo.apiError) return response({}, repo.apiError);
      return response([{sha: repo.head, commit: {committer: {date: repo.committed}}}]);
    }
    const compare = location.pathname.split('/compare/')[1];
    if (compare) {
      const [base, head] = compare.split('...').map(sha => repo.lineage.indexOf(decodeURIComponent(sha)));
      if (base < 0 || head < 0) return response({}, 404);
      return response({status: head > base ? 'ahead' : head < base ? 'behind' : 'identical'});
    }
    const blob = location.pathname.split('/git/blobs/')[1];
    if (blob) {
      assert.match(opts.headers.Accept, /raw/);
      if (repo.blobError) return response({}, repo.blobError);
      return repo.blobs.has(blob) ? response(repo.blobs.get(blob)) : response({}, 404);
    }
    const api = location.hostname === 'api.github.com';
    const file = location.pathname.split(api ? '/docs/' : '/watch/')[1];
    if (opts.method === 'PUT') {
      const body = JSON.parse(opts.body);
      const next = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      repo.writes.push(next);
      if (intercept) {
        const res = await intercept(repo);
        if (res) return res;
      }
      repo.config = next;
      repo.committed = '2026-12-11T12:00:00Z';
      return response({content: {sha: revision(next)}, commit: {committer: {date: repo.committed}}});
    }
    repo.reads.push({file, ref: location.searchParams.get('ref'), api});
    if (file === 'data/latest.json') return response(repo.snapshot);
    if (file === 'data/history.json') return response(repo.history, repo.historyStatus || 200);
    assert.equal(file, 'config.json');
    if (!api || opts.headers.Accept.includes('raw')) return response(encodeConfig(repo.config));
    return response({content: Buffer.from(encodeConfig(repo.config)).toString('base64'), sha: revision(repo.config)});
  };
  return repo;
}

async function connected(search, intercept) {
  const repo = fixture(search, intercept);
  const app = page(repo.network);
  await app.ready;
  assert.equal(app.get('app').attrs['aria-busy'], 'false');
  assert.equal(app.state.error, false, app.get('notes').textContent);
  return {...app, repo};
}

module.exports = {page, connected, fixture, key, original, response, revision};

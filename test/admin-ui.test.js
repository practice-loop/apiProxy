import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../public/admin/app.js', import.meta.url), 'utf8');

test('console fetches only page data, separates log filters and clears login state on exit', async () => {
  const fields = new Map();
  const select = id => {
    if (!fields.has(id)) fields.set(id, {
      value: '', classList: { toggle() {}, add() {}, remove() {} }, focus() {}, reset() {},
      replaceChildren() { this.innerHTML = ''; }, addEventListener(type, fn) { this[type] = fn; }
    });
    return fields.get(id);
  };
  const storage = new Map([['relayAdminToken', 'obsolete']]);
  const paths = [];
  const expiresAt = Date.now() + 3 * 60 * 60 * 1000;
  const timers = [];
  let release;
  const sandbox = vm.createContext({
    document: { querySelector: select, querySelectorAll: () => [], addEventListener() {} },
    window: { addEventListener() {} }, Headers, AbortController, DOMException,
    setTimeout(fn, delay) { timers.push(delay); }, clearTimeout() {}, setInterval() {}, clearInterval() {},
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, val) => storage.set(key, val), removeItem: key => storage.delete(key) },
    async fetch(url, options) {
      const path = url.slice('/admin/api'.length);
      paths.push(path);
      if (path === '/login') {
        assert.equal(JSON.parse(options.body).session, true);
        return Response.json({ token: 'session-only', expires_at: expiresAt });
      }
      assert.equal(options.headers.get?.('authorization') ?? options.headers.authorization, 'Session session-only');
      if (path.startsWith('/keys?')) await new Promise(resolve => { release = resolve; });
      if (path.includes('page=')) return Response.json({ data: [], page: 1, total: 0, page_size: 10 });
      return Response.json(path === '/fingerprints' ? { profiles: [] } : {});
    }
  });
  vm.runInContext(script, sandbox);
  assert.equal(storage.size, 0);
  select('#admin-username').value = 'admin';
  select('#admin-token').value = 'test-password';
  await select('#auth-form').submit({ preventDefault() {} });
  assert.equal(storage.get('relaySession'), 'session-only');
  assert.equal(Number(storage.get('relayExpires')), expiresAt);
  assert.ok(timers.some(ms => ms >= expiresAt - Date.now() && ms <= 3 * 60 * 60 * 1000));
  assert.ok(![...storage.values()].includes('test-password'));
  assert.deepEqual(paths.splice(0), ['/login', '/overview?recent=0', '/requests?page=1&page_size=10&q=']);
  const go = page => vm.runInContext(`navigatePage('${page}')`, sandbox);
  await go('upstreams');
  assert.deepEqual(paths.splice(0), ['/counts', '/upstreams?page=1&page_size=10&q=']);
  await go('routes');
  assert.deepEqual(paths.splice(0), ['/counts', '/routes?page=1&page_size=10&q=']);
  const stale = go('keys');
  vm.runInContext("state.queries.requests='term'", sandbox);
  await go('requests');
  release(); await stale;
  assert.deepEqual(paths.splice(0), ['/counts', '/keys?page=1&page_size=10&q=', '/counts', '/requests?page=1&page_size=10&q=term']);
  assert.equal(vm.runInContext('state.listResults.keys', sandbox), undefined);
  vm.runInContext(`state.requests = { page: 1, page_size: 10, total: 1, data: [{
    request_id: 'abc', public_model: '<m>', upstream_name: 'demo', client_ip: '2001:db8::1', streaming: true,
    first_byte_ms: 0, duration_ms: 2500, output_tokens_per_second: 6.25, created_at: 42, status: 200
  }] }; renderPage()`, sandbox);
  const html = select('#content').innerHTML;
  for (const field of ['2001:db8::1', '0 ms', '2.50 s', '6.25 tok/s', 'request-detail', '&lt;m&gt;']) assert.ok(html.includes(field), field);
  assert.doesNotMatch(html, /<m>|NaN/);
  assert.equal(vm.runInContext('rate({})', sandbox), '—');
  vm.runInContext('state.pageNo.requests=7', sandbox);
  await select('#content').change({ target: { dataset: { logFilter: 'status' }, value: 'error' } });
  assert.deepEqual(paths.splice(0), ['/counts', '/requests?page=1&page_size=10&q=term&status=error']);
  await go('overview');
  assert.deepEqual(paths.splice(0), ['/overview?recent=0', '/requests?page=1&page_size=10&q=']);
  await go('settings');
  assert.deepEqual(paths.splice(0), ['/counts', '/fingerprints']);
  await select('#logout-btn').click();
  assert.deepEqual(paths, ['/logout']);
  assert.equal(storage.size, 0);
  assert.equal(select('#content').innerHTML, '');
  assert.equal(select('.shell').inert, true);
});

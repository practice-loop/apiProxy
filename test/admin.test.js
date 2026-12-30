import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('admin password survives restart, lists paginate, route batches and channel switches affect access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-admin-'));
  const upstreamBodies = [];
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const body = bytes.length ? JSON.parse(Buffer.concat(bytes)) : {};
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [] }));
    upstreamRequests.push({ path: req.url, headers: req.headers });
    upstreamBodies.push(body);
    if (req.url.endsWith('/messages')) return res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }));
    if (req.url.endsWith('/responses')) return res.end(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', model: body.model, output: [], usage: { input_tokens: 3, output_tokens: 2 } }));
    res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const portProbe = http.createServer(); portProbe.listen(0, '127.0.0.1'); await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  let child;
  const start = async () => {
    child = spawn(process.execPath, ['src/server.js'], {
      cwd: process.cwd(), stdio: 'ignore',
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: join(dir, 'gateway.db'), MASTER_KEY: '', MASTER_KEY_FILE: join(dir, 'master-key'), ADMIN_API_KEY: 'abcdef', PROXY_API_KEY: 'admin-test-proxy-key', MODELS: '', UPSTREAM_BASE_URL: '', UPSTREAM_API_KEY: '' }
    });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`Gateway exited ${child.exitCode}`);
      try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* Startup. */ }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error('Gateway startup timed out');
  };
  const stop = async () => { if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); } };
  t.after(async () => { await stop(); await new Promise((resolve) => upstream.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  await start();
  let password = 'abcdef';
  const admin = (path, method = 'GET', body) => fetch(`${base}/admin/api${path}`, { method, headers: { authorization: `Bearer ${password}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const proxy = (path, body) => fetch(`${base}/v1${path}`, { method: 'POST', headers: { authorization: 'Bearer admin-test-proxy-key', 'content-type': 'application/json', 'user-agent': 'relay-test-client/1.0' }, body: JSON.stringify(body) });
  const login = async () => {
    const result = await admin('/login', 'POST', { username: 'admin', password, session: true });
    assert.equal(result.status, 200);
    const session = await result.json();
    assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
    const issuedAt = session.expires_at - 3 * 60 * 60 * 1000;
    // Compare with the server clock; HTTP Date has one-second precision.
    const serverTime = Date.parse(result.headers.get('date'));
    assert.ok(Math.abs(issuedAt - serverTime) < 1000, 'session expires three hours after issue');
    return session.token;
  };
  const withSession = (token, path = '/counts', method = 'GET') => fetch(`${base}/admin/api${path}`, {
    method, headers: { authorization: `Session ${token}` }
  });
  assert.deepEqual(await (await admin('/login', 'POST', { username: 'admin', password })).json(), { username: 'admin', authenticated: true });
  const first = await login();
  const second = await login();
  assert.notEqual(first, second);
  assert.equal((await withSession(first)).status, 200);
  assert.equal((await withSession(first, '/logout', 'POST')).status, 200);
  assert.equal((await withSession(first)).status, 401);
  assert.equal((await withSession(second)).status, 200);
  const response = await admin('/upstreams', 'POST', { name: 'test', protocol: 'openai', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'provider-secret', privacy_enabled: true });
  assert.equal(response.status, 201);
  const channel = await response.json();
  const routes = [];
  for (let i = 0; i < 12; i++) {
    const route = await admin('/routes', 'POST', { public_model: `public-${i}`, upstream_id: channel.id, upstream_model: `native-${i}` });
    assert.equal(route.status, 201); routes.push(await route.json());
  }
  const p1 = await (await admin('/routes?page=1&page_size=5')).json();
  const p2 = await (await admin('/routes?page=2&page_size=5')).json();
  assert.equal(p1.total, 12); assert.equal(p1.data.length, 5);
  assert.equal(p2.data.length, 5); assert.equal(p1.data.some((a) => p2.data.some((b) => a.id === b.id)), false);
  assert.equal((await admin('/routes?page=0')).status, 400);
  assert.equal((await (await admin('/routes?page=1&q=public-11')).json()).total, 1);
  assert.equal((await (await admin('/routes?page=99')).json()).data.length, 0);
  assert.equal((await admin('/routes/bulk', 'POST', { ids: [], action: 'delete' })).status, 400);
  const bulk = async (action) => {
    const result = await admin('/routes/bulk', 'POST', { ids: [routes[0].id, routes[1].id, routes[0].id], action });
    assert.equal(result.status, 200); assert.equal((await result.json()).changed, 2);
  };
  await bulk('disable');
  assert.equal((await proxy('/chat/completions', { model: 'public-0', messages: [] })).status, 403);
  await bulk('enable');
  const user = { model: 'public-0', messages: [{ role: 'user', content: 'phone 13812345678' }] };
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  assert.equal(upstreamBodies.at(-1).messages[0].content, 'phone 138****5678');
  assert.equal((await admin(`/upstreams/${channel.id}`, 'PUT', { ...channel, privacy_enabled: false })).status, 200);
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  assert.equal(upstreamBodies.at(-1).messages[0].content, 'phone 13812345678');
  const setProfile = async (fingerprint, extra_headers = null) => {
    const saved = await admin(`/upstreams/${channel.id}`, 'PUT', { ...channel, fingerprint, extra_headers });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).fingerprint, fingerprint);
  };
  assert.equal((await admin(`/upstreams/${channel.id}`, 'PUT', { ...channel, fingerprint: 'cline' })).status, 400);
  await setProfile('node');
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  assert.equal(upstreamRequests.at(-1).path, '/v1/chat/completions');
  assert.equal(upstreamRequests.at(-1).headers['user-agent'], undefined);
  assert.equal(upstreamRequests.at(-1).headers.authorization, 'Bearer provider-secret');
  await setProfile('node', { 'User-Agent': 'local-relay/1.0' });
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  assert.equal(upstreamRequests.at(-1).headers['user-agent'], 'local-relay/1.0');
  await setProfile('auto');
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  assert.equal(upstreamRequests.at(-1).headers['user-agent'], 'relay-test-client/1.0');
  assert.equal((await admin(`/upstreams/${channel.id}/enabled`, 'PATCH', { enabled: false })).status, 200);
  assert.equal((await proxy('/chat/completions', user)).status, 403);
  assert.equal((await admin(`/upstreams/${channel.id}/enabled`, 'PATCH', { enabled: true })).status, 200);
  assert.equal((await proxy('/chat/completions', user)).status, 200);
  const key = await (await admin('/keys', 'POST', { name: 'reusable', models: ['public-0'] })).json();
  assert.equal((await (await admin('/keys?page=1&page_size=1')).json()).data.length, 1);
  assert.equal((await (await admin('/upstreams?page=1&page_size=1')).json()).total, 1);
  assert.equal((await admin('/requests?status=unknown')).status, 400);
  assert.equal((await admin('/requests?protocol=unknown')).status, 400);
  const logs = await (await admin('/requests?page=1&page_size=2')).json();
  assert.equal(logs.data.length, 2); assert.ok(logs.total >= 5);
  const stats = await (await admin('/overview')).json();
  const compact = await (await withSession(second, '/overview?recent=0')).json();
  const { recent, ...overview } = stats;
  assert.equal(recent.length, logs.total);
  assert.deepEqual(compact, overview);
  const counters = await (await withSession(second)).json();
  assert.equal(counters.routes_enabled, stats.routes_enabled);
  assert.equal('recent' in counters || 'hourly' in counters, false);
  assert.equal(stats.by_status.reduce((sum, row) => sum + row.requests, 0), stats.requests_24h);
  assert.equal(stats.hourly.length, 24);
  assert.ok(stats.hourly.some((row) => row.requests > 0));
  assert.ok(stats.by_model.some((row) => row.name === 'public-0' && row.input_tokens >= 3));
  for (const protocol of ['responses', 'anthropic']) {
    const nativeChannel = await (await admin('/upstreams', 'POST', { name: protocol, protocol, base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'provider-secret', privacy_enabled: true })).json();
    assert.equal((await admin('/routes', 'POST', { public_model: protocol, upstream_id: nativeChannel.id, upstream_model: `native-${protocol}` })).status, 201);
    const input = protocol === 'responses'
      ? { model: protocol, input: 'phone 13812345678', previous_response_id: 'resp_prior', store: true, include: ['reasoning.encrypted_content'] }
      : { model: protocol, max_tokens: 40, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'prior thought', signature: 'sig13812345678' }, { type: 'text', text: 'phone 13812345678', cache_control: { type: 'ephemeral' } }] }], top_k: 5 };
    const result = await proxy(protocol === 'responses' ? '/responses' : '/messages', input);
    assert.equal(result.status, 200); assert.equal((await result.json()).model, protocol);
    const sent = upstreamBodies.at(-1);
    if (protocol === 'responses') {
      assert.equal(sent.previous_response_id, 'resp_prior'); assert.equal(sent.store, true);
      assert.equal(sent.input, 'phone 138****5678'); assert.deepEqual(sent.include, ['reasoning.encrypted_content']);
    } else {
      assert.equal(sent.top_k, 5); assert.equal(sent.messages[0].content[0].signature, 'sig13812345678');
      assert.equal(sent.messages[0].content[1].text, 'phone 138****5678');
      assert.deepEqual(sent.messages[0].content[1].cache_control, { type: 'ephemeral' });
    }
  }
  await bulk('delete');
  assert.equal((await proxy('/chat/completions', user)).status, 403);
  assert.equal((await admin('/settings/admin-password', 'PUT', { current_password: password, new_password: '12345' })).status, 400);
  assert.equal((await admin('/settings/admin-password', 'PUT', { current_password: 'wrong', new_password: '123456' })).status, 400);
  assert.equal((await admin('/settings/admin-password', 'PUT', { current_password: password, new_password: '123456' })).status, 200);
  assert.equal((await admin('/overview')).status, 401);
  assert.equal((await withSession(second)).status, 401);
  password = '123456';
  assert.equal((await admin('/overview')).status, 200);
  const third = await login();
  await stop(); await start();
  assert.equal((await withSession(third)).status, 401);
  assert.equal((await admin('/overview')).status, 200);
  const copy = await admin(`/keys/${key.id}/copy`, 'POST');
  assert.equal(copy.status, 200); assert.equal((await copy.json()).token, key.token);
  password = 'abcdef'; assert.equal((await admin('/overview')).status, 401);
});

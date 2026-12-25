import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('gateway restart does not probe upstream model endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-no-upstream-probe-'));
  const upstreamRequests = [];
  const upstream = http.createServer((req, res) => {
    upstreamRequests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{
      id: 'test-model', owned_by: 'internal-provider', display_name: 'internal-name',
      supported_reasoning_levels: ['low','high','xhigh','max'].map(effort => ({ effort, description: 'internal-description' })),
      default_reasoning_level: 'high'
    }, { id: 'other-model', capabilities: { effort: {
      supported: true, high: { supported: true }, xhigh: { supported: true }, max: { supported: false }
    } } }, { id: 'hidden-model' }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const database = join(dir, 'gateway.db');
  let gateway;
  const startGateway = async () => {
    gateway = spawn(process.execPath, ['src/server.js'], {
      cwd: process.cwd(), stdio: 'ignore',
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: database, MASTER_KEY: 'test-master-key', ADMIN_API_KEY: 'probe-test-password', PROXY_API_KEY: 'fixture-model-client' }
    });
    await waitFor(async () => {
      if (gateway.exitCode !== null) throw new Error(`Gateway exited with ${gateway.exitCode}`);
      try { return (await fetch(`${base}/healthz`)).ok; } catch { return false; }
    }, 'gateway startup');
  };
  const stopGateway = async () => {
    if (!gateway || gateway.exitCode !== null) return;
    const exited = once(gateway, 'exit');
    gateway.kill();
    await exited;
  };
  t.after(async () => {
    await stopGateway();
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  await startGateway();
  const created = await fetch(`${base}/admin/api/upstreams`, {
    method: 'POST',
    headers: { authorization: 'Bearer probe-test-password', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Model catalog', protocol: 'responses', base_url: `http://127.0.0.1:${upstream.address().port}/v1`, api_key: 'provider-test-key' })
  });
  assert.equal(created.status, 201);
  await waitFor(() => upstreamRequests.length === 1, 'explicit model discovery after channel creation');
  assert.deepEqual(upstreamRequests, ['/v1/models']);

  const channel = await created.json();
  const admin = (path, body) => fetch(`${base}/admin/api${path}`, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer probe-test-password', 'content-type': 'application/json' },
    body: body && JSON.stringify(body)
  });
  const models = (path = '') => fetch(`${base}/v1/models${path}`, { headers: { authorization: 'Bearer fixture-model-client' } });
  await waitFor(async () => (await (await admin(`/upstreams/${channel.id}/models`)).json()).data.length === 3, 'saved catalog');
  assert.deepEqual((await (await models()).json()).data, []);
  const route = async id => {
    const result = await admin('/routes', { upstream_id: channel.id, upstream_model: id, public_model: 'public-alias' });
    assert.equal(result.status, 201);
    return result.json();
  };
  await route('test-model');
  const checkAlias = async () => {
    const list = (await (await models()).json()).data;
    assert.deepEqual(list.map(m => m.id), ['public-alias']);
    const detail = await (await models('/public-alias')).json();
    assert.deepEqual(detail, list[0]);
    assert.deepEqual(detail.supported_reasoning_efforts, ['low', 'high', 'xhigh', 'max']);
    assert.deepEqual(detail.supported_reasoning_levels.map(item => item.effort), detail.supported_reasoning_efforts);
    assert.equal(detail.default_reasoning_level, 'high');
    assert.equal(detail.reasoning, true);
    assert.doesNotMatch(JSON.stringify(detail), /internal-|test-model|other-model|hidden-model/);
    assert.equal((await models('/test-model')).status, 404);
  };
  await checkAlias();
  const extra = await route('other-model');
  assert.deepEqual((await (await models('/public-alias')).json()).supported_reasoning_efforts, ['high', 'xhigh']);
  const unknown = await route('no-metadata');
  assert.deepEqual(await (await models('/public-alias')).json(), { id: 'public-alias', object: 'model', created: 0, owned_by: 'gateway' });
  assert.equal((await admin('/routes/bulk', { action: 'disable', ids: [extra.id, unknown.id] })).status, 200);
  await checkAlias();
  await stopGateway();
  await startGateway();
  await checkAlias();
  await delay(1800);
  assert.deepEqual(upstreamRequests, ['/v1/models']);
});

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
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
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
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: database, MASTER_KEY: 'test-master-key', ADMIN_API_KEY: 'probe-test-password', PROXY_API_KEY: '' }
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

  await stopGateway();
  await startGateway();
  await delay(1800);
  assert.deepEqual(upstreamRequests, ['/v1/models']);
});

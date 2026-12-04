import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const exec = promisify(execFile);

test('Railway-style public binding uses PORT and preserves SQLite and generated master key across restarts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-deployment-'));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = {
    ...process.env, HOST: '0.0.0.0', PORT: String(port),
    ADMIN_API_KEY: randomBytes(32).toString('hex'),
    PROXY_API_KEY: randomBytes(32).toString('hex'),
    DATABASE_PATH: join(dir, 'gateway.db'),
    MASTER_KEY_FILE: join(dir, 'gateway.db.master-key'), MASTER_KEY: '',
    UPSTREAM_BASE_URL: '', UPSTREAM_API_KEY: '', MODELS: ''
  };
  const url = `http://127.0.0.1:${port}`;
  let child;
  let logs = '';
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  async function start() {
    logs = '';
    child = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { logs += chunk; });
    child.stderr.on('data', (chunk) => { logs += chunk; });
    child.on('error', (error) => { logs += error.message; });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, logs);
      try {
        const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(300) });
        if (response.ok) return;
      } catch { /* startup */ }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.fail(`Startup timed out: ${logs}`);
  }
  await start();
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { status: 'ok' });
  await exec(process.execPath, ['scripts/healthcheck.mjs'], { env });
  const headers = { authorization: `Bearer ${env.ADMIN_API_KEY}`, 'content-type': 'application/json' };
  const response = await fetch(`${url}/admin/api/upstreams`, {
    method: 'POST', headers,
    body: JSON.stringify({ name: 'persisted-channel', base_url: 'https://example.com/v1', protocol: 'raw', api_key: randomBytes(24).toString('hex'), enabled: false })
  });
  assert.equal(response.status, 201);
  const saved = await response.json();
  const masterKey = readFileSync(env.MASTER_KEY_FILE, 'utf8');
  await stop();
  await assert.rejects(exec(process.execPath, ['scripts/healthcheck.mjs'], { env }), (error) => error.code === 1);
  await start();
  const listed = await (await fetch(`${url}/admin/api/upstreams`, { headers })).json();
  assert.ok(listed.data.some((upstream) => upstream.id === saved.id && upstream.name === 'persisted-channel'));
  assert.equal(readFileSync(env.MASTER_KEY_FILE, 'utf8'), masterKey);
});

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

const railwayDeployment = (keyMode) => async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-deployment-'));
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = {
    ...process.env, HOST: '0.0.0.0', PORT: String(port),
    ADMIN_API_KEY: keyMode === 'default-admin' || keyMode === 'one-click' ? '' : randomBytes(32).toString('hex'),
    PROXY_API_KEY: keyMode === 'one-click' ? '' : randomBytes(32).toString('hex'),
    DATABASE_PATH: join(dir, 'gateway.db'),
    MASTER_KEY_FILE: join(dir, 'gateway.db.master-key'), MASTER_KEY: keyMode === 'template-variable' ? randomBytes(32).toString('hex') : '',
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
  const page = await fetch(`${url}/admin`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Relay/);
  const script = await fetch(`${url}/admin/app.js`);
  assert.equal(script.status, 200);
  const initialPassword = env.ADMIN_API_KEY || '123456';
  const headers = { authorization: `Bearer ${initialPassword}`, 'content-type': 'application/json' };
  const login = (username, password) => fetch(`${url}/admin/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  assert.equal((await login('admin', initialPassword)).status, 200);
  assert.equal((await login('other', initialPassword)).status, 401);
  assert.equal((await login('admin', 'wrong-password')).status, 401);
  const response = await fetch(`${url}/admin/api/upstreams`, {
    method: 'POST', headers,
    body: JSON.stringify({ name: 'persisted-channel', base_url: 'https://example.com/v1', protocol: 'raw', api_key: randomBytes(24).toString('hex'), enabled: false })
  });
  assert.equal(response.status, 201);
  const saved = await response.json();
  const routeResponse = await fetch(`${url}/admin/api/routes`, { method: 'POST', headers, body: JSON.stringify({ public_model: 'persisted-model', upstream_id: saved.id, upstream_model: 'native-model' }) });
  assert.equal(routeResponse.status, 201);
  assert.equal((await fetch(`${url}/admin/api/upstreams/${saved.id}/enabled`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: true }) })).status, 200);
  const keyResponse = await fetch(`${url}/admin/api/keys`, { method: 'POST', headers, body: JSON.stringify({ name: 'persisted-client', models: ['persisted-model'] }) });
  assert.equal(keyResponse.status, 201);
  const clientKey = await keyResponse.json();
  assert.equal((await fetch(`${url}/admin/api/upstreams/${saved.id}/enabled`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) })).status, 200);
  const passwordResponse = await fetch(`${url}/admin/api/settings/admin-password`, { method: 'PUT', headers, body: JSON.stringify({ current_password: initialPassword, new_password: '654321' }) });
  assert.equal(passwordResponse.status, 200);
  const masterKey = keyMode === 'generated-file' ? readFileSync(env.MASTER_KEY_FILE, 'utf8') : env.MASTER_KEY;
  await stop();
  await assert.rejects(exec(process.execPath, ['scripts/healthcheck.mjs'], { env }), (error) => error.code === 1);
  // A changed bootstrap variable must not replace the password stored in the volume.
  env.ADMIN_API_KEY = randomBytes(32).toString('hex');
  await start();
  assert.equal((await fetch(`${url}/admin/api/overview`, { headers })).status, 401);
  assert.equal((await login('admin', '654321')).status, 200);
  assert.equal((await login('admin', env.ADMIN_API_KEY)).status, 401);
  headers.authorization = 'Bearer 654321';
  const listed = await (await fetch(`${url}/admin/api/upstreams`, { headers })).json();
  assert.ok(listed.data.some((upstream) => upstream.id === saved.id && upstream.name === 'persisted-channel'));
  assert.equal(listed.data.find((upstream) => upstream.id === saved.id).enabled, false);
  const copied = await fetch(`${url}/admin/api/keys/${clientKey.id}/copy`, { method: 'POST', headers });
  assert.equal(copied.status, 200);
  assert.equal((await copied.json()).token, clientKey.token);
  const routes = await (await fetch(`${url}/admin/api/routes`, { headers })).json();
  assert.ok(routes.data.some((route) => route.public_model === 'persisted-model'));
  if (keyMode === 'generated-file') assert.equal(readFileSync(env.MASTER_KEY_FILE, 'utf8'), masterKey);
};

for (const keyMode of ['generated-file', 'template-variable', 'default-admin', 'one-click']) {
  test(`Railway ${keyMode} deployment preserves passwords, encrypted keys and SQLite across restarts`, railwayDeployment(keyMode));
}

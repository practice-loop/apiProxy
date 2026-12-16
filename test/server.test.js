import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve()));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitReady(url, child) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Gateway exited with ${child.exitCode}`);
    try { if ((await fetch(url)).ok) return; } catch { /* wait for listen */ }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('Gateway did not become ready');
}
async function adminFetch(base, adminKey, path, options = {}) {
  return fetch(`${base}/admin/api${path}`, {
    ...options,
    headers: { authorization: `Bearer ${adminKey}`, ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers }
  });
}

test('control plane manages encrypted upstreams, weighted routes and all-model client keys', async (t) => {
  const seen = [];
  let concurrentActive = 0;
  let concurrentPeak = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/v1/models' && req.method === 'GET') {
      const agent = req.headers['x-api-key'] ?? req.headers.authorization;
      const lists = {
        'Bearer channel-a-secret': ['model-a', 'model-a-mini', 'latency-slow', 'latency-fail'],
        'Bearer channel-b-secret': ['model-b', 'latency-fast'],
        'Bearer openai-native-secret': ['openai-native', 'openai-second'],
        'anthropic-native-secret': ['claude-native', 'claude-haiku']
      };
      const data = (lists[agent] ?? []).map((id) => ({ id, object: 'model', display_name: id.toUpperCase(), created: 1700000000 }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data }));
      return;
    }
    seen.push({ url: req.url, headers: req.headers, authorization: req.headers.authorization, apiKey: req.headers['x-api-key'], anthropicVersion: req.headers['anthropic-version'], userAgent: req.headers['user-agent'], body: body ? JSON.parse(body) : {} });
    if (seen.at(-1).body.model === 'latency-fail') {
      req.socket.destroy();
      return;
    }
    if (['latency-slow', 'latency-fast'].includes(seen.at(-1).body.model)) {
      const model = seen.at(-1).body.model;
      res.writeHead(200, { 'content-type': 'application/json' });
      setTimeout(() => {
        if (!res.destroyed) res.end(JSON.stringify({ id: `resp_${model}`, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: model }] }], usage: { input_tokens: 1, output_tokens: 1 } }));
      }, model === 'latency-fast' ? 8 : 70);
      return;
    }
    if (seen.at(-1).body.model === 'concurrency-upstream-model') {
      concurrentActive += 1;
      concurrentPeak = Math.max(concurrentPeak, concurrentActive);
      const content = seen.at(-1).body.input?.[0]?.content;
      const echo = typeof content === 'string' ? content : content?.[0]?.text ?? 'missing-input';
      setTimeout(() => {
        if (!res.destroyed) res.end(JSON.stringify({ id: `resp_${echo}`, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: echo }] }], usage: { input_tokens: 1, output_tokens: 1 } }));
        concurrentActive -= 1;
      }, 40);
      res.writeHead(200, { 'content-type': 'application/json' });
      return;
    }
    if (seen.at(-1).body.model === 'timeout-raw-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"tick"}}]}\n\n');
      const timer = setTimeout(() => { if (!res.destroyed) res.end('data: [DONE]\n\n'); }, 5000);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/v1/responses' && ['error-native', 'retry-native'].includes(seen.at(-1).body.model)) {
      if (seen.at(-1).body.model === 'retry-native') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '13' });
        res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit_error' } }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { message: 'native error object' } }));
      }
      return;
    }
    if (req.url === '/v1/responses' && req.headers.authorization === 'Bearer raw-native-secret' && seen.at(-1).body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: response.created\\ndata: {"type":"response.created","response":{"id":"resp_raw","status":"in_progress"}}\\n\\nevent: response.completed\\ndata: {"type":"response.completed","response":{"id":"resp_raw","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hello"}]}]}}\\n\\n');
      return;
    }
    if (req.url === '/v1/chat/completions' && req.headers.authorization === 'Bearer raw-native-secret') {
      if (seen.at(-1).body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ id: 'raw_chat_stream', object: 'chat.completion.chunk', model: 'raw-model', choices: [{ index: 0, delta: { content: 'raw chat stream' }, finish_reason: null }] })}\\n\\ndata: [DONE]\\n\\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'raw-chat', object: 'chat.completion', model: seen.at(-1).body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'raw chat' }, finish_reason: 'stop' }] }));
      }
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': req.headers.accept === 'text/event-stream' ? 'text/event-stream' : 'application/json' });
      if (seen.at(-1).body.stream) {
        res.end(`data: ${JSON.stringify({ id: 'chatcmpl_native', object: 'chat.completion.chunk', model: 'openai-native', choices: [{ index: 0, delta: { content: 'native stream' }, finish_reason: null }] })}\n\ndata: [DONE]\n\n`);
      } else {
        res.end(JSON.stringify({ id: 'chatcmpl_upstream', object: 'chat.completion', created: 20, model: 'openai-native', choices: [{ index: 0, message: { role: 'assistant', content: 'native OpenAI' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } }));
      }
      return;
    }
    if (req.url === '/v1/messages') {
      if (seen.at(-1).body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          ['message_start', { type: 'message_start', message: { id: 'msg_stream', usage: { input_tokens: 2 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'anthropic stream' } }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }],
          ['message_stop', { type: 'message_stop' }]
        ];
        res.end(events.map(([name, event]) => `event: ${name}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_anthropic', type: 'message', role: 'assistant', model: 'claude-native', stop_reason: 'end_turn', content: [{ type: 'text', text: 'native Anthropic' }], usage: { input_tokens: 5, output_tokens: 2 } }));
      }
      return;
    }
    if (req.url === '/v1/responses' && ['timeout-json', 'timeout-stream', 'timeout-native-stream'].includes(seen.at(-1).body.model)) {
      if (['timeout-stream', 'timeout-native-stream'].includes(seen.at(-1).body.model)) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_timeout","status":"in_progress"}}\n\n');
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"tick"}\n\n');
      }
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'completed', output: [] }));
        }
      }, 5000);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/v1/responses' && seen.at(-1).body.model === 'tool-final-only' && seen.at(-1).body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const response = { id: 'resp_tool_final', status: 'completed', output: [{ type: 'function_call', id: 'fc_tool', call_id: 'call_tool', name: 'weather', arguments: '{"city":"Paris"}' }], usage: { input_tokens: 5, output_tokens: 3 } };
      res.end(`event: response.created
data: {"type":"response.created","response":{"id":"resp_tool_final","status":"in_progress"}}

event: response.completed
data: ${JSON.stringify({ type: 'response.completed', response })}

`);
      return;
    }
    if (req.url === '/v1/responses' && req.headers.accept === 'text/event-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_stream","created_at":12,"model":"alpha","status":"in_progress"}}\n\n');
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"streamed"}\n\n');
      res.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_stream","created_at":12,"model":"alpha","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"streamed"}]}],"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `resp_${seen.length}`, object: 'response', created_at: 10, model: 'alpha', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  const gatewayPort = await unusedPort();
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  const tempDir = mkdtempSync(join(tmpdir(), 'relay-gateway-'));
  const adminKey = 'admin-test-token';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(gatewayPort),
      DATABASE_PATH: join(tempDir, 'gateway.db'),
      UPSTREAM_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
      UPSTREAM_API_KEY: 'legacy-upstream-secret', PROXY_API_KEY: 'legacy-client-secret',
      ADMIN_API_KEY: adminKey, MASTER_KEY: '',
      MODELS: 'alpha,beta', UPSTREAM_TIMEOUT_MS: '1200'
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(tempDir, { recursive: true, force: true });
  });
  await waitReady(`${gatewayUrl}/healthz`, child);

  const adminPage = await fetch(`${gatewayUrl}/admin`);
  assert.equal(adminPage.status, 200);
  const adminHtml = await adminPage.text();
  assert.match(adminHtml, /Relay 控制台/);
  assert.match(adminHtml, /color-scheme" content="light/);
  assert.match(adminHtml, /theme\.css/);
  const theme = await fetch(`${gatewayUrl}/admin/theme.css`);
  assert.equal(theme.status, 200);
  assert.match(theme.headers.get('content-type'), /text\/css/);
  const themeCss = await theme.text();
  assert.match(themeCss, /--primary: #234cc7/);
  assert.match(themeCss, /--paper: #fffdf7/);
  assert.match(themeCss, /--font-ui: Inter/);
  assert.match(themeCss, /\.skip-link:focus \{ transform: translateY\(0\); \}/);
  assert.match(themeCss, /prefers-reduced-motion: reduce/);
  assert.match(themeCss, /Georgia, 'Times New Roman', serif/);
  const adminScript = await fetch(`${gatewayUrl}/admin/app.js`);
  assert.equal(adminScript.status, 200);
  assert.match(adminScript.headers.get('content-type'), /javascript/);
  assert.equal(adminScript.headers.get('cache-control'), 'no-store');
  const adminScriptBody = await adminScript.text();
  assert.match(adminScriptBody, /REFRESH_INTERVAL_MS = 15000/);
  assert.match(adminScriptBody, /自动识别并补齐末尾 \/v1/);
  assert.equal((await fetch(`${gatewayUrl}/admin/api/overview`)).status, 401);
  assert.equal((await fetch(`${gatewayUrl}/admin/api/fingerprints`)).status, 401);
  assert.equal((await fetch(`${gatewayUrl}/admin/api/fingerprints/sync`, { method: 'POST' })).status, 401);
  const fingerprintStatus = await adminFetch(gatewayUrl, adminKey, '/fingerprints');
  assert.equal(fingerprintStatus.status, 200);
  const fingerprintData = await fingerprintStatus.json();
  assert.equal(fingerprintData.profiles.length, 18);
  assert.equal(fingerprintData.profiles.filter((item) => item.automatic).length, 11);
  assert.equal(fingerprintData.mode, 'manual');
  assert.equal((await adminFetch(gatewayUrl, adminKey, '/fingerprints/settings', { method: 'PUT', body: JSON.stringify({ enabled: false }) })).status, 404);
  const rejected = await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: 'Bearer wrong' } });
  assert.equal(rejected.status, 401);
  // Client-visible models require enabled routes; environment upstream model names are not exposed.
  const legacyModels = await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: 'Bearer legacy-client-secret' } });
  assert.deepEqual((await legacyModels.json()).data.map((model) => model.id), []);

  async function addUpstream(name, apiKey, protocol = 'responses', baseUrl = `http://127.0.0.1:${upstreamPort}/v1`, fingerprint = 'auto') {
    const response = await adminFetch(gatewayUrl, adminKey, '/upstreams', {
      method: 'POST', body: JSON.stringify({ name, protocol, base_url: baseUrl, api_key: apiKey, fingerprint })
    });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.equal(created.has_api_key, true);
    assert.equal('api_key' in created, false);
    assert.equal('api_key_enc' in created, false);
    return created;
  }
  const channelA = await addUpstream('Provider A', 'channel-a-secret');
  assert.equal(channelA.base_url, `http://127.0.0.1:${upstreamPort}/v1`);
  const channelB = await addUpstream('Provider B', 'channel-b-secret');
  const openaiChannel = await addUpstream('OpenAI Native', 'openai-native-secret', 'openai', `http://127.0.0.1:${upstreamPort}`, 'codex');
  assert.equal(openaiChannel.base_url, `http://127.0.0.1:${upstreamPort}/v1`);
  const anthropicChannel = await addUpstream('Anthropic Native', 'anthropic-native-secret', 'anthropic', `http://127.0.0.1:${upstreamPort}`, 'claude-code');
  assert.equal(anthropicChannel.base_url, `http://127.0.0.1:${upstreamPort}/v1`);
  const rawChannel = await addUpstream('Raw Native', 'raw-native-secret', 'raw');
  assert.equal(rawChannel.base_url, `http://127.0.0.1:${upstreamPort}/v1`);

  const discovered = await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(openaiChannel.id)}/discover`, { method: 'POST' });
  assert.equal(discovered.status, 200);
  const discoveredBody = await discovered.json();
  assert.deepEqual(discoveredBody.data.map((row) => row.model_id), ['openai-native', 'openai-second']);
  const anthropicDiscovered = await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(anthropicChannel.id)}/discover`, { method: 'POST' });
  const anthropicBody = await anthropicDiscovered.json();
  assert.deepEqual(anthropicBody.data.map((row) => row.model_id), ['claude-haiku', 'claude-native']);

  const listedChannels = await adminFetch(gatewayUrl, adminKey, '/upstreams');
  const channels = (await listedChannels.json()).data;
  assert.equal(channels.find((row) => row.id === openaiChannel.id).model_count, 2);
  const storedModels = await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(openaiChannel.id)}/models`);
  assert.equal((await storedModels.json()).data.length, 2);

  const imported = await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(openaiChannel.id)}/import`, { method: 'POST', body: '{}' });
  assert.equal(imported.status, 200);
  const importResult = await imported.json();
  assert.equal(importResult.created, 2);
  assert.equal(importResult.skipped, 0);
  const reimported = await (await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(openaiChannel.id)}/import`, { method: 'POST', body: '{}' })).json();
  assert.equal(reimported.created, 0);
  assert.equal(reimported.skipped, 2);
  const masterKeyFile = `${join(tempDir, 'gateway.db')}.master-key`;
  const generatedMasterKey = readFileSync(masterKeyFile, 'utf8').trim();
  assert.match(generatedMasterKey, /^[a-f0-9]{64}$/);
  assert.notEqual(generatedMasterKey, '');
  const disk = new DatabaseSync(join(tempDir, 'gateway.db'));
  const storedCredential = disk.prepare('SELECT api_key_enc FROM upstreams WHERE id=?').get(channelA.id).api_key_enc;
  assert.equal(storedCredential.includes('channel-a-secret'), false);
  assert.match(storedCredential, /^v1\./);
  disk.close();
  async function addRoute(upstreamId, upstreamModel, weight, publicModel = 'shared-model') {
    const response = await adminFetch(gatewayUrl, adminKey, '/routes', {
      method: 'POST', body: JSON.stringify({ public_model: publicModel, upstream_id: upstreamId, upstream_model: upstreamModel, weight })
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  await addRoute(channelA.id, 'model-a', 2);
  await addRoute(channelB.id, 'model-b', 1);
  await addRoute(openaiChannel.id, 'openai-native', 1, 'openai-model');
  await addRoute(anthropicChannel.id, 'claude-native', 1, 'anthropic-model');
  await addRoute(rawChannel.id, 'raw-model', 1, 'raw-model');
  await addRoute(channelA.id, 'model-a', 1, 'responses-native-alias');
  await addRoute(channelA.id, 'error-native', 1, 'responses-native-error');
  await addRoute(channelA.id, 'retry-native', 1, 'responses-native-retry');

  const keyResponse = await adminFetch(gatewayUrl, adminKey, '/keys', {
    method: 'POST', body: JSON.stringify({ name: 'restricted app', models: 'shared-model,openai-model,anthropic-model' })
  });
  assert.equal(keyResponse.status, 201);
  const clientKey = await keyResponse.json();
  assert.equal(clientKey.allowed_models, null);
  assert.equal(clientKey.routing_mode, 'weighted');
  assert.match(clientKey.token, /^gw_[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/);
  assert.equal('secret_hash' in clientKey, false);
  const copyKey = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(clientKey.id)}/copy`, { method: 'POST' });
  assert.equal(copyKey.status, 200);
  assert.equal((await copyKey.json()).token, clientKey.token);
  const copyKeyAgain = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(clientKey.id)}/copy`, { method: 'POST' });
  assert.equal(copyKeyAgain.status, 200);
  assert.equal((await copyKeyAgain.json()).token, clientKey.token);
  await addRoute(channelA.id, 'concurrency-upstream-model', 1, 'concurrency-alias');
  const parallelResults = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const marker = `parallel-${index}`;
    const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'concurrency-alias', messages: [{ role: 'user', content: marker }] })
    });
    const completion = await response.json();
    return { status: response.status, marker, content: completion.choices?.[0]?.message?.content };
  }));
  assert.equal(parallelResults.every((result) => result.status === 200 && result.content === result.marker), true, JSON.stringify(parallelResults.slice(0, 3)));
  assert.ok(concurrentPeak > 1, `same client key requests serialized: peak=${concurrentPeak}`);
  const keyDisk = new DatabaseSync(join(tempDir, 'gateway.db'));
  const storedHash = keyDisk.prepare('SELECT secret_hash FROM api_keys WHERE id=?').get(clientKey.id).secret_hash;
  assert.notEqual(storedHash, clientKey.token);
  assert.match(storedHash, /^[a-f0-9]{64}$/);
  // Simulate a pre-upgrade, model-scoped key: runtime auth still grants all enabled routes.
  keyDisk.prepare('UPDATE api_keys SET allowed_models=? WHERE id=?').run(JSON.stringify(['shared-model']), clientKey.id);
  keyDisk.close();
  const bulkKeysResponse = await adminFetch(gatewayUrl, adminKey, '/keys/bulk', {
    method: 'POST', body: JSON.stringify({ keys: [
      { name: 'bulk-one', models: ['shared-model'] },
      { name: 'bulk-two', models: ['openai-model', 'anthropic-model'] }
    ] })
  });
  assert.equal(bulkKeysResponse.status, 201);
  const bulkKeys = await bulkKeysResponse.json();
  assert.equal(bulkKeys.data.length, 2);
  assert.ok(bulkKeys.data.every((key) => key.token.startsWith('gw_')));
  const copiedBulkKey = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(bulkKeys.data[0].id)}/copy`, { method: 'POST' });
  assert.equal(copiedBulkKey.status, 200);
  assert.equal((await copiedBulkKey.json()).token, bulkKeys.data[0].token);
  const unselectedBulkKey = await adminFetch(gatewayUrl, adminKey, '/keys/bulk', {
    method: 'POST', body: JSON.stringify({ keys: [{ name: 'no-model-selection', models: ['not-configured-model'] }] })
  });
  assert.equal(unselectedBulkKey.status, 201);
  const unselectedBulkBody = await unselectedBulkKey.json();
  assert.equal(unselectedBulkBody.data[0].allowed_models, null);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(unselectedBulkBody.data[0].id)}`, { method: 'DELETE' })).status, 200);
  const legacyHidden = await adminFetch(gatewayUrl, adminKey, '/keys', { method: 'POST', body: JSON.stringify({ name: 'legacy-hidden' }) });
  assert.equal(legacyHidden.status, 201);
  const legacyHiddenKey = await legacyHidden.json();
  const hideDisk = new DatabaseSync(join(tempDir, 'gateway.db'));
  hideDisk.prepare('UPDATE api_keys SET secret_enc=NULL WHERE id=?').run(legacyHiddenKey.id);
  hideDisk.close();
  const legacyCopy = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(legacyHiddenKey.id)}/copy`, { method: 'POST' });
  assert.equal(legacyCopy.status, 200);
  const reissued = await legacyCopy.json();
  assert.equal(reissued.rotated, true);
  assert.notEqual(reissued.token, legacyHiddenKey.token);
  const legacyCopyAgain = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(legacyHiddenKey.id)}/copy`, { method: 'POST' });
  assert.equal((await legacyCopyAgain.json()).token, reissued.token);
  assert.equal((await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${legacyHiddenKey.token}` } })).status, 401);
  assert.equal((await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${reissued.token}` } })).status, 200);
  const keysVisible = await (await adminFetch(gatewayUrl, adminKey, '/keys')).json();
  assert.equal(keysVisible.data.some((item) => item.id === legacyHiddenKey.id), true);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(legacyHiddenKey.id)}`, { method: 'DELETE' })).status, 200);
  const purgeDisk = new DatabaseSync(join(tempDir, 'gateway.db'));
  assert.equal(purgeDisk.prepare('SELECT id FROM api_keys WHERE id=?').get(legacyHiddenKey.id), undefined);
  purgeDisk.close();
  const bulkDelete = await adminFetch(gatewayUrl, adminKey, '/keys/bulk/delete', {
    method: 'POST', body: JSON.stringify({ ids: bulkKeys.data.map((key) => key.id) })
  });
  assert.equal(bulkDelete.status, 200);
  assert.equal((await bulkDelete.json()).deleted, 2);
  const listedKeys = await (await adminFetch(gatewayUrl, adminKey, '/keys')).json();
  assert.equal(listedKeys.data.some((key) => bulkKeys.data.some((deleted) => deleted.id === key.id)), false);
  const scopedModels = await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${clientKey.token}` } });
  const testAliases = ['responses-native-alias', 'responses-native-error', 'responses-native-retry'];
  assert.deepEqual((await scopedModels.json()).data.map((model) => model.id), ['anthropic-model', 'concurrency-alias', 'openai-model', 'openai-native', 'openai-second', 'raw-model', ...testAliases, 'shared-model']);
  // An aliased upstream model no longer leaks its raw discovered name.
  const rawNameHidden = await fetch(`${gatewayUrl}/v1/models/claude-native`, { headers: { authorization: `Bearer ${clientKey.token}` } });
  assert.equal(rawNameHidden.status, 404);
  const rawNameDenied = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', messages: [{ role: 'user', content: 'raw name denied' }] })
  });
  assert.equal(rawNameDenied.status, 403);

  // A key created without model selection follows every current and future enabled route.
  const unrestrictedResponse = await adminFetch(gatewayUrl, adminKey, '/keys', { method: 'POST', body: JSON.stringify({ name: 'all models', models: [] }) });
  assert.equal(unrestrictedResponse.status, 201);
  const unrestrictedKey = await unrestrictedResponse.json();
  assert.equal(unrestrictedKey.allowed_models, null);
  const unrestrictedModelsBefore = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${unrestrictedKey.token}` } })).json();
  assert.deepEqual(unrestrictedModelsBefore.data.map((model) => model.id), ['anthropic-model', 'concurrency-alias', 'openai-model', 'openai-native', 'openai-second', 'raw-model', ...testAliases, 'shared-model']);
  const laterRoute = await addRoute(channelA.id, 'model-a-mini', 1, 'later-model');
  const unrestrictedModelsAfter = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${unrestrictedKey.token}` } })).json();
  assert.deepEqual(unrestrictedModelsAfter.data.map((model) => model.id), ['anthropic-model', 'concurrency-alias', 'later-model', 'openai-model', 'openai-native', 'openai-second', 'raw-model', ...testAliases, 'shared-model']);
  const allModelsAfter = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${clientKey.token}` } })).json();
  assert.equal(allModelsAfter.data.some((model) => model.id === 'later-model'), true);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(laterRoute.id)}`, { method: 'DELETE' })).status, 200);
  const bulkUnrestricted = await (await adminFetch(gatewayUrl, adminKey, '/keys/bulk', {
    method: 'POST', body: JSON.stringify({ keys: [{ name: 'bulk-unrestricted' }] })
  })).json();
  assert.equal(bulkUnrestricted.data.length, 1);
  assert.equal(bulkUnrestricted.data[0].allowed_models, null);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(bulkUnrestricted.data[0].id)}`, { method: 'DELETE' })).status, 200);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(unrestrictedKey.id)}`, { method: 'DELETE' })).status, 200);

  // Discovered upstream model IDs are internal: they are not listed and not routable.
  const discoveredCall = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku', messages: [{ role: 'user', content: 'raw discovered name must be denied' }] })
  });
  assert.equal(discoveredCall.status, 403);
  assert.equal((await discoveredCall.json()).error.code, 'model_route_required');
  const discoveredDetail = await fetch(`${gatewayUrl}/v1/models/claude-haiku`, { headers: { authorization: `Bearer ${clientKey.token}` } });
  assert.equal(discoveredDetail.status, 404);
  const deniedModel = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'alpha', messages: [{ role: 'user', content: 'denied' }] })
  });
  assert.equal(deniedModel.status, 403);
  const undiscoveredDenied = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'nonexistent-model', messages: [{ role: 'user', content: 'unrouted is denied' }] })
  });
  assert.equal(undiscoveredDenied.status, 403);
  const undiscoveredListed = await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${clientKey.token}` } });
  assert.equal((await undiscoveredListed.json()).data.some((model) => model.id === 'nonexistent-model'), false);

  const firstLegacy = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'alpha', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16 })
  });
  const completion = await firstLegacy.json();
  assert.equal(firstLegacy.status, 200);
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.choices[0].message.content, 'hello');
  assert.equal(seen.at(-1).url, '/v1/responses');
  assert.equal(seen.at(-1).authorization, 'Bearer legacy-upstream-secret');
  assert.equal(seen.at(-1).body.max_output_tokens, 16);

  const nativeResponsesStream = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'responses-native-alias', input: 'stream this', stream: true })
  });
  assert.equal(nativeResponsesStream.status, 200);
  const nativeResponsesText = await nativeResponsesStream.text();
  assert.match(nativeResponsesText, /"model":"responses-native-alias"/);
  assert.match(nativeResponsesText, /event: response.completed/);
  assert.equal(seen.at(-1).body.model, 'model-a');

  const nativeError = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'responses-native-error', input: 'error' })
  });
  assert.equal(nativeError.status, 502);
  assert.match((await nativeError.json()).error.message, /native error object/);

  const nativeRateLimit = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'responses-native-retry', input: 'retry' })
  });
  assert.equal(nativeRateLimit.status, 429);
  assert.equal(nativeRateLimit.headers.get('retry-after'), '13');

  const openaiResponse = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai-model', messages: [{ role: 'user', content: 'native openai' }], max_tokens: 14 })
  });
  const openaiCompletion = await openaiResponse.json();
  assert.equal(openaiResponse.status, 200, JSON.stringify(openaiCompletion));
  assert.equal(openaiCompletion.model, 'openai-model');
  assert.equal(openaiCompletion.choices[0].message.content, 'native OpenAI');
  assert.equal(seen.at(-1).url, '/v1/chat/completions');
  assert.equal(seen.at(-1).authorization, 'Bearer openai-native-secret');
  assert.equal(seen.at(-1).body.model, 'openai-native');
  assert.match(seen.at(-1).userAgent, /^codex_cli_rs\//);
  assert.equal(seen.at(-1).headers.originator, 'codex_cli_rs');

  const anthropicResponse = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'anthropic-model', messages: [{ role: 'system', content: 'You are concise' }, { role: 'user', content: 'native anthropic' }], max_tokens: 32 })
  });
  const anthropicCompletion = await anthropicResponse.json();
  assert.equal(anthropicResponse.status, 200);
  assert.equal(anthropicCompletion.model, 'anthropic-model');
  assert.equal(anthropicCompletion.choices[0].message.content, 'native Anthropic');
  assert.equal(anthropicCompletion.usage.total_tokens, 7);
  assert.equal(seen.at(-1).url, '/v1/messages');
  assert.equal(seen.at(-1).apiKey, 'anthropic-native-secret');
  assert.equal(seen.at(-1).anthropicVersion, '2023-06-01');
  assert.equal(seen.at(-1).authorization, undefined);
  assert.match(seen.at(-1).userAgent, /^claude-cli\//);
  assert.equal(seen.at(-1).headers['x-app'], 'cli');
  assert.match(seen.at(-1).headers['anthropic-beta'], /claude-code/);
  assert.equal(seen.at(-1).body.model, 'claude-native');
  assert.equal(seen.at(-1).body.system, 'You are concise');
  assert.equal(seen.at(-1).body.max_tokens, 32);

  const rawChatBody = { model: 'raw-model', messages: [{ role: 'user', content: 'keep chat shape' }], top_k: 3 };
  const rawChat = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' }, body: JSON.stringify(rawChatBody)
  });
  assert.equal(rawChat.status, 200);
  assert.equal(seen.at(-1).url, '/v1/chat/completions');
  assert.deepEqual(seen.at(-1).body, rawChatBody);
  assert.equal((await rawChat.json()).choices[0].message.content, 'raw chat');

  const rawChatStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'raw-model', messages: [{ role: 'user', content: 'stream untouched' }], stream: true })
  });
  assert.equal(rawChatStream.status, 200);
  assert.match(await rawChatStream.text(), /raw chat stream/);
  assert.equal(seen.at(-1).url, '/v1/chat/completions');

  const rawResponsesBody = { model: 'raw-model', input: 'keep original format', temperature: 0.2 };
  const rawResponses = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' }, body: JSON.stringify(rawResponsesBody)
  });
  assert.equal(rawResponses.status, 200);
  assert.equal(seen.at(-1).url, '/v1/responses');
  assert.deepEqual(seen.at(-1).body, rawResponsesBody);
  assert.equal((await rawResponses.json()).output[0].content[0].text, 'hello');

  const rawAnthropicBody = { model: 'raw-model', max_tokens: 10, messages: [{ role: 'user', content: 'keep blocks' }] };
  const rawAnthropic = await fetch(`${gatewayUrl}/v1/messages`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' }, body: JSON.stringify(rawAnthropicBody)
  });
  assert.equal(rawAnthropic.status, 200);
  assert.equal(seen.at(-1).url, '/v1/messages');
  assert.deepEqual(seen.at(-1).body, rawAnthropicBody);
  assert.equal(rawAnthropic.headers.get('content-type'), 'application/json');

  const rawStream = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'raw-model', input: 'stream raw bytes', stream: true })
  });
  const rawSse = await rawStream.text();
  assert.equal(rawStream.status, 200);
  assert.match(rawSse, /event: response.created/);
  assert.match(rawSse, /hello/);
  assert.equal(seen.at(-1).url, '/v1/responses');

  const openaiStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai-model', messages: [{ role: 'user', content: 'stream' }], stream: true })
  });
  const openaiSse = await openaiStream.text();
  assert.equal(openaiStream.status, 200);
  assert.match(openaiSse, /"model":"openai-model"/);
  assert.match(openaiSse, /native stream/);
  assert.match(openaiSse, /data: \[DONE\]/);

  const anthropicStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'anthropic-model', messages: [{ role: 'user', content: 'stream' }], stream: true, stream_options: { include_usage: true } })
  });
  const anthropicSse = await anthropicStream.text();
  assert.equal(anthropicStream.status, 200);
  assert.match(anthropicSse, /anthropic stream/);
  assert.match(anthropicSse, /"choices":\[\],"usage":\{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5\}/);
  assert.match(anthropicSse, /data: \[DONE\]/);

  const allModels = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: 'Bearer legacy-client-secret' } })).json();
  assert.deepEqual(allModels.data.map((model) => model.id), ['anthropic-model', 'concurrency-alias', 'openai-model', 'openai-native', 'openai-second', 'raw-model', ...testAliases, 'shared-model']);
  const discoveredModel = await fetch(`${gatewayUrl}/v1/models/claude-haiku`, { headers: { authorization: 'Bearer legacy-client-secret' } });
  assert.equal(discoveredModel.status, 404);
  const autoRouted = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku', messages: [{ role: 'user', content: 'no route means no access' }] })
  });
  assert.equal(autoRouted.status, 403);

  const unroutedPassthrough = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'brand-new-model', messages: [{ role: 'user', content: 'passthrough' }] })
  });
  assert.equal(unroutedPassthrough.status, 403);

  const startIndex = seen.length;
  for (let i = 0; i < 6; i++) {
    const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'shared-model', messages: [{ role: 'user', content: `call ${i}` }] })
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.model, 'shared-model');
  }
  const distributed = seen.slice(startIndex);
  assert.equal(distributed.length, 6);
  assert.equal(distributed.filter((item) => item.authorization === 'Bearer channel-a-secret').length, 4);
  assert.equal(distributed.filter((item) => item.authorization === 'Bearer channel-b-secret').length, 2);
  assert.equal(distributed.filter((item) => item.body.model === 'model-a').length, 4);
  assert.equal(distributed.filter((item) => item.body.model === 'model-b').length, 2);

  const passthrough = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json', 'user-agent': 'pi/0.9.4 (omp)', 'x-client-name': 'pi' },
    body: JSON.stringify({ model: 'alpha', messages: [{ role: 'user', content: 'ua check' }] })
  });
  assert.equal(passthrough.status, 200);
  assert.equal(seen.at(-1).userAgent, 'pi/0.9.4 (omp)');
  assert.equal(seen.at(-1).headers['x-client-name'], 'pi');

  const finalOnlyRoute = await addRoute(channelA.id, 'tool-final-only', 1, 'tool-final-only');
  const finalOnlyStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'tool-final-only', messages: [{ role: 'user', content: 'weather' }], stream: true })
  });
  const finalOnlyText = await finalOnlyStream.text();
  assert.equal(finalOnlyStream.status, 200);
  const toolChunks = finalOnlyText.split('\n\n').map((frame) => frame.split('\n').find((item) => item.startsWith('data: '))?.slice(6)).filter(Boolean).filter((data) => data !== '[DONE]').map((data) => JSON.parse(data));
  const finalTool = toolChunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? []);
  assert.equal(finalTool.map((call) => call.function?.arguments ?? '').join(''), '{"city":"Paris"}');
  assert.equal(toolChunks.some((chunk) => chunk.choices?.[0]?.finish_reason === 'tool_calls'), true);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(finalOnlyRoute.id)}`, { method: 'DELETE' })).status, 200);

  const timeoutJsonRoute = await addRoute(channelA.id, 'timeout-json', 1, 'timeout-json');
  const timeoutJson = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'timeout-json', messages: [{ role: 'user', content: 'wait' }] })
  });
  assert.equal(timeoutJson.status, 504);
  assert.equal((await timeoutJson.json()).error.code, 'upstream_timeout');
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(timeoutJsonRoute.id)}`, { method: 'DELETE' })).status, 200);

  const timeoutStreamRoute = await addRoute(channelA.id, 'timeout-stream', 1, 'timeout-stream');
  const timeoutStream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'timeout-stream', messages: [{ role: 'user', content: 'wait' }], stream: true })
  });
  assert.equal(timeoutStream.status, 200);
  const timeoutReader = timeoutStream.body.getReader();
  const timeoutDecoder = new TextDecoder();
  let timeoutText = '';
  for (;;) {
    const { done, value } = await timeoutReader.read();
    if (done) break;
    timeoutText += timeoutDecoder.decode(value, { stream: true });
  }
  timeoutText += timeoutDecoder.decode();
  assert.match(timeoutText, /"type":"upstream_timeout"/);
  assert.match(timeoutText, /\[DONE\]/);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(timeoutStreamRoute.id)}`, { method: 'DELETE' })).status, 200);

  const timeoutNativeRoute = await addRoute(channelA.id, 'timeout-native-stream', 1, 'timeout-native-alias');
  const timeoutNative = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'timeout-native-alias', input: 'wait', stream: true })
  });
  assert.equal(timeoutNative.status, 200);
  const nativeText = await timeoutNative.text();
  assert.match(nativeText, /event: response.failed/);
  assert.match(nativeText, /upstream_timeout/);
  assert.equal(nativeText.endsWith('\n\n'), true);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(timeoutNativeRoute.id)}`, { method: 'DELETE' })).status, 200);

  const timeoutRawRoute = await addRoute(rawChannel.id, 'timeout-raw-stream', 1, 'timeout-raw-alias');
  const timeoutRaw = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'timeout-raw-alias', messages: [{ role: 'user', content: 'wait' }], stream: true })
  });
  assert.equal(timeoutRaw.status, 200);
  const rawReader = timeoutRaw.body.getReader();
  let rawDone = false;
  while (!rawDone) ({ done: rawDone } = await rawReader.read());
  assert.equal(rawDone, true);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/routes/${encodeURIComponent(timeoutRawRoute.id)}`, { method: 'DELETE' })).status, 200);

  const timeoutRecords = await (await adminFetch(gatewayUrl, adminKey, '/requests?q=timeout-stream')).json();
  assert.equal(timeoutRecords.data.some((row) => row.status === 504), true);

  const streamed = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer legacy-client-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'alpha', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } })
  });
  const sse = await streamed.text();
  assert.equal(streamed.status, 200);
  assert.match(sse, /"content":"streamed"/);
  assert.match(sse, /"choices":\[\],"usage":\{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3\}/);
  assert.match(sse, /data: \[DONE\]/);
  assert.equal(seen.at(-1).body.stream, true);
  assert.equal('stream_options' in seen.at(-1).body, false);

  const overview = await adminFetch(gatewayUrl, adminKey, '/overview');
  const overviewBody = await overview.json();
  assert.equal(Array.isArray(overviewBody.upstreams_preview), true);
  assert.equal(overviewBody.upstreams_preview.length, 5);
  assert.equal(overviewBody.upstreams_preview.find((item) => item.id === rawChannel.id).effective_routes, 1);
  const stats = overviewBody;
  assert.equal(stats.upstreams_total, 5);
  assert.equal(stats.routes_enabled, 11);
  assert.equal(stats.keys_enabled, 1);
  assert.equal(stats.requests_24h >= 8, true);
  assert.equal(stats.recent.some((row) => row.public_model === 'shared-model'), true);

  const deleted = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(clientKey.id)}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
  const listedAfterDelete = await (await adminFetch(gatewayUrl, adminKey, '/keys')).json();
  assert.equal(listedAfterDelete.data.some((key) => key.id === clientKey.id), false);
  assert.equal((await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(clientKey.id)}/copy`, { method: 'POST' })).status, 404);
  const revokedCall = await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${clientKey.token}` } });
  assert.equal(revokedCall.status, 401);

  const exportResponse = await adminFetch(gatewayUrl, adminKey, '/settings/config');
  assert.equal(exportResponse.status, 200);
  const backup = await exportResponse.json();
  assert.equal(backup.format, 'relay-gateway-config');
  assert.equal(backup.version, 1);
  assert.equal(backup.upstreams.length, 5);
  assert.equal(backup.routes.length, 11);
  assert.equal(backup.upstreams.every((item) => !Object.hasOwn(item, 'api_key') && !Object.hasOwn(item, 'api_key_enc')), true);
  const credentialDb = new DatabaseSync(join(tempDir, 'gateway.db'));
  const credentialBefore = credentialDb.prepare('SELECT api_key_enc FROM upstreams WHERE id=?').get(channelA.id).api_key_enc;
  const merged = await adminFetch(gatewayUrl, adminKey, '/settings/config/import', { method: 'POST', body: JSON.stringify(backup) });
  if (merged.status !== 200) throw new Error(await merged.text());
  assert.equal((await merged.json()).routes, 11);
  const credentialAfter = credentialDb.prepare('SELECT api_key_enc FROM upstreams WHERE id=?').get(channelA.id).api_key_enc;
  credentialDb.close();
  assert.equal(credentialAfter, credentialBefore);

  const withoutCredential = {
    format: 'relay-gateway-config', version: 1,
    upstreams: [{ id: 'portable-source', name: 'Portable Provider', protocol: 'responses', base_url: 'https://portable-provider.example/v1', enabled: true }],
    routes: []
  };
  const missingCredential = await adminFetch(gatewayUrl, adminKey, '/settings/config/import', { method: 'POST', body: JSON.stringify(withoutCredential) });
  assert.equal(missingCredential.status, 400);
  assert.equal((await adminFetch(gatewayUrl, adminKey, '/upstreams')).status, 200);
  const portable = { ...withoutCredential, upstreams: [{ ...withoutCredential.upstreams[0], api_key: 'portable-provider-secret' }], routes: [{ id: 'source-route-id', public_model: 'portable-alias', upstream_id: 'portable-source', upstream_model: 'portable-model', weight: 2, enabled: true }] };
  const importedConfigResponse = await adminFetch(gatewayUrl, adminKey, '/settings/config/import', { method: 'POST', body: JSON.stringify(portable) });
  if (importedConfigResponse.status !== 200) throw new Error(await importedConfigResponse.text());
  const importedResult = await importedConfigResponse.json();
  assert.deepEqual(importedResult, { imported: true, upstreams: 1, routes: 1, speed_routes: 0 });
  const importedModels = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: 'Bearer legacy-client-secret' } })).json();
  assert.equal(importedModels.data.some((model) => model.id === 'portable-alias'), true);
  assert.equal(importedModels.data.some((model) => model.id === 'portable-model'), false);

  const directA = await addRoute(channelA.id, 'model-a', 1, 'gdmin');
  const directB = await addRoute(channelB.id, 'model-b', 1, 'gdmin');
  assert.equal(directA.public_model, 'gdmin');
  assert.equal(directB.public_model, 'gdmin');
  async function addSpeedRoute(upstreamId, upstreamModel, publicModel = 'gdmin') {
    const response = await adminFetch(gatewayUrl, adminKey, '/speed-routes', {
      method: 'POST', body: JSON.stringify({ public_model: publicModel, upstream_id: upstreamId, upstream_model: upstreamModel })
    });
    assert.equal(response.status, 201);
    return response.json();
  }
  const speedSlow = await addSpeedRoute(channelA.id, 'latency-slow');
  const speedFast = await addSpeedRoute(channelB.id, 'latency-fast');
  const duplicateSpeedRoute = await adminFetch(gatewayUrl, adminKey, '/speed-routes', {
    method: 'POST', body: JSON.stringify({ public_model: 'gdmin', upstream_id: channelA.id, upstream_model: 'latency-slow' })
  });
  assert.equal(duplicateSpeedRoute.status, 409);
  const groupedSpeedRoutes = await (await adminFetch(gatewayUrl, adminKey, '/speed-routes')).json();
  assert.equal(groupedSpeedRoutes.data.length, 1);
  assert.equal(groupedSpeedRoutes.data[0].public_model, 'gdmin');
  assert.deepEqual(groupedSpeedRoutes.data[0].members.map((route) => route.upstream_model).sort(), ['latency-fast', 'latency-slow']);
  const unknownSpeedModel = await adminFetch(gatewayUrl, adminKey, '/speed-routes', {
    method: 'POST', body: JSON.stringify({ public_model: 'gdmin', upstream_id: channelA.id, upstream_model: 'not-discovered' })
  });
  assert.equal(unknownSpeedModel.status, 400);
  const weightedKeyResponse = await adminFetch(gatewayUrl, adminKey, '/keys', {
    method: 'POST', body: JSON.stringify({ name: 'direct-mapping', routing_mode: 'weighted' })
  });
  assert.equal(weightedKeyResponse.status, 201);
  const weightedKey = await weightedKeyResponse.json();
  const fastestKeyResponse = await adminFetch(gatewayUrl, adminKey, '/keys', {
    method: 'POST', body: JSON.stringify({ name: 'latency-first', routing_mode: 'fastest' })
  });
  assert.equal(fastestKeyResponse.status, 201);
  const fastestKey = await fastestKeyResponse.json();
  assert.equal(fastestKey.routing_mode, 'fastest');
  const directModels = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${weightedKey.token}` } })).json();
  const fastestModels = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${fastestKey.token}` } })).json();
  assert.equal(directModels.data.some((model) => model.id === 'gdmin'), true);
  assert.equal(fastestModels.data.some((model) => model.id === 'gdmin'), true);
  assert.equal(fastestModels.data.some((model) => model.id === 'shared-model'), false);
  for (let index = 0; index < 8; index += 1) {
    const response = await fetch(`${gatewayUrl}/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${fastestKey.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gdmin', input: 'train-latency' })
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  const metricDb = new DatabaseSync(join(tempDir, 'gateway.db'));
  const metrics = metricDb.prepare(`SELECT r.upstream_model, l.sample_count, l.ewma_ms FROM speed_latency l
    JOIN speed_routes r ON r.id=l.route_id WHERE r.public_model='gdmin' ORDER BY r.upstream_model`).all();
  assert.equal(metrics.length, 2, JSON.stringify(metrics));
  assert.ok(metrics.every((row) => row.sample_count >= 3), JSON.stringify(metrics));
  const best = metrics.reduce((a, b) => a.ewma_ms < b.ewma_ms ? a : b);
  assert.equal(best.upstream_model, 'latency-fast');
  assert.ok(metrics.find((row) => row.upstream_model === 'latency-fast').ewma_ms < metrics.find((row) => row.upstream_model === 'latency-slow').ewma_ms);
  metricDb.close();
  const beforeFastCall = seen.length;
  const fastResponse = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${fastestKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gdmin', input: 'select-fast' })
  });
  assert.equal(fastResponse.status, 200);
  await fastResponse.arrayBuffer();
  const fastRequest = seen.slice(beforeFastCall);
  assert.equal(fastRequest.filter((entry) => entry.body.model.startsWith('latency-')).length, 1);
  assert.equal(fastRequest.some((entry) => entry.body.model === 'latency-fast'), true);
  assert.equal(fastRequest.some((entry) => entry.body.model === 'latency-slow'), false);

  const failoverSlow = await addSpeedRoute(channelA.id, 'latency-fail', 'failover-model');
  const failoverFast = await addSpeedRoute(channelB.id, 'latency-fast', 'failover-model');
  let outageObserved = false;
  for (let attempt = 0; attempt < 6 && !outageObserved; attempt += 1) {
    const response = await fetch(`${gatewayUrl}/v1/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${fastestKey.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'failover-model', input: 'observe-provider-failure' })
    });
    if (response.status === 502) outageObserved = true;
    else { assert.equal(response.status, 200); await response.arrayBuffer(); }
  }
  assert.equal(outageObserved, true, 'the first request assigned to the disconnected provider returns its actual 502 without replay');
  const afterOutageStart = seen.length;
  const afterOutage = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${fastestKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'failover-model', input: 'next-request-uses-live-provider' })
  });
  assert.equal(afterOutage.status, 200);
  await afterOutage.arrayBuffer();
  assert.equal(seen.slice(afterOutageStart).some((entry) => entry.body.model === 'latency-fail'), false);
  assert.equal(seen.slice(afterOutageStart).some((entry) => entry.body.model === 'latency-fast'), true);

  const directStart = seen.length;
  const directCall = await fetch(`${gatewayUrl}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${weightedKey.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gdmin', input: 'select-direct' })
  });
  assert.equal(directCall.status, 200);
  await directCall.arrayBuffer();
  const directRequest = seen.slice(directStart).filter((entry) => ['model-a', 'model-b'].includes(entry.body.model));
  assert.equal(directRequest.length, 1);
  assert.equal(seen.slice(directStart).some((entry) => entry.body.model.startsWith('latency-')), false);
  const invalidMode = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(fastestKey.id)}/routing-mode`, {
    method: 'PATCH', body: JSON.stringify({ routing_mode: 'race' })
  });
  assert.equal(invalidMode.status, 400);
  const modeUpdate = await adminFetch(gatewayUrl, adminKey, `/keys/${encodeURIComponent(fastestKey.id)}/routing-mode`, {
    method: 'PATCH', body: JSON.stringify({ routing_mode: 'weighted' })
  });
  assert.equal((await modeUpdate.json()).routing_mode, 'weighted');
  const keyList = await (await adminFetch(gatewayUrl, adminKey, '/keys')).json();
  assert.equal(keyList.data.find((key) => key.id === fastestKey.id).routing_mode, 'weighted');
  const importedRawModels = await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(rawChannel.id)}/import`, { method: 'POST', body: JSON.stringify({ models: ['raw-fast-model'] }) });
  assert.equal(importedRawModels.status, 200);
  const rawModelList = await (await adminFetch(gatewayUrl, adminKey, `/upstreams/${encodeURIComponent(rawChannel.id)}/models`)).json();
  assert.deepEqual(rawModelList.data.map((row) => row.model_id), ['raw-fast-model']);
  const rawSpeedRoute = await adminFetch(gatewayUrl, adminKey, '/speed-routes', {
    method: 'POST', body: JSON.stringify({ public_model: 'raw-speed', upstream_id: rawChannel.id, upstream_model: 'raw-fast-model' })
  });
  assert.equal(rawSpeedRoute.status, 201);

  const configExport = await (await adminFetch(gatewayUrl, adminKey, '/settings/config')).json();
  assert.equal(configExport.speed_routes.some((route) => route.public_model === 'raw-speed' && route.upstream_model === 'raw-fast-model'), true);
  const configImport = await adminFetch(gatewayUrl, adminKey, '/settings/config/import', { method: 'POST', body: JSON.stringify(configExport) });
  assert.equal(configImport.status, 200);
  assert.equal((await configImport.json()).speed_routes, 5);

  const rawModelIsolationKeyResponse = await adminFetch(gatewayUrl, adminKey, '/keys', {
    method: 'POST', body: JSON.stringify({ name: 'raw-speed-isolation', routing_mode: 'fastest' })
  });
  const rawModelIsolationKey = await rawModelIsolationKeyResponse.json();
  assert.equal(rawModelIsolationKeyResponse.status, 201);
  const isolatedFastModels = await (await fetch(`${gatewayUrl}/v1/models`, { headers: { authorization: `Bearer ${rawModelIsolationKey.token}` } })).json();
  assert.equal(isolatedFastModels.data.some((model) => model.id === 'raw-speed'), false);

  const legacyImport = await adminFetch(gatewayUrl, adminKey, '/settings/config/import', { method: 'POST', body: JSON.stringify({ format: 'relay-gateway-config', version: 1, upstreams: [], routes: [] }) });
  assert.equal(legacyImport.status, 200);
  assert.equal((await legacyImport.json()).speed_routes, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const paths = { openai: 'chat/completions', anthropic: 'messages', responses: 'responses' };
const terminals = { openai: 'data: [DONE]', anthropic: 'event: message_stop', responses: 'event: response.completed' };
function frames(protocol) {
  const event = (payload) => JSON.stringify(payload, null, 2).split('\n').map(line => `data: ${line}`).join('\r\n') + '\r\n\r\n';
  const text = '跨行正文';
  if (protocol === 'openai') return event({ choices: [{ delta: { content: text } }], usage: { prompt_tokens: 6, completion_tokens: 2 } }) + 'data: [DONE]\n\n';
  if (protocol === 'anthropic') return event({ type: 'message_start', message: { usage: { input_tokens: 6 } } }) +
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) +
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }) + event({ type: 'message_stop' });
  return event({ type: 'response.output_text.delta', delta: text }) + event({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 6, output_tokens: 2 } } });
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('gateway streaming terminals, timeouts and client cancellation', { timeout: 20000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'relay-flow-'));
  const received = [];
  const origin = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('{"data":[]}');
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const payload = JSON.parse(Buffer.concat(bytes));
    const { model, stream } = payload;
    received.push({ path: req.url, payload });
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const data = Buffer.from(frames(model));
      res.write(data.subarray(0, 19));
      res.write(data.subarray(19));
      // Leave HTTP body open even though the protocol has ended.
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":');
      origin.emit('partial');
    }
  });
  const upstream = await listen(origin);
  const allocator = http.createServer();
  const base = await listen(allocator);
  await new Promise(resolve => allocator.close(resolve));
  const gateway = spawn(process.execPath, ['src/server.js'], { stdio: 'ignore', env: {
    ...process.env, DATABASE_PATH: join(temp, 'data.db'), MASTER_KEY: 'isolated-local-test', HOST: '127.0.0.1', PORT: new URL(base).port,
    UPSTREAM_TIMEOUT_MS: '800', PROXY_API_KEY: 'flow-client', ADMIN_API_KEY: 'flow-admin', UPSTREAM_BASE_URL: '', UPSTREAM_API_KEY: '', MODELS: ''
  } });
  t.after(async () => {
    if (gateway.exitCode === null) { const exit = once(gateway, 'exit'); gateway.kill(); await exit; }
    origin.closeAllConnections();
    await new Promise(resolve => origin.close(resolve));
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  });
  for (let i = 0; i < 160; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* startup */ }
    await delay(25);
  }
  async function admin(path, body) {
    const res = await fetch(`${base}/admin/api/${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer flow-admin', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.ok(res.ok, `admin ${path} ${res.status}`);
    return res.json();
  }
  for (const protocol of Object.keys(paths)) {
    const { id } = await admin('upstreams', { name: protocol, protocol, base_url: upstream, api_key: 'local' });
    await admin('routes', { public_model: protocol, upstream_id: id, upstream_model: protocol });
  }
  function call(source, model, stream, signal, options = {}) {
    const input = source === 'responses' ? { input: 'hi' } : { messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 };
    return fetch(`${base}/v1/${paths[source]}`, { method: 'POST', signal, headers: { authorization: 'Bearer flow-client', 'content-type': 'application/json' }, body: JSON.stringify({ ...input, ...options, model, stream }) });
  }
  for (const source of Object.keys(paths)) for (const target of Object.keys(paths)) {
    await t.test(`${source} via ${target}: multiline JSON and terminal before EOF`, async () => {
      const reply = await call(source, target, true);
      const text = await reply.text();
      assert.equal(reply.status, 200);
      assert.match(text, /跨行正文/);
      assert.doesNotMatch(text, /upstream_timeout|response.failed|"error":/);
      assert.equal(text.split(terminals[source]).length, 2);
      const record = (await admin('requests')).data.find(row => row.request_id === reply.headers.get('x-request-id'));
      assert.equal(record?.status, 200);
      assert.ok(Number.isInteger(record.first_output_ms) && record.first_output_ms >= 0 && record.first_output_ms <= record.duration_ms);
      assert.equal(record.input_tokens, 6);
      assert.equal(record.output_tokens, 2);
    });
  }
  await t.test('streaming routes deliver the requested effort in the destination schema', async () => {
    const budget = { type: 'enabled', budget_tokens: 8192 };
    const sources = {
      openai: { reasoning_effort: 'high', max_tokens: 12000 },
      responses: { reasoning: { effort: 'high' }, max_output_tokens: 12000 },
      anthropic: { thinking: budget, max_tokens: 12000 }
    };
    for (const [source, settings] of Object.entries(sources)) for (const target of Object.keys(paths)) {
      const before = received.length;
      const reply = await call(source, target, true, undefined, settings);
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /跨行正文/);
      assert.equal(received.length, before + 1);
      const { path, payload } = received.at(-1);
      assert.equal(path, `/v1/${paths[target]}`);
      assert.equal(payload.reasoning_effort, target === 'openai' ? 'high' : undefined);
      assert.deepEqual(payload.thinking, target === 'anthropic' ? budget : undefined);
      if (target === 'responses') assert.equal(payload.reasoning.effort, 'high');
      else assert.equal(payload.reasoning, undefined);
    }
    const count = received.length;
    const rejected = await call('openai', 'anthropic', true, undefined, { reasoning_effort: 'high', max_tokens: 8192 });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error.message, /reasoning budget/);
    assert.equal(received.length, count);
  });
  await t.test('Pi Chat aliases deliver xhigh and max to each destination without clamping', async () => {
    for (const effort of ['xhigh', 'max']) for (const target of Object.keys(paths)) {
      const reply = await call('openai', target, true, undefined, { reasoning_effort: effort });
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /跨行正文/);
      const { payload } = received.at(-1);
      assert.equal(target === 'openai' ? payload.reasoning_effort : target === 'responses' ? payload.reasoning.effort : payload.output_config.effort, effort);
    }
  });
  await t.test('partial JSON upstream deadline maps to 504 in all formats', async () => {
    await Promise.all(Object.keys(paths).map(async source => {
      const reply = await call(source, 'openai', false);
      assert.equal(reply.status, 504);
      assert.match((await reply.json()).error.message, /timed out/);
      const rows = (await admin('requests')).data.filter(r => r.request_id === reply.headers.get('x-request-id'));
      assert.deepEqual(rows.map(r => r.status), [504]);
      assert.equal(rows[0].first_output_ms, null);
    }));
  });
  for (const source of Object.keys(paths)) await t.test(`${source}: client abort during partial JSON logs once as 499`, async () => {
    const before = (await admin('requests')).total;
    const controller = new AbortController();
    const partial = once(origin, 'partial');
    const request = call(source, 'openai', false, controller.signal);
    await partial;
    await delay(40);
    controller.abort();
    await assert.rejects(request, { name: 'AbortError' });
    for (let i = 0; i < 50; i++) {
      const logs = await admin('requests');
      if (logs.total > before) {
        assert.equal(logs.total, before + 1);
        assert.equal(logs.data[0].status, 499);
        return;
      }
      await delay(10);
    }
    assert.fail('cancelled request was not logged');
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { requestUpstream } from '../src/transport.js';

const key = readFileSync(new URL('./fixtures/h2-key.pem', import.meta.url));
const cert = readFileSync(new URL('./fixtures/h2-cert.pem', import.meta.url));

test('cold HTTP/2 burst reserves session slots before connecting and caps an origin at four', async (t) => {
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
  const sessions = new Set();
  let h2Requests = 0;
  let h1Requests = 0;
  server.on('session', (session) => { sessions.add(session); });
  server.on('stream', (stream) => {
    h2Requests += 1;
    setTimeout(() => { if (!stream.destroyed) { stream.respond({ ':status': 200, 'content-type': 'text/plain' }); stream.end('h2'); } }, 15);
  });
  server.on('request', (req, res) => {
    if (req.httpVersionMajor === 1) { h1Requests += 1; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('h1'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const session of sessions) { try { session.destroy(); } catch { /* closed */ } }
    await new Promise((resolve) => server.close(resolve));
  });

  const url = `https://127.0.0.1:${server.address().port}/probe`;
  const results = await Promise.all(Array.from({ length: 32 }, () => requestUpstream(url, {
    method: 'GET', headers: { accept: 'text/plain' }, tls: { rejectUnauthorized: false }
  }).then((response) => response.text())));

  assert.equal(results.length, 32);
  assert.ok(results.every((result) => result === 'h1' || result === 'h2'));
  assert.ok(sessions.size <= 4, `opened ${sessions.size} HTTP/2 sessions during a single cold-start burst`);
  assert.ok(h2Requests > 0, 'burst exercised HTTP/2');
  assert.ok(h1Requests > 0, 'requests over the connecting-session limit use HTTP/1.1');
});

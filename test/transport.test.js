import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { requestUpstream } from '../src/transport.js';

const key = readFileSync(new URL('./fixtures/h2-key.pem', import.meta.url));
const cert = readFileSync(new URL('./fixtures/h2-cert.pem', import.meta.url));

test('buffered upstream reads stop at the configured response byte cap', async (t) => {
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('123456789'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await requestUpstream(`http://127.0.0.1:${server.address().port}/`, { method: 'GET', headers: {} });
  await assert.rejects(response.text(4), (error) => error.code === 'upstream_response_too_large');
});
test('HTTP/2 cancellation remains active after response headers and closes the body stream', async (t) => {
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
  const sessions = new Set();
  let closed = false;
  server.on('session', (session) => sessions.add(session));
  server.on('stream', (stream) => {
    stream.respond({ ':status': 200, 'content-type': 'text/plain' });
    stream.write('started');
    stream.once('close', () => { closed = true; });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { for (const session of sessions) session.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const controller = new AbortController();
  const response = await requestUpstream(`https://127.0.0.1:${server.address().port}/hang`, { method: 'GET', headers: {}, signal: controller.signal, tls: { rejectUnauthorized: false } });
  const reading = response.text();
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort(new Error('cancel after headers'));
  await assert.rejects(reading);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(closed, true);
});

test('HTTP/2 stream reset before headers reports the reset and preserves a sibling request', async (t) => {
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
  const sessions = new Set();
  server.on('session', (session) => sessions.add(session));
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    if (headers[':path'] === '/reset') {
      stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    stream.respond({ ':status': 200, 'content-type': 'text/plain' });
    stream.end('sibling-ok');
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  t.after(async () => { for (const session of sessions) session.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const base = `https://localhost:${server.address().port}`;
  const options = { method: 'GET', headers: {}, tls: { rejectUnauthorized: false } };
  const healthy = await requestUpstream(`${base}/warm`, options);
  assert.equal(await healthy.text(), 'sibling-ok');
  const results = await Promise.allSettled([
    requestUpstream(`${base}/reset`, options),
    requestUpstream(`${base}/sibling`, options).then((response) => response.text())
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.match(results[0].reason.message, /HTTP\/2 stream failed/);
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(results[1].value, 'sibling-ok');
});
test('HTTP/2 cancellation interrupts a stalled TLS handshake', async (t) => {
  const sockets = new Set();
  const server = net.createServer((socket) => { sockets.add(socket); socket.on('data', () => {}); socket.once('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const controller = new AbortController();
  const started = Date.now();
  const pending = requestUpstream(`https://127.0.0.1:${server.address().port}/hang`, { method: 'GET', headers: {}, signal: controller.signal, tls: { rejectUnauthorized: false } });
  setTimeout(() => controller.abort(new Error('cancel TLS')), 40);
  await assert.rejects(pending, /cancel TLS/);
  assert.ok(Date.now() - started < 1000);
  for (let i = 0; i < 50 && sockets.size; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sockets.size, 0);
});
test('cold HTTP/2 burst shares the pending handshake without replay or HTTP/1 spillover', async (t) => {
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
  assert.equal(sessions.size, 1);
  assert.equal(h2Requests, 32);
  assert.equal(h1Requests, 0);
});

test('cancelling the first cold caller leaves the shared handshake for its sibling', async (t) => {
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
  const sessions = new Set();
  const paths = [];
  server.on('session', session => sessions.add(session));
  server.on('stream', (stream, headers) => {
    paths.push(headers[':path']);
    stream.respond({ ':status': 200 });
    stream.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const session of sessions) session.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const url = `https://127.0.0.1:${server.address().port}`;
  const options = { method: 'POST', headers: {}, tls: { rejectUnauthorized: false } };
  const ac = new AbortController();
  const first = requestUpstream(`${url}/first`, { ...options, signal: ac.signal });
  const sibling = requestUpstream(`${url}/sibling`, options);
  ac.abort(new Error('cancel only first'));
  await assert.rejects(first, /cancel only first/);
  assert.equal(await (await sibling).text(), 'ok');
  assert.deepEqual(paths, ['/sibling']);
  assert.equal(sessions.size, 1);
});

test('a reduced peer stream limit releases excess cold reservations before sending POSTs', async (t) => {
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true, settings: { maxConcurrentStreams: 2 } });
  const sessions = new Set();
  const paths = [];
  const versions = [];
  server.on('session', session => sessions.add(session));
  server.on('request', (req, res) => {
    paths.push(req.url);
    versions.push(req.httpVersionMajor);
    req.resume();
    res.end(req.url);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const session of sessions) session.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const url = `https://127.0.0.1:${server.address().port}`;
  const options = { method: 'POST', headers: {}, body: '{}', tls: { rejectUnauthorized: false } };
  const expected = Array.from({ length: 6 }, (_, index) => `/${index}`);
  const results = await Promise.all(expected.map(async path => (await requestUpstream(url + path, options)).text()));
  assert.deepEqual(results, expected);
  assert.deepEqual(paths.sort(), expected);
  assert.equal(versions.filter(version => version === 2).length, 2);
});

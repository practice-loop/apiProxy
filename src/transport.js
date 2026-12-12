import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';

class H2Unavailable extends Error {
  constructor() { super('ALPN negotiated http/1.1'); this.name = 'H2Unavailable'; }
}

const MAX_STREAMS_PER_SESSION = 96;
const MAX_H2_SESSIONS_PER_ORIGIN = 4;
const H2_POOL_DISABLED = process.env.H2_POOL === '0';
const H2_IDLE_MS = 60_000;
const H1_KEEPALIVE_MS = 15_000;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, keepAliveMsecs: H1_KEEPALIVE_MS, timeout: 120_000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, keepAliveMsecs: H1_KEEPALIVE_MS, timeout: 120_000 });

function headerLookup(headers, name) {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined ? null : String(value);
}

function throwIfHttp2Reset(stream) {
  const resetCode = stream.rstCode;
  if (Number.isInteger(resetCode) && resetCode !== http2.constants.NGHTTP2_NO_ERROR) {
    throw Object.assign(new Error(`Upstream HTTP/2 stream failed (RST_STREAM code ${resetCode})`), { code: 'ERR_HTTP2_STREAM_ERROR', h2ResetCode: resetCode });
  }
}

function responseObject(status, headers, stream, cleanup) {
  const self = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headerLookup(headers, name) },
    body: null,
    async text(maxBytes = 16 * 1024 * 1024) {
      const chunks = []; let size = 0;
      try {
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > maxBytes) {
            stream.destroy?.();
            throw Object.assign(new Error(`Upstream response exceeded ${maxBytes} bytes`), { code: 'upstream_response_too_large' });
          }
          chunks.push(bytes);
        }
        throwIfHttp2Reset(stream);
        return Buffer.concat(chunks, size).toString('utf8');
      } finally { cleanup(); }
    },
    async json(maxBytes = 16 * 1024 * 1024) { return JSON.parse(await self.text(maxBytes)); }
  };
  self.body = {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const chunk of stream) yield chunk;
        throwIfHttp2Reset(stream);
      } finally { cleanup(); }
    }
  };
  return self;
}

function abortOnce(signal, handler) {
  if (!signal) return () => {};
  if (signal.aborted) { handler(); return () => {}; }
  signal.addEventListener('abort', handler, { once: true });
  return () => signal.removeEventListener('abort', handler);
}

async function http1Request(url, { method, headers, body, signal, tls }) {
  signal?.throwIfAborted();
  const options = { method, headers, agent: url.protocol === 'http:' ? httpAgent : httpsAgent, ...(tls ?? {}) };
  // Pinned to HTTP/1.1: this path must never negotiate h2 on a socket that only speaks 1.1.
  if (url.protocol === 'https:') options.ALPNProtocols = ['http/1.1'];
  const client = url.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(url, options, (res) => {
      const cleanup = () => {};
      resolve(responseObject(res.statusCode ?? 502, res.headers, res, cleanup));
    });
    const detach = abortOnce(signal, () => {
      req.destroy(signal.reason);
    });
    req.on('error', reject);
    req.once('close', detach);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------- HTTP/2 session pool ---------- */

const h2Pools = new Map();

function poolKey(url, { tls, h2 }) {
  return `${url.origin}|${tls ? JSON.stringify(tls) : ''}|${h2 ? JSON.stringify(h2) : ''}`;
}

function dropsession(pool, entry) {
  entry.closed = true;
  if (!pool) return;
  const index = pool.indexOf(entry);
  if (index !== -1) pool.splice(index, 1);
}

async function createSession(url, { tls, h2, signal }, pool) {
  signal?.throwIfAborted();
  const connectOptions = { ...(tls ?? {}) };
  if (h2) connectOptions.settings = h2;
  if (!connectOptions.ALPNProtocols) connectOptions.ALPNProtocols = ['h2', 'http/1.1'];
  const client = http2.connect(url.origin, connectOptions);
  const entry = { client, active: 0, lastUsed: Date.now(), closed: false, ready: false, dedicated: !pool, pending: new Set() };
  if (pool) pool.push(entry);
  client.on('error', () => {});
  client.setMaxListeners(0);
  client.on('close', () => {
    entry.closed = true;
    dropsession(pool, entry);
    for (const fail of [...entry.pending]) fail(new Error('Upstream HTTP/2 session closed'));
  });
  client.on('error', (error) => {
    for (const fail of [...entry.pending]) fail(error);
  });
  client.on('goaway', () => {
    if (entry.active === 0) {
      entry.closed = true;
      if (pool) { const index = pool.indexOf(entry); if (index !== -1) pool.splice(index, 1); }
      try { client.close(); } catch { /* already closed */ }
      return;
    }
    const gone = new Error('Upstream closed the HTTP/2 connection (GOAWAY)');
    for (const fail of [...entry.pending]) fail(gone);
  });
  try {
    await new Promise((resolve, reject) => {
      let detach = () => {};
      const finish = (error) => {
        client.off('connect', onConnect);
        client.off('error', finish);
        client.off('close', onClose);
        detach();
        if (error) reject(error); else resolve();
      };
      const onConnect = () => finish();
      const onClose = () => finish(new Error('Upstream HTTP/2 session closed during connect'));
      const onAbort = () => {
        const reason = signal.reason ?? new Error('Upstream HTTP/2 connection was cancelled');
        finish(reason);
        client.destroy(reason);
      };
      client.once('connect', onConnect);
      client.once('error', finish);
      client.once('close', onClose);
      detach = abortOnce(signal, onAbort);
    });
    signal?.throwIfAborted();
  } catch (error) {
    entry.closed = true;
    dropsession(pool, entry);
    client.destroy(error);
    throw error;
  }
  if (entry.closed) throw new Error('Upstream HTTP/2 session closed during connect');
  if (client.alpnProtocol && client.alpnProtocol !== 'h2') {
    entry.closed = true;
    dropsession(pool, entry);
    client.close();
    throw new H2Unavailable();
  }
  entry.ready = true;
  return entry;
}

async function acquireSession(url, options, pool) {
  if (H2_POOL_DISABLED) return createSession(url, options, null);
  let best = null;
  for (const entry of pool) {
    if (entry.closed || !entry.ready) continue;
    if (entry.active >= MAX_STREAMS_PER_SESSION) continue;
    if (!best || entry.active < best.active) best = entry;
  }
  if (best) return best;
  if (pool.length >= MAX_H2_SESSIONS_PER_ORIGIN) return null;
  return createSession(url, options, pool);
}

const idleSweeper = setInterval(() => {
  const now = Date.now();
  for (const pool of h2Pools.values()) {
    for (const entry of [...pool]) {
      if (entry.active === 0 && now - entry.lastUsed > H2_IDLE_MS) {
        entry.closed = true;
        const index = pool.indexOf(entry);
        if (index !== -1) pool.splice(index, 1);
        try { entry.client.close(); } catch { /* already closed */ }
      }
    }
  }
}, 30_000);
if (typeof idleSweeper.unref === 'function') idleSweeper.unref();

async function http2Request(url, options) {
  const { method, headers, body, signal } = options;
  const key = poolKey(url, options);
  let pool = h2Pools.get(key);
  if (!pool) { pool = []; h2Pools.set(key, pool); }
  const session = await acquireSession(url, options, pool);
  // Saturated pool: borrow a fresh HTTP/1.1 connection instead of failing the request.
  if (!session) return http1Request(url, options);
  if (signal?.aborted) {
    if (session.dedicated) session.client.destroy();
    signal.throwIfAborted();
  }
  const client = session.client;
  const requestHeaders = {
    ':method': method,
    ':path': `${url.pathname}${url.search}`,
    ':authority': url.host,
    ':scheme': url.protocol.replace(':', ''),
    ...headers
  };
  let req;
  try {
    req = client.request(requestHeaders);
  } catch (error) {
    session.closed = true;
    const index = pool.indexOf(session);
    if (index !== -1) pool.splice(index, 1);
    try { client.close(); } catch { /* ignore */ }
    throw error;
  }
  session.active += 1;
  session.lastUsed = Date.now();

  let settled = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    session.active = Math.max(0, session.active - 1);
    session.lastUsed = Date.now();
    if (session.dedicated) setTimeout(() => { try { session.client.close(); } catch { /* already closed */ } }, 25).unref?.();
  };

  return new Promise((resolve, reject) => {
    const fail = (error) => {
      if (settled) return;
      settled = true;
      session.pending.delete(fail);
      reject(error);
    };
    let detachAbort = () => {};
    session.pending.add(fail);
    req.once('close', () => {
      detachAbort();
      const resetCode = req.rstCode;
      const error = resetCode && resetCode !== http2.constants.NGHTTP2_NO_ERROR
        ? Object.assign(new Error(`Upstream HTTP/2 stream failed (RST_STREAM code ${resetCode})`), { code: 'ERR_HTTP2_STREAM_ERROR', h2ResetCode: resetCode })
        : new Error('Upstream HTTP/2 stream closed before response headers');
      fail(error);
      release();
    });
    req.once('response', (resHeaders) => {
      if (settled) return;
      settled = true;
      session.pending.delete(fail);
      resolve(responseObject(resHeaders[':status'] ?? 502, resHeaders, req, detachAbort));
    });
    req.on('error', (error) => {
      if (!settled && !signal?.aborted && isH2ProtocolFailure(error) && session.active <= 1) {
        dropsession(pool, session);
        client.close();
      }
      const streamError = Object.assign(new Error(`Upstream HTTP/2 stream failed: ${error.message}`), { code: error.code ?? 'ERR_HTTP2_STREAM_ERROR', cause: error });
      fail(streamError);
    });
    detachAbort = abortOnce(signal, () => {
      fail(signal.reason);
      // Cancel the individual stream, including when its response promise has resolved.
      req.close(http2.constants.NGHTTP2_CANCEL);
      req.destroy(signal.reason);
    });
    if (signal?.aborted) return;
    if (body) req.write(body);
    req.end();
  });
}

const h2BrokenOrigins = new Set();

function isH2ProtocolFailure(error) {
  return error?.code === 'ERR_HTTP2_ERROR' || error?.code === 'ERR_HTTP2_GOAWAY_SESSION' || /Protocol error|GOAWAY/.test(String(error?.message ?? ''));
}

export function h2DisabledFor(origin) { return h2BrokenOrigins.has(origin); }

export async function requestUpstream(target, options = {}) {
  const url = target instanceof URL ? target : new URL(target);
  const { preferHttp2 = true } = options;
  if (url.protocol === 'http:' || !preferHttp2 || h2BrokenOrigins.has(url.origin)) return http1Request(url, options);
  try {
    return await http2Request(url, options);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof H2Unavailable) {
      h2BrokenOrigins.add(url.origin);
      return http1Request(url, options);
    }
    if (isH2ProtocolFailure(error)) {
      // Remember failures for diagnostics only; this request is never replayed.
      h2BrokenOrigins.add(url.origin);
    }
    throw error;
  }
}

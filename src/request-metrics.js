import { BlockList, isIP, SocketAddress } from 'node:net';

function normalizeIp(value) {
  if (!value || value.includes('%')) return null;
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return null;
  const canonical = new SocketAddress({ address: value, family: 'ipv6' }).address;
  return canonical.replace(/^::ffff:(?=\d+\.)/i, '');
}

// Trust a forwarded hop only when the peer that appended it is trusted.
export function createIpResolver(config = '') {
  const trusted = new BlockList();
  const entries = config.split(',').map(s => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const [ip, prefix, ...rest] = entry.split('/');
    const family = isIP(ip);
    const bits = family === 4 ? 32 : 128;
    if (!family || ip.includes('%') || rest.length || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > bits))) {
      throw new Error('TRUSTED_PROXIES must contain comma-separated IP addresses or CIDRs');
    }
    trusted.addSubnet(ip, Number(prefix ?? bits), `ipv${family}`);
  }
  return req => {
    let ip = normalizeIp(req.socket.remoteAddress);
    const forwarded = req.headers['x-forwarded-for'];
    if (!entries.length || typeof forwarded !== 'string') return ip;
    const chain = forwarded.split(',');
    for (let i = chain.length - 1; i >= 0 && ip && trusted.check(ip, `ipv${isIP(ip)}`); i--) {
      const next = normalizeIp(chain[i].trim());
      if (!next) break;
      ip = next;
    }
    return ip;
  };
}

const resolveIp = createIpResolver(process.env.TRUSTED_PROXIES);

function failureCode(status, upstreamStatus) {
  if (status < 400) return null;
  if (status === upstreamStatus) return `upstream_http_${status}`;
  return ({ 400: 'invalid_request', 403: 'route_denied', 413: 'request_too_large', 499: 'client_disconnected',
    502: upstreamStatus ? 'upstream_response_error' : 'upstream_unavailable', 503: 'credential_unavailable',
    504: 'upstream_timeout' })[status] ?? 'gateway_error';
}

// Streaming handlers can report usage after end(); JSON handlers report it before
// end(). Wait for both the logical result and the HTTP finish, in either order.
export function requestMetrics(req, res, requestId, identity, protocol, record) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const clientIp = resolveIp(req);
  let firstOutputMs = null, firstByteMs = null, durationMs = null, upstreamStatus = null;
  let result, recorded = false, responseBytes = 0;
  const metrics = {
    input: null, selected: null,
    observe(upstream) {
      upstreamStatus = upstream.status;
      upstream.onFirstByte = () => { firstByteMs ??= elapsed(); };
      if (metrics.input?.stream) upstream.onFirstOutput = () => { firstOutputMs ??= elapsed(); };
    },
    log(status, usage, code) {
      result ??= { status, usage, code };
      save();
    }
  };
  function save() {
    if (recorded || durationMs === null || !result) return;
    recorded = true;
    const { status, usage, code } = result;
    const { selected, input } = metrics;
    record({ requestId, keyPrefix: identity.prefix, publicModel: input?.model,
      upstreamId: selected?.upstream_id, upstreamName: selected?.upstream_name,
      protocol, upstreamProtocol: selected?.protocol, clientIp, streaming: input ? Boolean(input.stream) : null,
      requestBytes: req.bodyBytes ?? 0, responseBytes, status, firstByteMs, firstOutputMs, durationMs,
      inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens,
      errorCode: code ?? failureCode(status, upstreamStatus) });
  }
  res.onBodyChunk = chunk => { responseBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength; };
  res.onGatewayError = status => metrics.log(status);
  res.once('finish', () => { durationMs = elapsed(); save(); });
  res.once('close', () => {
    if (res.writableFinished) return;
    durationMs = elapsed();
    result = { status: 499, usage: result?.usage };
    save();
  });
  return metrics;
}

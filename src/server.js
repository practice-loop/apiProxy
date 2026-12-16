import http from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual, scrypt, scryptSync } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatRequestToResponses, chatRequestToAnthropic, anthropicToChatCompletion, responsesToChatCompletion, parseResponsesSse, parseSseFrames, sseFrameData, anthropicChatUsage, UnsupportedFeatureError } from './protocol.js';
import { store } from './store.js';
import { createSecretBox, SecretBoxError } from './secrets.js';
import { buildUpstreamHeaders, PROFILE_NAMES, upstreamTransport } from './fingerprint.js';
import { createFingerprintSync } from './fingerprint-sync.js';
import { redactRequest } from './redact.js';
import { adaptRequest } from './adapt.js';
import { requestUpstream } from './transport.js';
import { anthropicRequestToChat, responsesRequestToChat, chatToAnthropicMessage, chatToResponsesObject } from './translate.js';
import { readSseFrameBatches, readProtocolSseBatches } from './sse.js';
import { pumpUpstream, AnthropicWriter, ResponsesWriter, sseHeaders, writeWithBackpressure, writeSse } from './stream.js';
import { storageStatus } from './persistence.js';

const here = dirname(fileURLToPath(import.meta.url));
const derivePassword = promisify(scrypt);
const config = {
  host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 8787),
  legacyUpstream: (process.env.UPSTREAM_BASE_URL ?? '').replace(/\/+$/, ''), legacyUpstreamKey: process.env.UPSTREAM_API_KEY ?? '',
  legacyModels: (process.env.MODELS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
  proxyKey: process.env.PROXY_API_KEY ?? '', adminKey: process.env.ADMIN_API_KEY ?? '', masterKey: process.env.MASTER_KEY ?? '',
  databasePath: resolve(process.env.DATABASE_PATH || 'data/gateway.db'),
  masterKeyFile: resolve(process.env.MASTER_KEY_FILE || `${resolve(process.env.DATABASE_PATH || 'data/gateway.db')}.master-key`),
  timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS ?? 120000), maxBody: Number(process.env.MAX_BODY_BYTES ?? 8 * 1024 * 1024),
  requestTimeout: Number(process.env.REQUEST_TIMEOUT_MS ?? 30000),
  maxResponse: Number(process.env.MAX_UPSTREAM_RESPONSE_BYTES ?? 16 * 1024 * 1024)
};
const fingerprintSync = createFingerprintSync({ file: resolve(dirname(config.databasePath), 'fingerprint-sync.json') });
let adminPassword = store.getSetting('admin_password');
if (!adminPassword) {
  const salt = randomBytes(16).toString('hex');
  adminPassword = JSON.stringify({ salt, hash: scryptSync(config.adminKey || '123456', salt, 32).toString('hex') });
  store.setSetting('admin_password', adminPassword);
}
let verifiedAdminDigest = null;
const json = (res, status, payload, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(payload)); };
const errorBody = (message, type, code) => ({ error: { message, type, ...(code ? { code } : {}) } });
const apiError = (status, message, code) => Object.assign(new Error(message), { status, code });
const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
function bearerToken(header) { return header?.match(/^Bearer\s+(.+)$/i)?.[1] ?? ''; }
function safeEqual(aValue, bValue) { const a = Buffer.from(String(aValue)); const b = Buffer.from(String(bValue)); return a.length === b.length && timingSafeEqual(a, b); }
function bearerMatches(header, expected) { return Boolean(expected) && safeEqual(bearerToken(header), expected); }
const secretBox = createSecretBox({ masterKey: config.masterKey, masterKeyFile: config.masterKeyFile });

function hashApiKey(key) { return createHash('sha256').update(key).digest('hex'); }
function constantHashMatches(candidate, digest) { const a = Buffer.from(hashApiKey(candidate), 'hex'); const b = Buffer.from(digest, 'hex'); return a.length === b.length && timingSafeEqual(a, b); }
async function readBody(req, limit = config.maxBody) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw apiError(413, 'Request body too large', 'request_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw apiError(400, 'Request body must be valid JSON', 'invalid_json'); }
}
function makeSignal(res) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    const error = Object.assign(new Error('Upstream request timed out'), { name: 'TimeoutError' });
    controller.abort(error);
    // Streaming handlers own downstream completion: emit their protocol error frame, then end cleanly.
  }, config.timeoutMs); timeout.unref?.();
  const onClose = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); }; res.once('close', onClose);
  return { signal: controller.signal, cleanup: () => { clearTimeout(timeout); res.off('close', onClose); } };
}
function withApiVersion(value, protocol = 'responses') {
  const base = String(value).replace(/\/+$/, '');
  if (protocol === 'raw') return base;
  return /\/v1$/i.test(base) ? `${base.slice(0, -2)}v1` : `${base}/v1`;
}
function normalizeBaseUrl(value, protocol = 'responses') {
  if (typeof value !== 'string' || value.length > 2048) throw apiError(400, 'base_url must be a valid URL', 'invalid_base_url');
  let url; try { url = new URL(value.trim()); } catch { throw apiError(400, 'base_url must be a valid URL', 'invalid_base_url'); }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) throw apiError(400, 'Upstream URLs must use HTTPS; HTTP is accepted for loopback development only', 'invalid_base_url');
  if (url.username || url.password || url.search || url.hash) throw apiError(400, 'base_url must not contain credentials, query parameters, or fragments', 'invalid_base_url');
  return withApiVersion(url.toString(), protocol);
}
function headersFor(route, apiKey, requestId, accept, inbound) {
  const built = buildUpstreamHeaders({
    fingerprint: route.fingerprint ?? 'auto',
    protocol: route.protocol ?? 'responses',
    apiKey,
    inbound,
    accept,
    extraHeaders: parseJsonColumn(route.extra_headers)
  });
  return { ...built.headers, ...(route.protocol === 'raw' ? {} : { 'accept-encoding': 'identity' }), 'x-request-id': requestId };
}
function transportOptions(route) {
  return upstreamTransport(route.fingerprint ?? 'auto');
}
const keyCache = new Map();
function upstreamKey(route) {
  if (route.legacy_api_key) return route.legacy_api_key;
  const enc = route.upstream_api_key_enc;
  const hit = keyCache.get(enc);
  if (hit && Date.now() - hit.at < 60000) return hit.key;
  const key = secretBox.decrypt(enc);
  if (keyCache.size > 64) keyCache.clear();
  keyCache.set(enc, { key, at: Date.now() });
  return key;
}
function endpointFor(route, clientPath = '/responses') {
  const base = withApiVersion(route.upstream_base_url, route.protocol);
  if (route.protocol === 'raw') return `${base}${clientPath}`;
  if (route.protocol === 'anthropic') return `${base}/messages`;
  return `${base}${route.protocol === 'openai' ? '/chat/completions' : '/responses'}`;
}
function makeProviderRequest(route, input, clientPath = '/responses') {
  const source = clientPath === '/messages' ? 'anthropic' : clientPath === '/chat/completions' ? 'openai' : 'responses';
  return adaptRequest(route, input, source);
}
function cleanUpstreamError(text, status) {
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (parsed?.error && typeof parsed.error === 'object') return parsed;
  if (parsed?.type === 'error' && parsed.error) return { error: { message: parsed.error.message ?? 'Upstream error', type: parsed.error.type ?? 'upstream_error' } };
  return errorBody(text.slice(0, 2000) || `Upstream returned HTTP ${status}`, 'upstream_error', `upstream_${status}`);
}
function apiKeyIdentity(req) {
  const token = bearerToken(req.headers.authorization) || (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '');
  if (config.proxyKey && safeEqual(token, config.proxyKey)) return { prefix: 'env', legacy: true };
  const match = token.match(/^gw_([a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/); if (!match) return null;
  const row = store.getApiKeyByPrefix(match[1]);
  if (!row || !row.enabled || !constantHashMatches(token, row.secret_hash)) return null;
  store.touchApiKey(row.id);
  return { prefix: row.prefix, legacy: false, routingMode: row.routing_mode ?? 'weighted' };
}
function recordRequest(data) { try { store.recordRequest(data); } catch (error) { console.error(`request log write failed (${data.requestId}): ${error.message}`); } }
function requireObject(body) { if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Request body must be a JSON object', 'invalid_body'); return body; }
function validateName(value, label) { if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) throw apiError(400, `${label} must contain 1–120 characters`, 'invalid_field'); return value.trim(); }
function validateModel(value, label) { if (typeof value !== 'string' || !value.trim() || value.trim().length > 160 || /[\u0000-\u001f]/.test(value)) throw apiError(400, `${label} must contain 1–160 printable characters`, 'invalid_model'); return value.trim(); }
function parseEnabled(value, fallback = true) { if (value === undefined) return fallback; if (typeof value !== 'boolean') throw apiError(400, 'enabled must be a boolean', 'invalid_field'); return value; }
function parseRoutingMode(value = 'weighted') {
  if (!['weighted', 'fastest'].includes(value)) throw apiError(400, 'routing_mode must be weighted or fastest', 'invalid_routing_mode');
  return value;
}
function parseWeight(value, fallback = 1) { const weight = value === undefined ? fallback : Number(value); if (!Number.isInteger(weight) || weight < 1 || weight > 1000) throw apiError(400, 'weight must be an integer between 1 and 1000', 'invalid_weight'); return weight; }
let adminChecks = 0;
let adminBudget = 8;
let adminBudgetUpdatedAt = performance.now();
async function boundedAdminHash(password, salt) {
  const now = performance.now();
  adminBudget = Math.min(8, adminBudget + (now - adminBudgetUpdatedAt) / 500);
  adminBudgetUpdatedAt = now;
  if (adminChecks >= 2 || adminBudget < 1) throw apiError(429, 'Too many administrator authentication attempts', 'admin_rate_limited');
  adminBudget -= 1;
  adminChecks += 1;
  try { return (await derivePassword(password, salt, 32)).toString('hex'); }
  finally { adminChecks -= 1; }
}
async function matchesAdminPassword(password) {
  if (!password || password.length > 256) return false;
  const digest = hashApiKey(password);
  if (verifiedAdminDigest && safeEqual(digest, verifiedAdminDigest)) return true;
  const snapshot = adminPassword;
  const saved = JSON.parse(snapshot);
  const candidate = await boundedAdminHash(password, saved.salt);
  if (snapshot !== adminPassword || !safeEqual(candidate, saved.hash)) return false;
  verifiedAdminDigest = digest;
  return true;
}
async function requireAdmin(req) {
  if (!await matchesAdminPassword(bearerToken(req.headers.authorization))) throw apiError(401, 'Admin authentication failed', 'admin_authentication_error');
}
function pageOptions(url) {
  const page = Number(url.searchParams.get('page') ?? 1);
  const pageSize = Number(url.searchParams.get('page_size') ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw apiError(400, 'page must be positive and page_size must be 1–100', 'invalid_pagination');
  return { page, pageSize, query: (url.searchParams.get('q') ?? '').trim().slice(0, 160) };
}
function listPage(items, url) {
  if (!url.searchParams.has('page') && !url.searchParams.has('page_size') && !url.searchParams.has('q')) return { data: items };
  const { page, pageSize, query } = pageOptions(url);
  const filtered = query ? items.filter((item) => JSON.stringify(item).toLowerCase().includes(query.toLowerCase())) : items;
  return { data: filtered.slice((page - 1) * pageSize, page * pageSize), total: filtered.length, page, page_size: pageSize };
}
function adminError(res, error) {
  const status = error.status ?? (String(error.message).includes('UNIQUE constraint failed') ? 409 : 500);
  return json(res, status, errorBody(status === 500 ? 'Internal admin API error' : error.message, status >= 500 ? 'internal_error' : 'invalid_request_error', error.code), status === 429 ? { 'retry-after': '1' } : {});
}
function modelResult(id) { return { id, object: 'model', created: 0, owned_by: 'gateway' }; }
function getModelIds(identity) {
  return store.listPublicModels(identity.routingMode ?? 'weighted').sort();
}
function listModels(res, identity, modelId = null) {
  const visible = getModelIds(identity);
  if (modelId) return visible.includes(modelId) ? json(res, 200, modelResult(modelId)) : json(res, 404, errorBody(`Model '${modelId}' not found`, 'invalid_request_error', 'model_not_found'));
  return json(res, 200, { object: 'list', data: visible.map(modelResult) });
}
const weightState = new Map();
function selectWeightedRoute(model, routes) {
  const ordered = [...routes].sort((a, b) => a.id.localeCompare(b.id));
  let state = weightState.get(model); if (!state) state = new Map();
  const ids = new Set(ordered.map((route) => route.id)); for (const id of state.keys()) if (!ids.has(id)) state.delete(id);
  const routeWeight = (route) => Number.isInteger(route.weight) && route.weight > 0 ? route.weight : 1;
  const total = ordered.reduce((sum, route) => sum + routeWeight(route), 0); let selected = null;
  for (const route of ordered) { const score = (state.get(route.id) ?? 0) + routeWeight(route); state.set(route.id, score); if (!selected || score > selected.score) selected = { route, score }; }
  state.set(selected.route.id, selected.score - total); weightState.set(model, state); return selected.route;
}
const FASTEST_MIN_SAMPLES = 3;
const SPEED_ROUTE_COOLDOWNS = new Map();
const SPEED_ROUTE_COOLDOWN_MS = 30_000;
function selectFastestRoute(model, routes) {
  const now = Date.now();
  for (const [routeId, until] of SPEED_ROUTE_COOLDOWNS) if (until <= now) SPEED_ROUTE_COOLDOWNS.delete(routeId);
  const available = routes.filter((route) => !SPEED_ROUTE_COOLDOWNS.has(route.id));
  const oldestCooldown = Math.min(...routes.map((route) => SPEED_ROUTE_COOLDOWNS.get(route.id) ?? Infinity));
  const candidates = available.length ? available : routes.filter((route) => SPEED_ROUTE_COOLDOWNS.get(route.id) === oldestCooldown);
  if (candidates.length < 2) return candidates[0] ?? routes[0];
  const untrained = candidates.filter((route) => (route.latency_samples ?? 0) < FASTEST_MIN_SAMPLES);
  if (untrained.length) {
    const leastSamples = Math.min(...untrained.map((route) => route.latency_samples ?? 0));
    return selectWeightedRoute(model, untrained.filter((route) => (route.latency_samples ?? 0) === leastSamples));
  }
  const fastest = Math.min(...candidates.map((route) => route.latency_ms ?? Infinity));
  const tied = candidates.filter((route) => (route.latency_ms ?? Infinity) <= fastest + 0.001);
  return tied.length === 1 ? tied[0] : selectWeightedRoute(model, tied);
}
function observeSpeedRouteResult(route, status) {
  if (route?.route_kind !== 'speed') return;
  if (status >= 200 && status < 300) { SPEED_ROUTE_COOLDOWNS.delete(route.id); return; }
  if (status === 429 || status >= 500) SPEED_ROUTE_COOLDOWNS.set(route.id, Date.now() + SPEED_ROUTE_COOLDOWN_MS);
}
function legacyRoute(model) {
  if (!config.legacyUpstream || !config.legacyUpstreamKey || !config.legacyModels.includes(model)) return null;
  return { id: `legacy-${model}`, protocol: 'responses', upstream_id: 'legacy', upstream_name: 'Legacy environment upstream', upstream_base_url: config.legacyUpstream, upstream_model: model, legacy_api_key: config.legacyUpstreamKey };
}
function parsePrivacyColumn(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}
function pickRoute(model, identity) {
  let selected = null;
  if (identity.routingMode === 'fastest') {
    const routes = store.getSpeedRoutesForModel(model);
    if (routes.length >= 2 && new Set(routes.map((route) => route.upstream_id)).size >= 2) selected = selectFastestRoute(model, routes);
    else return null;
    if (selected) { selected.route_kind = 'speed'; selected.route_id = selected.id; }
  } else {
    const routes = store.getRoutesForModel(model);
    if (routes.length) selected = selectWeightedRoute(model, routes);
    else if (store.hasModelRoutes(model)) return null;
    else if (identity.legacy && config.legacyModels.includes(model)) {
      const legacy = legacyRoute(model);
      if (legacy) return legacy;
    } else return null;
  }
  if (selected) selected.privacy_config = parsePrivacyColumn(selected.privacy_config);
  return selected;
}
function guardPrivacy(payload, route) {
  const privacy = route.privacy_config;
  if (!privacy || privacy.enabled === false) return payload;
  const outcome = redactRequest(payload, privacy, config.masterKey);
  if (outcome.blocked.length) throw Object.assign(new Error(`隐私策略拦截出站：命中硬拦截类别 ${[...new Set(outcome.blocked)].join('、')}，内容未发送到上游`), { code: 'privacy_blocked' });
  if (outcome.changes) console.info(`privacy: ${route.upstream_name ?? route.upstream_id} 出站脱敏 ${outcome.changes} 处（${privacy.action ?? 'mask'}）`);
  return outcome.value;
}
function chatUsage(response) { const usage = response?.usage ?? {}; return { prompt_tokens: usage.input_tokens ?? 0, completion_tokens: usage.output_tokens ?? 0, total_tokens: usage.total_tokens ?? ((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)) }; }
async function sendSseData(res, data) { if (!await writeWithBackpressure(res, `data: ${data}\n\n`)) throw Object.assign(new Error('Client disconnected while streaming'), { code: 'CLIENT_DISCONNECTED' }); }
async function sendSse(res, payload) { return sendSseData(res, JSON.stringify(payload)); }
async function sendSseDone(res) { await sendSseData(res, '[DONE]'); res.end(); }
function chatChunk(id, created, model, delta, reason = null) { return { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: reason }] }; }
async function streamOpenAI(upstream, res, model, signal) {
  if (!upstream.body) return { status: 502, usage: null };
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let usage = null;
  try {
    for await (const frames of readProtocolSseBatches(upstream.body, 'openai')) for (const frame of frames) {
      if (frame.data === '[DONE]') { await sendSseData(res, '[DONE]'); continue; }
      const payload = frame.payload;
      if (!payload) continue;
      if (payload.usage) usage = payload.usage;
      payload.model = model;
      await sendSse(res, payload);
    }
    res.end();
    return { status: 200, usage };
  } catch (error) {
    const timedOut = signal?.reason?.name === 'TimeoutError';
    const message = timedOut ? 'Upstream request timed out' : error.message;
    if (error.code === 'CLIENT_DISCONNECTED' || res.destroyed) return { status: timedOut ? 504 : 499, usage };
    if (!res.destroyed && !res.writableEnded) { await sendSse(res, { error: { message, type: timedOut ? 'upstream_timeout' : 'upstream_error' } }); await sendSseDone(res); }
    return { status: timedOut ? 504 : 502, usage: null };
  }
}
async function streamAnthropic(upstream, res, requestId, model, includeUsage, signal) {
  if (!upstream.body) return { status: 502, usage: null };
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let buffer = ''; let id = `chatcmpl-${requestId}`; const created = Math.floor(Date.now() / 1000);
  let anthropicUsage = {};
  let started = false; let ended = false; let reason = 'stop'; let nextToolIndex = 0; const toolIndexes = new Map(); let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const chunk = async (delta, finish = null) => { if (!started) { started = true; await sendSse(res, chatChunk(id, created, model, { role: 'assistant' })); } await sendSse(res, chatChunk(id, created, model, delta, finish)); };
  const consume = async (input) => {
    buffer += input; const parsed = parseSseFrames(buffer); buffer = parsed.rest;
    for (const frame of parsed.frames) {
      const data = sseFrameData(frame); if (!data) continue; let event; try { event = JSON.parse(data); } catch { throw new Error('Malformed JSON in upstream Anthropic SSE'); }
      switch (event.type) {
        case 'message_start': id = `chatcmpl-${event.message?.id ?? requestId}`; anthropicUsage = { ...event.message?.usage }; usage = anthropicChatUsage(anthropicUsage); break;
        case 'content_block_start': if (event.content_block?.type === 'tool_use') { const sourceIndex = event.index ?? 0; const index = nextToolIndex++; toolIndexes.set(sourceIndex, index); await chunk({ tool_calls: [{ index, id: event.content_block.id, type: 'function', function: { name: event.content_block.name, arguments: '' } }] }); } break;
        case 'content_block_delta':
          if (event.delta?.type === 'text_delta') await chunk({ content: event.delta.text ?? '' });
          else if (event.delta?.type === 'thinking_delta') await chunk({ reasoning_content: event.delta.thinking ?? '' });
          if (event.delta?.type === 'input_json_delta') { const index = toolIndexes.get(event.index ?? 0); if (index !== undefined) await chunk({ tool_calls: [{ index, function: { arguments: event.delta.partial_json ?? '' } }] }); }
          break;
        case 'message_delta': {
          const stop = event.delta?.stop_reason; reason = stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : stop === 'refusal' ? 'content_filter' : 'stop';
          anthropicUsage = { ...anthropicUsage, ...event.usage }; usage = anthropicChatUsage(anthropicUsage); break;
        }
        case 'message_stop':
          if (!started) await chunk({}); await chunk({}, reason);
          if (includeUsage) await sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [], usage });
          await sendSseDone(res); ended = true; break;
        case 'error': throw new Error(event.error?.message ?? 'Anthropic stream failed');
      }
    }
  };
  try { for await (const frames of readSseFrameBatches(upstream.body)) for (const frame of frames) await consume(`${frame}\n\n`); if (buffer.trim()) await consume(`${buffer}\n\n`); if (!ended && !res.destroyed) { await sendSse(res, { error: { message: 'Anthropic stream ended without message_stop', type: 'upstream_error' } }); await sendSseDone(res); return { status: 502, usage }; } return { status: 200, usage };
  } catch (error) { const timedOut = signal?.reason?.name === 'TimeoutError'; const message = timedOut ? 'Upstream request timed out' : error.message; if (error.code === 'CLIENT_DISCONNECTED' || res.destroyed) return { status: timedOut ? 504 : 499, usage }; if (!res.destroyed && !res.writableEnded) { await sendSse(res, { error: { message, type: timedOut ? 'upstream_timeout' : 'upstream_error' } }); await sendSseDone(res); } return { status: timedOut ? 504 : 502, usage }; }
}
async function streamResponses(upstream, res, requestId, model, includeUsage, signal) {
  if (!upstream.body) return { status: 502, usage: null };
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  let buffer = ''; let response = null; let started = false; let textSent = false; let nextToolIndex = 0; const toolStates = new Map();
  let id = `chatcmpl-${requestId}`; let created = Math.floor(Date.now() / 1000); let reason = 'stop'; let usage = null;
  const chunk = async (delta, finish = null) => { if (!started) { started = true; await sendSse(res, chatChunk(id, created, model, { role: 'assistant' })); } await sendSse(res, chatChunk(id, created, model, delta, finish)); };
  const consume = async (input) => {
    buffer += input; const parsed = parseResponsesSse(buffer); buffer = parsed.rest;
    for (const event of parsed.events) {
      if (event.type === 'malformed_upstream_event') throw new Error('Malformed event in upstream Responses SSE');
      if (event.type === 'response.created' || event.type === 'response.in_progress') { response = event.response ?? response; if (response?.id) id = `chatcmpl-${response.id.replace(/^resp_/, '')}`; if (response?.created_at) created = response.created_at; }
      else if (event.type === 'response.output_text.delta') { textSent = true; await chunk({ content: event.delta ?? '' }); }
      else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') await chunk({ reasoning_content: event.delta ?? '' });
      else if (event.type === 'response.refusal.delta') await chunk({ refusal: event.delta ?? '' });
      else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
        const index = nextToolIndex++;
        toolStates.set(event.item.id, { index, arguments: '' });
        await chunk({ tool_calls: [{ index, id: event.item.call_id, type: 'function', function: { name: event.item.name ?? '', arguments: '' } }] });
      } else if (event.type === 'response.function_call_arguments.delta') {
        const state = toolStates.get(event.item_id);
        if (state) {
          const delta = event.delta ?? '';
          state.arguments += delta;
          await chunk({ tool_calls: [{ index: state.index, function: { arguments: delta } }] });
        }
      }
      else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        response = event.response ?? response; const output = response?.output ?? []; const text = output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text').map((part) => part.text ?? '').join('');
        if (!textSent && text) await chunk({ content: text });
        const calls = output.filter((item) => item.type === 'function_call');
        for (const call of calls) {
          let state = toolStates.get(call.id) ?? toolStates.get(call.call_id);
          const finalArguments = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
          if (!state) {
            const index = nextToolIndex++;
            state = { index, arguments: '' };
            await chunk({ tool_calls: [{ index, id: call.call_id, type: 'function', function: { name: call.name ?? '', arguments: '' } }] });
          }
          if (!finalArguments.startsWith(state.arguments)) throw new Error('Final tool arguments differ from streamed deltas');
          const suffix = finalArguments.slice(state.arguments.length);
          if (suffix) await chunk({ tool_calls: [{ index: state.index, function: { arguments: suffix } }] });
          state.arguments = finalArguments;
          toolStates.set(call.id, state);
          toolStates.set(call.call_id, state);
        }
        reason = calls.length ? 'tool_calls' : response?.status === 'incomplete' ? (response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length') : 'stop';
        usage = chatUsage(response);
      } else if (event.type === 'response.failed' || event.type === 'error') throw new Error(event.error?.message ?? 'Responses stream failed');
    }
  };
  try { for await (const frames of readSseFrameBatches(upstream.body)) for (const frame of frames) await consume(`${frame}\n\n`); if (buffer.trim()) await consume(`${buffer}\n\n`); if (res.destroyed) return { status: 499, usage }; if (!['completed', 'incomplete'].includes(response?.status)) { await sendSse(res, { error: { message: 'Responses stream ended without completed response', type: 'upstream_error' } }); await sendSseDone(res); return { status: 502, usage }; } if (!started) await chunk({}); await chunk({}, reason); if (includeUsage && usage) await sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [], usage }); await sendSseDone(res); return { status: 200, usage }; }
  catch (error) { const timedOut = signal?.reason?.name === 'TimeoutError'; const message = timedOut ? 'Upstream request timed out' : error.message; if (error.code === 'CLIENT_DISCONNECTED' || res.destroyed) return { status: timedOut ? 504 : 499, usage }; if (!res.destroyed) { await sendSse(res, { error: { message, type: timedOut ? 'upstream_timeout' : 'upstream_error' } }); await sendSseDone(res); } return { status: timedOut ? 504 : 502, usage }; }
}
async function handleChat(req, res, requestId, identity) {
  const started = Date.now(); let input; let selected = null; let logged = false;
  const log = (status, usage) => { if (logged) return; logged = true; observeSpeedRouteResult(selected, status); recordRequest({ requestId, keyPrefix: identity.prefix, publicModel: input?.model ?? null, upstreamId: selected?.upstream_id ?? null, upstreamName: selected?.upstream_name ?? null, routeId: selected?.id ?? null, routeKind: selected?.route_kind === 'speed' ? 'speed' : 'direct', status, durationMs: Date.now() - started, inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 }); };
  try { input = await readBody(req); } catch (error) { log(error.status ?? 400); return json(res, error.status ?? 400, errorBody(error.message, 'invalid_request_error', error.code)); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string') { log(400); return json(res, 400, errorBody('Request body must contain model and be a JSON object', 'invalid_request_error')); }
  selected = pickRoute(input.model, identity);
  if (!selected) {
    const known = store.hasModelRoutes(input.model) || store.hasPublicModel(input.model) || (identity.legacy && config.legacyModels.includes(input.model));
    const status = 403;
    log(status);
    return json(res, status, modelRouteError(input.model, known, !known && upstreamModelOnly(input.model)));
  }
  const protocol = selected.protocol ?? 'responses'; let payload;
  try { payload = makeProviderRequest(selected, input, '/chat/completions'); } catch (error) { log(400); return json(res, 400, errorBody(error.message, 'invalid_request_error')); }
  try { payload = guardPrivacy(payload, selected); } catch (error) { log(400); return json(res, 400, errorBody(error.message, 'privacy_error', 'privacy_blocked')); }
  let key; try { key = upstreamKey(selected); } catch (error) { log(503); return json(res, 503, errorBody(error.message, 'service_unavailable', 'credential_unavailable')); }
  const abort = makeSignal(res); let upstream;
  const outbound = headersFor(selected, key, requestId, input.stream ? 'text/event-stream' : 'application/json', req.headers);
  const transport = transportOptions(selected);
  try { upstream = await requestUpstream(endpointFor(selected, '/chat/completions'), { method: 'POST', headers: outbound, body: JSON.stringify(payload), signal: abort.signal, tls: transport.tls, h2: transport.h2 }); }
  catch (error) { abort.cleanup(); const timedOut = error.name === 'TimeoutError'; const status = timedOut ? 504 : 502; if (res.destroyed) { log(timedOut ? 504 : 499); return; } log(status); return json(res, status, errorBody(timedOut ? 'Upstream request timed out' : 'Could not reach upstream API endpoint', 'upstream_error', timedOut ? 'upstream_timeout' : 'upstream_unavailable')); }
  if (protocol === 'raw') return await pipeRawResponse(upstream, res, requestId, (status) => log(status), abort);
  if (!upstream.ok) {
    const status = upstream.status;
    try { const body = cleanUpstreamError(await upstream.text(config.maxResponse), status); log(status); return json(res, status, body, upstreamHeaders(upstream)); }
    catch (error) {
      const timedOut = abort.signal.reason?.name === 'TimeoutError';
      const responseStatus = timedOut ? 504 : 502;
      log(responseStatus);
      return json(res, responseStatus, errorBody(timedOut ? 'Upstream request timed out' : error.code === 'upstream_response_too_large' ? error.message : 'Could not read upstream error response', 'upstream_error', timedOut ? 'upstream_timeout' : error.code ?? 'upstream_read_error'));
    }
    finally { abort.cleanup(); }
  }
  if (input.stream) {
    try {
      const result = protocol === 'openai' || protocol === 'raw' ? await streamOpenAI(upstream, res, input.model, abort.signal) : protocol === 'anthropic' ? await streamAnthropic(upstream, res, requestId, input.model, input.stream_options?.include_usage === true, abort.signal) : await streamResponses(upstream, res, requestId, input.model, input.stream_options?.include_usage === true, abort.signal);
      log(abort.signal.reason?.name === 'TimeoutError' ? 504 : result.status, result.usage);
    } finally { abort.cleanup(); }
    return;
  }
  try {
    let response;
    try { response = await upstream.json(config.maxResponse); }
    catch (error) {
      const timedOut = abort.signal.reason?.name === 'TimeoutError';
      const status = timedOut ? 504 : 502;
      log(status);
      return json(res, status, errorBody(timedOut ? 'Upstream request timed out' : error.code === 'upstream_response_too_large' ? error.message : 'Upstream returned invalid JSON', 'upstream_error', timedOut ? 'upstream_timeout' : error.code));
    }
    if (!response || typeof response !== 'object' || Array.isArray(response)) { log(502); return json(res, 502, errorBody('Upstream returned an invalid completion object', 'upstream_error')); }
    if (response.error || response.type === 'error') { log(502); return json(res, 502, response.error ? response : errorBody(response.error?.message ?? 'Upstream error', 'upstream_error')); }
    let completion;
    if (protocol === 'raw') { response.model = input.model; completion = response; }
    else if (protocol === 'openai') {
      if (!Array.isArray(response.choices)) { log(502); return json(res, 502, errorBody('OpenAI-compatible upstream response has no choices array', 'upstream_error')); }
      response.model = input.model; completion = response;
    } else if (protocol === 'anthropic') completion = anthropicToChatCompletion(response, input.model);
    else {
      if (!Array.isArray(response.output)) { log(502); return json(res, 502, errorBody('Responses upstream object has no output array', 'upstream_error')); }
      completion = responsesToChatCompletion(response, input.model);
    }
    completion.model = input.model;
    const usage = completion.usage ? { prompt_tokens: completion.usage.prompt_tokens ?? 0, completion_tokens: completion.usage.completion_tokens ?? 0 } : null;
    log(200, usage); return json(res, 200, completion);
  } finally { abort.cleanup(); }
}

function modelRouteError(model, configured, upstreamOnly = false) {
  if (configured) return errorBody(`Model '${model}' is configured but has no enabled route`, 'invalid_request_error', 'model_route_unavailable');
  if (upstreamOnly) return errorBody(`Model '${model}' is an upstream model ID; only configured route aliases are exposed. Create a model route to call it.`, 'invalid_request_error', 'model_route_required');
  return errorBody(`Model '${model}' is not available to this key`, 'permission_error', 'model_access_denied');
}
function upstreamModelOnly(model) {
  return store.isDiscoveredAnywhere(model) || store.hasUpstreamModelRoute(model);
}
function anthropicFailBody(message, type = 'invalid_request_error') {
  return { type: 'error', error: { type, message } };
}
function failJson(res, format, status, message, type = 'invalid_request_error', code) {
  return format === 'anthropic' ? json(res, status, anthropicFailBody(message, type)) : json(res, status, errorBody(message, type, code));
}
async function handleCountTokens(req, res, requestId, identity) {
  let body;
  try { body = await readBody(req); } catch (error) { return json(res, error.status ?? 400, anthropicFailBody(error.message)); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string') return json(res, 400, anthropicFailBody('model is required'));
  if (!store.hasPublicModel(body.model) && !(identity.legacy && config.legacyModels.includes(body.model))) return json(res, 403, anthropicFailBody(`API key does not have access to model '${body.model}'`, 'permission_error'));
  const text = JSON.stringify(body.messages ?? '') + JSON.stringify(body.system ?? '') + JSON.stringify(body.tools ?? '');
  return json(res, 200, { input_tokens: Math.max(1, Math.ceil(text.length / 3.6)), estimated: true }, { 'x-relay-token-count': 'estimate' });
}
function upstreamHeaders(upstream) {
  const headers = { 'x-upstream-status': String(upstream.status) };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter !== null) headers['retry-after'] = retryAfter;
  return headers;
}
async function pipeNativeSse(upstream, res, requestId, protocol, publicModel, log, abort) {
  const headers = { 'cache-control': 'no-store', 'x-request-id': requestId };
  for (const name of ['content-type', 'retry-after']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  res.writeHead(upstream.status, headers);
  let usage = null;
  let rawUsage = {};
  try {
    for await (const frames of readProtocolSseBatches(upstream.body, protocol)) for (const frame of frames) {
      if (protocol === 'openai' && frame.data === '[DONE]') {
        if (!await writeWithBackpressure(res, 'data: [DONE]\n\n')) { log(abort.signal.reason?.name === 'TimeoutError' ? 504 : 499); return; }
        continue;
      }
      const payload = frame.payload;
      if (!payload) continue;
      if (payload?.model !== undefined) payload.model = publicModel;
      if (protocol === 'responses' && payload?.response?.model !== undefined) payload.response.model = publicModel;
      if (protocol === 'anthropic' && payload?.message?.model !== undefined) payload.message.model = publicModel;
      const counts = payload?.usage ?? payload?.message?.usage ?? payload?.response?.usage;
      if (counts) {
        if (protocol === 'anthropic') { rawUsage = { ...rawUsage, ...counts }; usage = anthropicChatUsage(rawUsage); }
        else usage = { prompt_tokens: counts.prompt_tokens ?? counts.input_tokens ?? usage?.prompt_tokens ?? 0, completion_tokens: counts.completion_tokens ?? counts.output_tokens ?? usage?.completion_tokens ?? 0 };
      }
      const eventName = protocol === 'openai' ? '' : `event: ${frame.type ?? payload?.type ?? 'message'}\n`;
      const out = `${eventName}data: ${JSON.stringify(payload)}\n\n`;
      if (!await writeWithBackpressure(res, out)) { log(abort.signal.reason?.name === 'TimeoutError' ? 504 : 499); return; }
    }
    res.end();
    log(upstream.status, usage);
  } catch (error) {
    const timedOut = abort.signal.reason?.name === 'TimeoutError';
    log(timedOut ? 504 : res.destroyed ? 499 : 502, usage);
    if (!res.destroyed && !res.writableEnded) {
      const type = protocol === 'responses' ? 'response.failed' : protocol === 'anthropic' ? 'error' : '';
      const timedOut = abort.signal.reason?.name === 'TimeoutError';
      const data = protocol === 'responses' ? { type, response: { status: 'failed', error: { code: timedOut ? 'upstream_timeout' : 'upstream_error', message: timedOut ? 'Upstream request timed out' : error.message } } } : protocol === 'anthropic' ? { type, error: { type: timedOut ? 'timeout_error' : 'api_error', message: timedOut ? 'Upstream request timed out' : error.message } } : { error: { message: timedOut ? 'Upstream request timed out' : error.message, type: timedOut ? 'upstream_timeout' : 'upstream_error' } };
      await writeSse(res, type, data).catch(() => {});
      if (protocol === 'openai') await writeWithBackpressure(res, 'data: [DONE]\n\n').catch(() => {});
      if (!res.destroyed && !res.writableEnded) res.end();
    }
  } finally { abort.cleanup(); }
}
async function pipeRawResponse(upstream, res, requestId, log, abort) {
  const headers = { 'cache-control': 'no-store', 'x-request-id': requestId };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter !== null) headers['retry-after'] = retryAfter;
  const contentType = upstream.headers.get('content-type');
  const contentEncoding = upstream.headers.get('content-encoding');
  if (contentType) headers['content-type'] = contentType;
  if (contentEncoding) headers['content-encoding'] = contentEncoding;
  res.writeHead(upstream.status, headers);
  try {
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        if (!await writeWithBackpressure(res, chunk)) { log(abort.signal.reason?.name === 'TimeoutError' ? 504 : 499); return; }
      }
    }
    res.end();
    log(upstream.status);
  } catch (error) {
    const timedOut = abort.signal.reason?.name === 'TimeoutError';
    log(timedOut ? 504 : res.destroyed ? 499 : 502);
    if (!res.destroyed && !res.writableEnded) { try { res.end(); } catch { /* socket already gone */ } }
  } finally { abort.cleanup(); }
}
async function handleInbound(req, res, requestId, identity, format) {
  const started = Date.now(); let input = null; let selected = null; let logged = false;
  const log = (status, usage) => { if (logged) return; logged = true; observeSpeedRouteResult(selected, status); recordRequest({ requestId, keyPrefix: identity.prefix, publicModel: input?.model ?? null, upstreamId: selected?.upstream_id ?? null, upstreamName: selected?.upstream_name ?? null, routeId: selected?.id ?? null, routeKind: selected?.route_kind === 'speed' ? 'speed' : 'direct', status, durationMs: Date.now() - started, inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0 }); };
  try { input = await readBody(req); } catch (error) { log(error.status ?? 400); return failJson(res, format, error.status ?? 400, error.message, 'invalid_request_error', error.code); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string') { log(400); return failJson(res, format, 400, 'Request body must contain model and be a JSON object'); }
  selected = pickRoute(input.model, identity);
  if (!selected) {
    const explicit = identity.routingMode === 'fastest' ? store.hasSpeedModel(input.model) : store.hasModelRoutes(input.model);
    const known = explicit || store.hasPublicModel(input.model) || store.hasSpeedModel(input.model) || (identity.legacy && config.legacyModels.includes(input.model));
    const status = 403;
    const { error } = modelRouteError(input.model, known, !known && upstreamModelOnly(input.model));
    log(status);
    return failJson(res, format, status, error.message, error.type, error.code);
  }
  if (!selected) { log(404); return failJson(res, format, 404, `Model '${input.model}' is not configured`, 'invalid_request_error', 'model_not_found'); }
  const protocol = selected.protocol ?? 'responses';
  const native = protocol === format;
  let chat = input;
  if (protocol !== 'raw' && !native) {
    try { chat = format === 'anthropic' ? anthropicRequestToChat(input) : responsesRequestToChat(input); }
    catch (error) { log(400); return failJson(res, format, 400, error.message); }
  }
  let payload;
  try {
    payload = makeProviderRequest(selected, input, format === 'anthropic' ? '/messages' : '/responses');
  } catch (error) { log(400); return failJson(res, format, 400, error.message); }
  try { payload = guardPrivacy(payload, selected); } catch (error) { log(400); return failJson(res, format, 400, error.message, 'privacy_error', 'privacy_blocked'); }
  let key;
  try { key = upstreamKey(selected); } catch (error) { log(503); return failJson(res, format, 503, error.message, 'service_unavailable', 'credential_unavailable'); }
  const streaming = Boolean(protocol === 'raw' ? input.stream : chat.stream);
  const abort = makeSignal(res);
  const outbound = headersFor(selected, key, requestId, streaming ? 'text/event-stream' : 'application/json', req.headers);
  const transport = transportOptions(selected);
  let upstream;
  try { upstream = await requestUpstream(endpointFor(selected, format === 'anthropic' ? '/messages' : '/responses'), { method: 'POST', headers: outbound, body: JSON.stringify(payload), signal: abort.signal, tls: transport.tls, h2: transport.h2 }); }
  catch (error) { abort.cleanup(); const timedOut = error.name === 'TimeoutError'; const status = timedOut ? 504 : 502; if (res.destroyed) { log(timedOut ? 504 : 499); return; } log(status); return failJson(res, format, status, timedOut ? 'Upstream request timed out' : 'Could not reach upstream API endpoint', 'upstream_error', timedOut ? 'upstream_timeout' : 'upstream_unavailable'); }
  if (protocol === 'raw') return await pipeRawResponse(upstream, res, requestId, (status) => log(status), abort);
  if (native && upstream.ok) {
    if (streaming) return await pipeNativeSse(upstream, res, requestId, format, input.model, log, abort);
    try {
      const response = await upstream.json(config.maxResponse);
      if (response?.error || response?.type === 'error') {
        log(502);
        return failJson(res, format, 502, response.error?.message ?? 'Upstream returned an error object', 'upstream_error');
      }
      response.model = input.model;
      const counts = response.usage ?? {};
      const usage = format === 'anthropic' ? anthropicChatUsage(counts) : { prompt_tokens: counts.prompt_tokens ?? counts.input_tokens ?? 0, completion_tokens: counts.completion_tokens ?? counts.output_tokens ?? 0 };
      log(200, usage);
      return json(res, 200, response);
    } catch (error) {
      const timedOut = abort.signal.reason?.name === 'TimeoutError';
      const status = timedOut ? 504 : 502;
      log(status);
      return failJson(res, format, status, timedOut ? 'Upstream request timed out' : error.code === 'upstream_response_too_large' ? error.message : 'Upstream returned invalid JSON', 'upstream_error', timedOut ? 'upstream_timeout' : error.code);
    } finally { abort.cleanup(); }
  }
  if (!upstream.ok) {
    const status = upstream.status;
    try {
      const body = cleanUpstreamError(await upstream.text(config.maxResponse), status);
      log(status);
      const out = format === 'anthropic' ? anthropicFailBody(body?.error?.message ?? 'Upstream error', body?.error?.type ?? 'upstream_error') : body;
      return json(res, status, out, upstreamHeaders(upstream));
    } catch (error) {
      const timedOut = abort.signal.reason?.name === 'TimeoutError';
      const responseStatus = timedOut ? 504 : 502;
      log(responseStatus);
      return failJson(res, format, responseStatus, timedOut ? 'Upstream request timed out' : error.code === 'upstream_response_too_large' ? error.message : 'Could not read upstream error response', 'upstream_error', timedOut ? 'upstream_timeout' : error.code ?? 'upstream_read_error');
    } finally { abort.cleanup(); }
  }
  if (streaming) {
    try {
      res.writeHead(200, { ...sseHeaders(), 'x-request-id': requestId });
      const writer = format === 'anthropic'
        ? new AnthropicWriter(res, { model: input.model, inputTokens: Math.max(1, Math.ceil(JSON.stringify(input).length / 3.6)), id: `msg_${requestId}` })
        : new ResponsesWriter(res, { model: input.model, id: `resp_${requestId}` });
      let reason = 'stop';
      const result = await pumpUpstream(upstream, protocol, {
        async onReasoning(delta) {
          if (!delta) return;
          if (typeof writer.reasoning === 'function') await writer.reasoning(delta);
          else if (typeof writer.thinking === 'function') await writer.thinking(delta);
        },
        async onDelta(delta) {
          if (delta?.content) await writer.text(delta.content);
          if (delta?.refusal) {
            if (typeof writer.refusal === 'function') await writer.refusal(delta.refusal);
            else if (typeof writer.text === 'function') await writer.text(delta.refusal);
          }
          for (const call of delta?.tool_calls ?? []) {
            if (call.id) await writer.toolStart(call.index ?? 0, call.id, call.function?.name ?? '');
            if (call.function?.arguments) await writer.toolArgs(call.index ?? 0, call.function.arguments);
          }
        },
        async onToolStart(key2, id, name) { await writer.toolStart(key2, id, name); },
        async onToolArgs(key2, partial) { await writer.toolArgs(key2, partial); },
        async onToolFinal(id, name, args) {
          if (writer instanceof AnthropicWriter) await writer.toolFinal(id, id, name, args);
          else await writer.toolFinal?.(id, name, args);
        },
        onFinishReason(r) { if (r) reason = r; }
      });
      if (res.destroyed) { log(abort.signal.reason?.name === 'TimeoutError' ? 504 : 499, result.usage); return; }
      if (result.status === 499) { log(499, result.usage); return; }
      if (result.error || result.status >= 400) {
        const timedOut = abort.signal.reason?.name === 'TimeoutError' || result.error?.name === 'TimeoutError';
        const code = timedOut ? 'upstream_timeout' : 'upstream_error';
        log(timedOut ? 504 : 502, result.usage);
        const failureMessage = timedOut ? 'Upstream request timed out' : result.error?.message ?? 'Upstream stream unavailable';
        await writer.fail(failureMessage, format === 'anthropic' && timedOut ? 'timeout_error' : code);
      }
      else { await writer.finish(reason, result.usage?.completion_tokens ?? 0, result.usage?.prompt_tokens ?? 0); log(200, result.usage); }
    } finally { abort.cleanup(); }
    return;
  }
  try {
    if (protocol === 'raw') return await pipeRawResponse(upstream, res, requestId, (status) => log(status), abort);
    let response; try { response = await upstream.json(config.maxResponse); } catch { log(502); return failJson(res, format, 502, 'Upstream returned invalid JSON', 'upstream_error'); }
    if (!response || typeof response !== 'object' || Array.isArray(response)) { log(502); return failJson(res, format, 502, 'Upstream returned an invalid completion object', 'upstream_error'); }
    if (response.error || response.type === 'error') { log(502); const message = response.error?.message ?? 'Upstream error'; return format === 'anthropic' ? json(res, 502, anthropicFailBody(message, response.error?.type ?? 'upstream_error')) : json(res, 502, response.error ? response : errorBody(message, 'upstream_error')); }
    let completion;
    if (protocol === 'raw') { response.model = input.model; completion = response; }
    else if (protocol === 'openai') { if (!Array.isArray(response.choices)) { log(502); return failJson(res, format, 502, 'OpenAI-compatible upstream response has no choices array', 'upstream_error'); } response.model = input.model; completion = response; }
    else if (protocol === 'anthropic') completion = anthropicToChatCompletion(response, input.model);
    else { if (!Array.isArray(response.output)) { log(502); return failJson(res, format, 502, 'Responses upstream object has no output array', 'upstream_error'); } completion = responsesToChatCompletion(response, input.model); }
    completion.model = input.model;
    const out = format === 'anthropic' ? chatToAnthropicMessage(completion, input.model) : chatToResponsesObject(completion, input.model);
    const usage = completion.usage ? { prompt_tokens: completion.usage.prompt_tokens ?? 0, completion_tokens: completion.usage.completion_tokens ?? 0 } : null;
    log(200, usage);
    return json(res, 200, out);
  } finally { abort.cleanup(); }
}
function parseJsonColumn(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') return value;
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : null; } catch { return null; }
}
function parseUpstreamInput(body, existing = null) {
  body = requireObject(body); const name = validateName(body.name, 'name');
  const protocol = body.protocol ?? existing?.protocol ?? 'responses';
  if (!['responses', 'openai', 'anthropic', 'raw'].includes(protocol)) throw apiError(400, 'protocol must be responses, openai, anthropic, or raw', 'invalid_protocol');
  const baseUrl = normalizeBaseUrl(body.base_url, protocol);
  const key = typeof body.api_key === 'string' ? body.api_key.trim() : '';
  if (!existing && !key) throw apiError(400, 'api_key is required when creating an upstream', 'api_key_required');
  const fingerprint = body.fingerprint === undefined ? (existing?.fingerprint ?? 'auto') : String(body.fingerprint).trim().toLowerCase();
  if (!PROFILE_NAMES.includes(fingerprint)) throw apiError(400, `fingerprint must be one of: ${PROFILE_NAMES.join(', ')}`, 'invalid_fingerprint');
  let extraHeaders = parseJsonColumn(existing?.extra_headers);
  if (body.extra_headers !== undefined) {
    if (body.extra_headers === null || body.extra_headers === '') extraHeaders = null;
    else if (typeof body.extra_headers === 'object' && !Array.isArray(body.extra_headers)) {
      const entries = Object.entries(body.extra_headers);
      if (entries.length > 50) throw apiError(400, 'extra_headers accepts at most 50 entries', 'invalid_headers');
      extraHeaders = Object.fromEntries(entries.map(([headerName, headerValue]) => [String(headerName).trim().toLowerCase(), String(headerValue)]));
    } else throw apiError(400, 'extra_headers must be a JSON object of header name to value', 'invalid_headers');
  }
  const privacyEnabled = body.privacy_enabled === undefined
    ? (existing ? (existing.privacy_config ? parseJsonColumn(existing.privacy_config)?.enabled !== false : false) : true)
    : parseEnabled(body.privacy_enabled);
  const privacyConfig = { enabled: privacyEnabled, action: 'mask', builtin: true };
  return { name, baseUrl, protocol, encryptedKey: key ? secretBox.encrypt(key) : null, enabled: parseEnabled(body.enabled, existing ? Boolean(existing.enabled) : true), fingerprint, extraHeaders, requestPassthrough: null, privacyConfig };
}
function parseRouteInput(body) {
  body = requireObject(body);
  return { publicModel: validateModel(body.public_model, 'public_model'), upstreamId: validateName(body.upstream_id, 'upstream_id'), upstreamModel: validateModel(body.upstream_model, 'upstream_model'), weight: parseWeight(body.weight), enabled: parseEnabled(body.enabled) };
}
async function fetchUpstreamModels(upstream) {
  const protocol = upstream.protocol ?? 'responses';
  const base = withApiVersion(String(upstream.base_url), protocol);
  if (protocol === 'raw') throw apiError(400, 'Raw upstream has no standard model discovery endpoint; provide model IDs explicitly', 'model_discovery_unsupported');
  const endpoint = `${base}/models`;
  let key;
  try { key = upstream.legacy_api_key ?? secretBox.decrypt(upstream.api_key_enc); }
  catch (error) { throw apiError(503, error.message, error.code ?? 'credential_unavailable'); }
  let response;
  const outbound = headersFor(upstream, key, randomUUID(), 'application/json');
  const transport = transportOptions(upstream);
  try { response = await requestUpstream(endpoint, { method: 'GET', headers: outbound, signal: AbortSignal.timeout(15000), tls: transport.tls, h2: transport.h2 }); }
  catch (error) {
    // Model discovery is read-only: retry once over HTTP/1.1 when HTTP/2 negotiation misbehaves.
    try {
      response = await requestUpstream(endpoint, { method: 'GET', headers: outbound, signal: AbortSignal.timeout(15000), preferHttp2: false });
    } catch (retryError) {
      throw apiError(502, `Model listing request to ${endpoint} failed: ${retryError.name === 'TimeoutError' ? 'timeout' : retryError.message}`, 'model_discovery_failed');
    }
  }
  const text = await response.text(config.maxResponse);
  if (!response.ok) throw apiError(502, `Upstream model listing returned HTTP ${response.status}: ${text.slice(0, 300)}`, 'model_discovery_failed');
  let body; try { body = JSON.parse(text); } catch { throw apiError(502, 'Upstream model listing returned invalid JSON', 'model_discovery_failed'); }
  const entries = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const seen = new Set(); const models = [];
  for (const entry of entries) {
    const id = typeof entry === 'string' ? entry : entry?.id ?? entry?.name ?? entry?.model;
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 160 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push({ id: trimmed, display_name: entry?.display_name ?? entry?.displayname ?? null, created_at: Number.isFinite(entry?.created) ? entry.created : null });
  }
  return { endpoint, models };
}
const discoveryTasks = new Map();
function discoveryConfigKey(upstream) {
  return JSON.stringify([upstream.base_url, upstream.protocol, upstream.fingerprint, upstream.extra_headers, upstream.api_key_enc]);
}
async function discoverAndStore(upstream) {
  const active = discoveryTasks.get(upstream.id);
  const key = discoveryConfigKey(upstream);
  if (active?.key === key) return active.task;
  if (active) {
    try { await active.task; } catch { /* retry using the newest saved channel configuration */ }
    const latest = store.getUpstream(upstream.id);
    if (!latest) throw apiError(404, 'Upstream not found', 'upstream_not_found');
    return discoverAndStore(latest);
  }
    const task = (async () => {
      const { endpoint, models } = await fetchUpstreamModels(upstream);
      const latest = store.getUpstream(upstream.id);
      if (!latest) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      if (discoveryConfigKey(latest) !== key) throw apiError(409, 'Upstream configuration changed during model discovery; stale results were discarded', 'stale_model_discovery');
      store.replaceDiscoveredModels(upstream.id, models);
      console.log(`model discovery: ${models.length} models from ${upstream.name} (${endpoint})`);
      return models;
    })();
    discoveryTasks.set(upstream.id, { key, task });
    try { return await task; }
    finally { if (discoveryTasks.get(upstream.id)?.task === task) discoveryTasks.delete(upstream.id); }
  }
function importModels(upstreamId, modelIds, { weight = 1, prefix = '' } = {}) {
  store.addDiscoveredModels(upstreamId, modelIds.map((id) => ({ id })));
  let created = 0; let skipped = 0; const createdModels = [];
  for (const modelId of modelIds) {
    const publicModel = `${prefix}${modelId}`;
    if (store.hasRouteTriple(publicModel, upstreamId, modelId)) { skipped += 1; continue; }
    store.createRoute({ id: randomUUID(), publicModel, upstreamId, upstreamModel: modelId, weight, enabled: true });
    created += 1; createdModels.push(publicModel);
  }
  return { created, skipped, models: createdModels };
}
async function handleAdminApi(req, res, url) {
  try {
    const path = url.pathname.replace(/^\/admin\/api/, '') || '/';
    if (path === '/login' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 4096));
      if (body.username !== 'admin' || typeof body.password !== 'string' || body.password.length > 256 || !await matchesAdminPassword(body.password)) throw apiError(401, '用户名或密码错误', 'admin_authentication_error');
      return json(res, 200, { username: 'admin', authenticated: true });
    }
    await requireAdmin(req);
    if (path === '/fingerprints' && req.method === 'GET') return json(res, 200, fingerprintSync.status());
    if (path === '/fingerprints/sync' && req.method === 'POST') {
      void fingerprintSync.start();
      return json(res, 202, fingerprintSync.status());
    }
    if (path === '/settings/config' && req.method === 'GET') return json(res, 200, store.exportConfiguration());
    if (path === '/settings/config/import' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 2 * 1024 * 1024));
      if (body.format !== 'relay-gateway-config' || body.version !== 1 || !Array.isArray(body.upstreams) || !Array.isArray(body.routes) || (body.speed_routes !== undefined && !Array.isArray(body.speed_routes))) throw apiError(400, 'Expected a Relay gateway config file (format relay-gateway-config, version 1)', 'invalid_config_file');
      if (body.upstreams.length > 500 || body.routes.length > 5000 || (body.speed_routes?.length ?? 0) > 5000) throw apiError(400, 'Config file exceeds limits: 500 upstreams and 5000 routes', 'config_size_limit');
      const current = store.listUpstreams();
      const sourceToTarget = new Map();
      const importedUpstreams = [];
      const seenSourceIds = new Set();
      for (const item of body.upstreams) {
        requireObject(item);
        if (typeof item.id !== 'string' || !item.id || item.id.length > 120 || seenSourceIds.has(item.id)) throw apiError(400, 'Each upstream must have a unique non-empty id', 'invalid_config_file');
        seenSourceIds.add(item.id);
        const protocol = item.protocol ?? 'responses';
        const name = validateName(item.name, 'upstream name');
        const baseUrl = normalizeBaseUrl(item.base_url, protocol);
        const match = current.find((row) => row.id === item.id && row.name === name && row.base_url === baseUrl && row.protocol === protocol)
          ?? current.find((row) => row.name === name && row.base_url === baseUrl && row.protocol === protocol);
        const existing = match ? store.getUpstream(match.id) : null;
        const source = { ...item, name, base_url: baseUrl, protocol,
          enabled: parseEnabled(item.enabled, true), fingerprint: item.fingerprint ?? 'auto',
          extra_headers: item.extra_headers ?? null,
          privacy_enabled: item.privacy_config?.enabled ?? true };
        const parsed = parseUpstreamInput(source, existing);
        const id = existing?.id ?? randomUUID();
        sourceToTarget.set(item.id, id);
        importedUpstreams.push({ id, ...parsed, encryptedKey: parsed.encryptedKey ?? existing?.api_key_enc ?? null });
      }
      const importedRoutes = body.routes.map((item) => {
        requireObject(item);
        if (typeof item.upstream_id !== 'string' || !sourceToTarget.has(item.upstream_id)) throw apiError(400, 'Each route must refer to an upstream in the imported file', 'invalid_config_file');
        const parsed = parseRouteInput({ ...item, upstream_id: sourceToTarget.get(item.upstream_id) });
        return { id: randomUUID(), ...parsed };
      });
      const importedSpeedRoutes = (body.speed_routes ?? []).map((item) => {
        requireObject(item);
        if (typeof item.upstream_id !== 'string' || !sourceToTarget.has(item.upstream_id)) throw apiError(400, 'Each speed route must refer to an upstream in the imported file', 'invalid_config_file');
        return { id: randomUUID(), publicModel: validateModel(item.public_model, 'public_model'), upstreamId: sourceToTarget.get(item.upstream_id), upstreamModel: validateModel(item.upstream_model, 'upstream_model'), enabled: parseEnabled(item.enabled, true) };
      });
      const result = store.importConfiguration({ upstreams: importedUpstreams, routes: importedRoutes, speedRoutes: importedSpeedRoutes });
      return json(res, 200, { imported: true, ...result });
    }
    if (path === '/settings/admin-password' && req.method === 'PUT') {
      const body = requireObject(await readBody(req, 4096));
      const snapshot = adminPassword;
      if (typeof body.current_password !== 'string' || !await matchesAdminPassword(body.current_password)) throw apiError(400, 'Current password is incorrect', 'incorrect_password');
      if (typeof body.new_password !== 'string' || Array.from(body.new_password).length < 6 || body.new_password.length > 256 || /[\u0000-\u0020\u007f]/.test(body.new_password)) throw apiError(400, 'Password must contain 6–256 non-whitespace characters', 'invalid_password');
      const salt = randomBytes(16).toString('hex');
      const saved = JSON.stringify({ salt, hash: await boundedAdminHash(body.new_password, salt) });
      if (adminPassword !== snapshot) throw apiError(409, 'Administrator password changed; retry with the current password', 'password_change_conflict');
      store.setSetting('admin_password', saved);
      adminPassword = saved; verifiedAdminDigest = hashApiKey(body.new_password);
      return json(res, 200, { updated: true });
    }
    if (path === '/requests' && req.method === 'GET') return json(res, 200, store.listRequests(pageOptions(url)));
    if (path === '/routes/bulk' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 65536));
      if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500 || body.ids.some((id) => typeof id !== 'string' || !/^[\w-]{1,120}$/.test(id))) throw apiError(400, 'ids must contain 1–500 route IDs', 'invalid_ids');
      if (!['enable', 'disable', 'delete'].includes(body.action)) throw apiError(400, 'action must be enable, disable or delete', 'invalid_action');
      const ids = [...new Set(body.ids)];
      const changed = body.action === 'delete' ? store.bulkDeleteRoutes(ids) : store.bulkUpdateRoutes(ids, body.action === 'enable');
      return json(res, 200, { changed });
    }
    if (req.method === 'GET' && path === '/overview') return json(res, 200, store.getOverview());
    if (path === '/upstreams' && req.method === 'GET') return json(res, 200, url.searchParams.has('page') || url.searchParams.has('page_size') || url.searchParams.has('q') ? store.listUpstreams(pageOptions(url)) : { data: store.listUpstreams() });
    if (path === '/upstreams' && req.method === 'POST') {
      const upstream = store.createUpstream({ id: randomUUID(), ...parseUpstreamInput(await readBody(req, 65536)) });
      const stored = store.getUpstream(upstream.id);
      discoverAndStore(stored).catch((error) => console.warn(`model discovery for ${stored.name} failed: ${error.message}`));
      return json(res, 201, upstream);
    }
    const upEnabled = path.match(/^\/upstreams\/([\w-]+)\/enabled$/);
    if (upEnabled && req.method === 'PATCH') {
      const body = requireObject(await readBody(req, 4096));
      const enabled = parseEnabled(body.enabled);
      if (!store.setUpstreamEnabled(upEnabled[1], enabled)) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      return json(res, 200, { enabled });
    }
    const up = path.match(/^\/upstreams\/([\w-]+)$/);
    if (up && req.method === 'PUT') {
      const old = store.getUpstream(up[1]); if (!old) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      const updated = store.updateUpstream(old.id, parseUpstreamInput(await readBody(req, 65536), old));
      discoverAndStore(store.getUpstream(updated.id)).catch((error) => console.warn(`model discovery for ${updated.name} failed: ${error.message}`));
      return json(res, 200, updated);
    }
    if (up && req.method === 'DELETE') { if (!store.deleteUpstream(up[1])) throw apiError(404, 'Upstream not found', 'upstream_not_found'); return json(res, 200, { deleted: true }); }
    const upModels = path.match(/^\/upstreams\/([\w-]+)\/models$/);
    if (upModels && req.method === 'GET') {
      if (!store.getUpstream(upModels[1])) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      return json(res, 200, { data: store.listDiscoveredModels().filter((row) => row.upstream_id === upModels[1]) });
    }
    const upDiscover = path.match(/^\/upstreams\/([\w-]+)\/discover$/);
    if (upDiscover && req.method === 'POST') {
      const upstream = store.getUpstream(upDiscover[1]); if (!upstream) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      if (upstream.protocol === 'raw') throw apiError(400, 'Raw upstream has no standard model discovery endpoint; provide model IDs explicitly', 'model_discovery_unsupported');
      const models = await discoverAndStore(upstream);
      return json(res, 200, { data: store.listDiscoveredModels().filter((row) => row.upstream_id === upstream.id), count: models.length });
    }
    const upImport = path.match(/^\/upstreams\/([\w-]+)\/import$/);
    if (upImport && req.method === 'POST') {
      const upstream = store.getUpstream(upImport[1]); if (!upstream) throw apiError(404, 'Upstream not found', 'upstream_not_found');
      const body = await readBody(req, 65536).catch(() => ({}));
       const requested = Array.isArray(body?.models) && body.models.length ? body.models.map((model) => validateModel(model, 'model')) : [];
      let modelIds = requested;
      if (!modelIds.length) {
        const stored = store.listDiscoveredModels().filter((row) => row.upstream_id === upstream.id).map((row) => row.model_id);
        if (stored.length) modelIds = stored;
        else if (upstream.protocol === 'raw') throw apiError(400, 'Raw upstream has no standard model discovery endpoint; provide model IDs explicitly', 'model_discovery_unsupported');
        else modelIds = (await discoverAndStore(upstream)).map((model) => model.id);
      }
      const weight = parseWeight(body?.weight);
      const prefix = typeof body?.prefix === 'string' ? body.prefix.trim() : '';
      if (prefix && prefix.length > 40) throw apiError(400, 'prefix must be at most 40 characters', 'invalid_field');
      return json(res, 200, importModels(upstream.id, modelIds, { weight, prefix }));
    }
    if (path === '/speed-routes' && req.method === 'GET') return json(res, 200, url.searchParams.has('page') || url.searchParams.has('page_size') || url.searchParams.has('q') ? store.listSpeedRouteGroups(pageOptions(url)) : { data: store.listSpeedRouteGroups() });
    if (path === '/speed-routes' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 16384));
      const publicModel = validateModel(body.public_model, 'public_model');
      const upstreamId = validateName(body.upstream_id, 'upstream_id');
      const upstreamModel = validateModel(body.upstream_model, 'upstream_model');
      const upstream = store.getUpstream(upstreamId);
      if (!upstream || !upstream.enabled) throw apiError(404, 'Enabled upstream not found', 'upstream_not_found');
      if (!store.hasDiscoveredModel(upstreamId, upstreamModel)) throw apiError(400, 'Select an upstream model returned by discovery for this channel', 'speed_route_model_not_discovered');
      if (store.hasSpeedRoute(publicModel, upstreamId, upstreamModel)) throw apiError(409, 'This channel/model member already exists in the public model group', 'speed_route_exists');
      return json(res, 201, store.createSpeedRoute({ id: randomUUID(), publicModel, upstreamId, upstreamModel, enabled: parseEnabled(body.enabled) }));
    }
    const speedRoute = path.match(/^\/speed-routes\/([\w-]+)$/);
    if (speedRoute && req.method === 'PATCH') {
      const body = requireObject(await readBody(req, 4096));
      if (!store.setSpeedRouteEnabled(speedRoute[1], parseEnabled(body.enabled))) throw apiError(404, 'Speed route not found', 'speed_route_not_found');
      return json(res, 200, { enabled: body.enabled });
    }
    if (speedRoute && req.method === 'DELETE') {
      if (!store.deleteSpeedRoute(speedRoute[1])) throw apiError(404, 'Speed route not found', 'speed_route_not_found');
      return json(res, 200, { deleted: true });
    }
    if (path === '/routes' && req.method === 'GET') return json(res, 200, url.searchParams.has('page') || url.searchParams.has('page_size') || url.searchParams.has('q') ? store.listRoutes(pageOptions(url)) : { data: store.listRoutes() });
    if (path === '/routes' && req.method === 'POST') { const data = parseRouteInput(await readBody(req, 65536)); if (!store.getUpstream(data.upstreamId)) throw apiError(404, 'Upstream not found', 'upstream_not_found'); return json(res, 201, store.createRoute({ id: randomUUID(), ...data })); }
    const route = path.match(/^\/routes\/([\w-]+)$/);
    if (route && req.method === 'PUT') { if (!store.getRoute(route[1])) throw apiError(404, 'Route not found', 'route_not_found'); const data = parseRouteInput(await readBody(req, 65536)); if (!store.getUpstream(data.upstreamId)) throw apiError(404, 'Upstream not found', 'upstream_not_found'); return json(res, 200, store.updateRoute(route[1], data)); }
    if (route && req.method === 'DELETE') { if (!store.deleteRoute(route[1])) throw apiError(404, 'Route not found', 'route_not_found'); return json(res, 200, { deleted: true }); }
    if (path === '/keys' && req.method === 'GET') return json(res, 200, url.searchParams.has('page') || url.searchParams.has('page_size') || url.searchParams.has('q') ? store.listApiKeys(pageOptions(url)) : { data: store.listApiKeys() });
    if (path === '/keys' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 65536)); const name = validateName(body.name, 'name');
      const prefix = randomBytes(6).toString('hex'); const token = `gw_${prefix}.${randomBytes(32).toString('base64url')}`;
      const routingMode = parseRoutingMode(body.routing_mode);
      const item = store.createApiKey({ id: randomUUID(), prefix, name, secretHash: hashApiKey(token), secretEnc: secretBox.encrypt(token), routingMode }); return json(res, 201, { ...item, token });
    }
    if (path === '/keys/bulk' && req.method === 'POST') {
      const body = requireObject(await readBody(req, 65536));
      if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 100) throw apiError(400, 'keys must contain 1–100 entries', 'invalid_keys');
      const created = body.keys.map((entry) => {
        const item = requireObject(entry);
        const name = validateName(item.name, 'name');
        const routingMode = parseRoutingMode(item.routing_mode);
        const prefix = randomBytes(6).toString('hex');
        const token = `gw_${prefix}.${randomBytes(32).toString('base64url')}`;
        return { id: randomUUID(), prefix, name, secretHash: hashApiKey(token), secretEnc: secretBox.encrypt(token), routingMode, token };
      });
      store.createApiKeys(created);
      const rows = new Map(store.listApiKeys().map((row) => [row.prefix, row]));
      return json(res, 201, { data: created.map(({ prefix, token }) => ({ ...rows.get(prefix), token })) });
    }
    if (['/keys/bulk/delete', '/keys/bulk/revoke'].includes(path) && req.method === 'POST') {
      const body = requireObject(await readBody(req, 65536));
      if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500 || body.ids.some((id) => typeof id !== 'string')) throw apiError(400, 'ids must contain 1–500 key IDs', 'invalid_ids');
      return json(res, 200, { deleted: store.deleteApiKeys([...new Set(body.ids)]) });
    }
    const keyMode = path.match(/^\/keys\/([\w-]+)\/routing-mode$/);
    if (keyMode && req.method === 'PATCH') {
      const body = requireObject(await readBody(req, 4096));
      const routingMode = parseRoutingMode(body.routing_mode);
      if (!store.updateApiKeyRoutingMode(keyMode[1], routingMode)) throw apiError(404, 'Active API key not found', 'api_key_not_found');
      return json(res, 200, { routing_mode: routingMode });
    }
    const keyCopy = path.match(/^\/keys\/([\w-]+)\/copy$/);
    if (keyCopy && req.method === 'POST') {
      const key = store.getApiKeyById(keyCopy[1]);
      if (!key) throw apiError(404, 'Active API key not found', 'api_key_not_found');
      if (!key.secret_enc) {
        const token = `gw_${key.prefix}.${randomBytes(32).toString('base64url')}`;
        const saved = store.saveApiKeySecret(key.id, hashApiKey(token), secretBox.encrypt(token));
        if (saved) return json(res, 200, { token, rotated: true });
        const refreshed = store.getApiKeyById(key.id);
        if (!refreshed || !refreshed.enabled || !refreshed.secret_enc) throw apiError(409, 'API key changed while copying; retry the copy action', 'key_copy_conflict');
        try { return json(res, 200, { token: secretBox.decrypt(refreshed.secret_enc), rotated: false }); }
        catch (error) { throw apiError(503, error.message, error.code ?? 'credential_unavailable'); }
      }
      try { return json(res, 200, { token: secretBox.decrypt(key.secret_enc), rotated: false }); }
      catch (error) { throw apiError(503, error.message, error.code ?? 'credential_unavailable'); }
    }
    const apiKey = path.match(/^\/keys\/([\w-]+)$/);
    if (apiKey && req.method === 'DELETE') { if (!store.deleteApiKey(apiKey[1])) throw apiError(404, 'API key not found', 'api_key_not_found'); return json(res, 200, { deleted: true }); }
    throw apiError(404, 'Admin API route not found', 'not_found');
  } catch (error) { return adminError(res, error); }
}
const assets = new Map([['/admin', ['index.html', 'text/html; charset=utf-8']], ['/admin/', ['index.html', 'text/html; charset=utf-8']], ['/admin/index.html', ['index.html', 'text/html; charset=utf-8']], ['/admin/app.js', ['app.js', 'text/javascript; charset=utf-8']], ['/admin/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/admin/theme.css', ['theme.css', 'text/css; charset=utf-8']]]);
function serveAdmin(res, pathname) {
  const asset = assets.get(pathname); if (!asset) return false;
  try {
    const body = readFileSync(resolve(here, '../public/admin', asset[0]));
    res.writeHead(200, { 'content-type': asset[1], 'cache-control': ['index.html', 'app.js'].includes(asset[0]) ? 'no-store' : 'public, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" });
    res.end(body);
  } catch { json(res, 503, errorBody('Admin UI assets are unavailable', 'service_unavailable')); }
  return true;
}
async function handle(req, res) {
  const requestId = randomUUID(); res.setHeader('x-request-id', requestId);
  let url; try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, errorBody('Malformed request URL', 'invalid_request_error')); }
  if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { status: 'ok' });
  if (req.method === 'GET' && serveAdmin(res, url.pathname)) return;
  if (url.pathname.startsWith('/admin/api/')) return handleAdminApi(req, res, url);
  if (!url.pathname.startsWith('/v1/')) return json(res, 404, errorBody('Not found', 'invalid_request_error', 'not_found'));
  const identity = apiKeyIdentity(req); if (!identity) return json(res, 401, errorBody('Invalid API key', 'authentication_error'));
  if (req.method === 'GET' && url.pathname === '/v1/models') return listModels(res, identity);
  const match = req.method === 'GET' ? url.pathname.match(/^\/v1\/models\/([^/]+)$/) : null;
  if (match) { let model; try { model = decodeURIComponent(match[1]); } catch { return json(res, 400, errorBody('Malformed model ID', 'invalid_request_error')); } return listModels(res, identity, model); }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return handleChat(req, res, requestId, identity);
  if (req.method === 'POST' && url.pathname === '/v1/responses') return handleInbound(req, res, requestId, identity, 'responses');
  if (req.method === 'POST' && url.pathname === '/v1/messages') return handleInbound(req, res, requestId, identity, 'anthropic');
  if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') return handleCountTokens(req, res, requestId, identity);
  return json(res, 404, errorBody('Not found', 'invalid_request_error', 'not_found'));
}
if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0) throw new Error('UPSTREAM_TIMEOUT_MS must be positive');
if (!Number.isSafeInteger(config.requestTimeout) || config.requestTimeout < 1 || config.requestTimeout > 2147483647) throw new Error('REQUEST_TIMEOUT_MS must be 1–2147483647');
if (!Number.isSafeInteger(config.maxResponse) || config.maxResponse < 1) throw new Error('MAX_UPSTREAM_RESPONSE_BYTES must be a positive safe integer');
if (!Number.isInteger(config.maxBody) || config.maxBody < 1) throw new Error('MAX_BODY_BYTES must be a positive integer');
if (!config.masterKey) {
  try {
    console.warn(`MASTER_KEY is unset; using the generated key file at ${secretBox.source}. Keep this file with the database across restarts.`);
  } catch (error) {
    console.error(`Cannot create the master key file at ${config.masterKeyFile}: ${error.message}`);
    console.error('Mount a writable volume at the database directory, or set MASTER_KEY explicitly.');
    process.exit(1);
  }
} else console.warn(`Upstream credentials are encrypted with ${secretBox.source}. Keep MASTER_KEY stable across restarts.`);
if (!isLoopback && !config.proxyKey) console.warn('PROXY_API_KEY is unset; clients must use a key created in the admin console at /admin.');
else if (!isLoopback && config.proxyKey.length < 32) console.warn('PROXY_API_KEY is shorter than 32 characters; use a longer value for public deployments.');
if (!isLoopback && config.adminKey && config.adminKey.length < 6) console.warn('ADMIN_API_KEY is shorter than 6 characters; change the admin password in Admin Settings.');
if (!isLoopback && adminPassword && JSON.parse(adminPassword).hash === hashApiKey('123456')) console.warn('Admin login is still using the initial password 123456. Change it in Admin Settings.');
const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_PROJECT_ID);
const storage = storageStatus({ databasePath: config.databasePath });
if (onRailway && storage && !storage.persistent) {
  console.warn('--------------------------------------------------------------------------');
  console.warn('No persistent volume is mounted for the database directory.');
  console.warn(`DATABASE_PATH=${config.databasePath} lives on the container filesystem (mount ${storage.mountPoint}, ${storage.fsType}).`);
  console.warn('The next redeploy starts with an empty database, a new master key and the initial admin password.');
  console.warn('Attach a volume to this service at /app/data, then redeploy. See docs/railway.md.');
  console.warn('--------------------------------------------------------------------------');
}
if (onRailway && !config.masterKey && storage?.persistent) {
  const keyStorage = storageStatus({ databasePath: config.masterKeyFile });
  if (keyStorage && !keyStorage.persistent) {
    console.warn('--------------------------------------------------------------------------');
    console.warn(`The database is on a volume, but the master key file ${config.masterKeyFile} is not.`);
    console.warn('A redeploy regenerates the key, and every saved upstream credential becomes undecryptable.');
    console.warn('Set MASTER_KEY_FILE under the volume path, or set MASTER_KEY explicitly.');
    console.warn('--------------------------------------------------------------------------');
  }
}
const server = http.createServer({ requestTimeout: config.requestTimeout, headersTimeout: Math.min(config.requestTimeout, 15000), connectionsCheckingInterval: Math.min(1000, config.requestTimeout) }, (req, res) => handle(req, res).catch((error) => {
  if (res.destroyed) return;
  if (res.headersSent) { if (!res.writableEnded) { try { res.end(); } catch { /* socket already gone */ } } return; }
  const status = error instanceof UnsupportedFeatureError ? 400 : error.status ?? 500;
  const message = status === 500 ? 'Internal server error' : error.message;
  json(res, status, String(req.url ?? '').startsWith('/v1/messages') ? anthropicFailBody(message, status >= 500 ? 'api_error' : 'invalid_request_error') : errorBody(message, status >= 500 ? 'internal_error' : 'invalid_request_error', error.code));
}));
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} on ${config.host} is already in use. Stop the process holding it or start with a free PORT.`);
    console.error(`Windows: netstat -ano | findstr :${config.port}  then  taskkill /PID <pid> /F`);
    console.error(`macOS/Linux: lsof -i :${config.port}  then  kill <pid>`);
  } else if (error.code === 'EACCES') {
    console.error(`Permission denied binding ${config.host}:${config.port}. Use a port above 1024 or grant the service account access.`);
  } else {
    console.error(`Gateway failed to listen on ${config.host}:${config.port}: ${error.message}`);
  }
  process.exit(1);
});
server.keepAliveTimeout = 65_000;
server.listen(config.port, config.host, () => {
  console.log(`responses-compat-gateway listening on http://${config.host}:${config.port}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  try { store.flushPending(); } catch { /* best effort */ }
  server.close(() => process.exit(0));
});
process.on('beforeExit', () => { try { store.flushPending(); } catch { /* best effort */ } });

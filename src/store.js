import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const filename = resolve(process.env.DATABASE_PATH ?? 'data/gateway.db');
process.umask(0o077);
mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
let pendingLogs = [];
const pendingTouches = new Map();
let flushTimer = null;
const FLUSH_INTERVAL_MS = 250;
function flushPending() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (pendingLogs.length) {
    const rows = pendingLogs; pendingLogs = [];
    try {
      db.exec('BEGIN');
      const insert = db.prepare(`INSERT INTO request_logs(request_id, key_prefix, public_model, upstream_id, upstream_name, status, duration_ms, input_tokens, output_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of rows) insert.run(...row);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      console.error(`request log flush failed (${rows.length} rows): ${error.message}`);
    }
  }
  if (pendingTouches.size) {
    const entries = [...pendingTouches]; pendingTouches.clear();
    try {
      db.exec('BEGIN');
      const touch = db.prepare('UPDATE api_keys SET last_used_at=? WHERE id=?');
      for (const [id, at] of entries) touch.run(at, id);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
      console.error(`api key touch flush failed: ${error.message}`);
    }
  }
}
function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(flushPending, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}
const db = new DatabaseSync(filename);
try { chmodSync(filename, 0o600); } catch { /* Windows ACLs are managed by the host. */ }
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
db.exec(`
  CREATE TABLE IF NOT EXISTS upstreams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'responses',
    auto_route INTEGER NOT NULL DEFAULT 1 CHECK(auto_route IN (0, 1)),
    fingerprint TEXT NOT NULL DEFAULT 'auto',
    extra_headers TEXT,
    api_key_enc TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS model_routes (
    id TEXT PRIMARY KEY,
    public_model TEXT NOT NULL,
    upstream_id TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    upstream_model TEXT NOT NULL,
    weight INTEGER NOT NULL DEFAULT 1 CHECK(weight BETWEEN 1 AND 1000),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(public_model, upstream_id, upstream_model)
  );
  CREATE INDEX IF NOT EXISTS idx_model_routes_lookup ON model_routes(public_model, enabled);
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    prefix TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    secret_enc TEXT,
    allowed_models TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS request_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    key_prefix TEXT,
    public_model TEXT,
    upstream_id TEXT,
    upstream_name TEXT,
    status INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_request_logs_created ON request_logs(created_at DESC);
  CREATE TABLE IF NOT EXISTS discovered_models (
    upstream_id TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT,
    created_at INTEGER,
    discovered_at INTEGER NOT NULL,
    PRIMARY KEY (upstream_id, model_id)
  );
  CREATE INDEX IF NOT EXISTS idx_discovered_models_model ON discovered_models(model_id);
`);
const upstreamColumns = db.prepare('PRAGMA table_info(upstreams)').all().map((column) => column.name);
if (!upstreamColumns.includes('protocol')) db.exec("ALTER TABLE upstreams ADD COLUMN protocol TEXT NOT NULL DEFAULT 'responses'");
if (!upstreamColumns.includes('auto_route')) db.exec('ALTER TABLE upstreams ADD COLUMN auto_route INTEGER NOT NULL DEFAULT 1');
if (!upstreamColumns.includes('fingerprint')) db.exec("ALTER TABLE upstreams ADD COLUMN fingerprint TEXT NOT NULL DEFAULT 'auto'");
if (!upstreamColumns.includes('extra_headers')) db.exec('ALTER TABLE upstreams ADD COLUMN extra_headers TEXT');
if (!upstreamColumns.includes('request_passthrough')) db.exec('ALTER TABLE upstreams ADD COLUMN request_passthrough TEXT');
if (!upstreamColumns.includes('privacy_config')) db.exec('ALTER TABLE upstreams ADD COLUMN privacy_config TEXT');
const apiKeyColumns = db.prepare('PRAGMA table_info(api_keys)').all().map((column) => column.name);
if (!apiKeyColumns.includes('secret_enc')) db.exec('ALTER TABLE api_keys ADD COLUMN secret_enc TEXT');

const safeUpstream = (row) => row ? ({
  id: row.id, name: row.name, base_url: row.base_url, protocol: row.protocol ?? 'responses',
  auto_route: row.auto_route === undefined ? true : Boolean(row.auto_route),
  fingerprint: row.fingerprint ?? 'auto',
  extra_headers: row.extra_headers ? JSON.parse(row.extra_headers) : null,
  request_passthrough: row.request_passthrough ? JSON.parse(row.request_passthrough) : null,
  privacy_config: row.privacy_config ? JSON.parse(row.privacy_config) : null,
  enabled: Boolean(row.enabled), has_api_key: Boolean(row.api_key_enc),
  created_at: row.created_at, updated_at: row.updated_at
}) : null;
const safeRoute = (row) => row ? ({
  id: row.id, public_model: row.public_model, upstream_id: row.upstream_id,
  upstream_name: row.upstream_name, protocol: row.protocol ?? 'responses', upstream_model: row.upstream_model,
  weight: row.weight, enabled: Boolean(row.enabled),
  upstream_enabled: Boolean(row.upstream_enabled),
  effective_enabled: Boolean(row.enabled && row.upstream_enabled),
  created_at: row.created_at, updated_at: row.updated_at
}) : null;

export const store = {
  listUpstreams() {
    return db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM discovered_models d WHERE d.upstream_id=u.id) AS model_count
      FROM upstreams u ORDER BY u.created_at DESC, u.id`).all().map((row) => ({ ...safeUpstream(row), model_count: row.model_count ?? 0 }));
  },
  getUpstream(id) {
    return db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id) ?? null;
  },
  createUpstream({ id, name, baseUrl, protocol, encryptedKey, enabled, autoRoute = true, fingerprint = 'auto', extraHeaders = null, requestPassthrough = null, privacyConfig = null }) {
    const now = Date.now();
    db.prepare('INSERT INTO upstreams(id, name, base_url, protocol, auto_route, fingerprint, extra_headers, request_passthrough, privacy_config, api_key_enc, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, baseUrl, protocol, Number(autoRoute), fingerprint, extraHeaders ? JSON.stringify(extraHeaders) : null, requestPassthrough ? JSON.stringify(requestPassthrough) : null, privacyConfig ? JSON.stringify(privacyConfig) : null, encryptedKey, Number(enabled), now, now);
    return safeUpstream(this.getUpstream(id));
  },
  updateUpstream(id, { name, baseUrl, protocol, encryptedKey, enabled, autoRoute = true, fingerprint = 'auto', extraHeaders = null, requestPassthrough = null, privacyConfig = null }) {
    const now = Date.now();
    if (encryptedKey) {
      db.prepare('UPDATE upstreams SET name=?, base_url=?, protocol=?, auto_route=?, fingerprint=?, extra_headers=?, request_passthrough=?, privacy_config=?, api_key_enc=?, enabled=?, updated_at=? WHERE id=?')
        .run(name, baseUrl, protocol, Number(autoRoute), fingerprint, extraHeaders ? JSON.stringify(extraHeaders) : null, requestPassthrough ? JSON.stringify(requestPassthrough) : null, privacyConfig ? JSON.stringify(privacyConfig) : null, encryptedKey, Number(enabled), now, id);
    } else {
      db.prepare('UPDATE upstreams SET name=?, base_url=?, protocol=?, auto_route=?, fingerprint=?, extra_headers=?, request_passthrough=?, privacy_config=?, enabled=?, updated_at=? WHERE id=?')
        .run(name, baseUrl, protocol, Number(autoRoute), fingerprint, extraHeaders ? JSON.stringify(extraHeaders) : null, requestPassthrough ? JSON.stringify(requestPassthrough) : null, privacyConfig ? JSON.stringify(privacyConfig) : null, Number(enabled), now, id);
    }
    return safeUpstream(this.getUpstream(id));
  },
  setUpstreamEnabled(id, enabled) {
    return db.prepare('UPDATE upstreams SET enabled=?, updated_at=? WHERE id=?').run(Number(enabled), Date.now(), id).changes > 0;
  },
  deleteUpstream(id) {
    return db.prepare('DELETE FROM upstreams WHERE id = ?').run(id).changes > 0;
  },
  listRoutes() {
    return db.prepare(`SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.enabled AS upstream_enabled
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      ORDER BY r.public_model, r.created_at, r.id`).all().map(safeRoute);
  },
  getRoute(id) {
    const row = db.prepare(`SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.enabled AS upstream_enabled
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.id=?`).get(id);
    return safeRoute(row);
  },
  getRoutesForModel(publicModel) {
    return db.prepare(`SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.fingerprint AS fingerprint, u.extra_headers AS extra_headers, u.request_passthrough AS request_passthrough,
      u.base_url AS upstream_base_url, u.api_key_enc AS upstream_api_key_enc, u.enabled AS upstream_enabled, u.privacy_config AS privacy_config
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 ORDER BY r.id`).all(publicModel);
  },
  hasModelRoutes(publicModel) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE public_model=? LIMIT 1').get(publicModel));
  },
  hasRouteTriple(publicModel, upstreamId, upstreamModel) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE public_model=? AND upstream_id=? AND upstream_model=?').get(publicModel, upstreamId, upstreamModel));
  },
  replaceDiscoveredModels(upstreamId, models) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM discovered_models WHERE upstream_id=?').run(upstreamId);
      const insert = db.prepare('INSERT OR REPLACE INTO discovered_models(upstream_id, model_id, display_name, created_at, discovered_at) VALUES (?, ?, ?, ?, ?)');
      for (const model of models) insert.run(upstreamId, model.id, model.display_name ?? null, model.created_at ?? null, now);
      db.exec('COMMIT');
      return models.length;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  },
  clearDiscoveredModels(upstreamId) {
    return db.prepare('DELETE FROM discovered_models WHERE upstream_id=?').run(upstreamId).changes;
  },
  listDiscoveredModels() {
    return db.prepare(`SELECT d.*, u.name AS upstream_name, u.protocol AS protocol,
      EXISTS(SELECT 1 FROM model_routes r WHERE r.upstream_id=d.upstream_id AND r.upstream_model=d.model_id) AS routed
      FROM discovered_models d JOIN upstreams u ON u.id=d.upstream_id
      ORDER BY d.upstream_id, d.model_id`).all();
  },
  hasDiscoveredModel(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM discovered_models WHERE model_id=? LIMIT 1').get(modelId));
  },
  createRoute({ id, publicModel, upstreamId, upstreamModel, weight, enabled }) {
    const now = Date.now();
    db.prepare(`INSERT INTO model_routes(id, public_model, upstream_id, upstream_model, weight, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, publicModel, upstreamId, upstreamModel, weight, Number(enabled), now, now);
    return this.getRoute(id);
  },
  updateRoute(id, { publicModel, upstreamId, upstreamModel, weight, enabled }) {
    db.prepare(`UPDATE model_routes SET public_model=?, upstream_id=?, upstream_model=?, weight=?, enabled=?, updated_at=? WHERE id=?`)
      .run(publicModel, upstreamId, upstreamModel, weight, Number(enabled), Date.now(), id);
    return this.getRoute(id);
  },
  deleteRoute(id) {
    return db.prepare('DELETE FROM model_routes WHERE id=?').run(id).changes > 0;
  },
  bulkUpdateRoutes(ids, enabled) {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return db.prepare(`UPDATE model_routes SET enabled=?, updated_at=? WHERE id IN (${placeholders})`).run(Number(enabled), Date.now(), ...ids).changes;
  },
  bulkDeleteRoutes(ids) {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return db.prepare(`DELETE FROM model_routes WHERE id IN (${placeholders})`).run(...ids).changes;
  },
  getSetting(key) {
    return db.prepare('SELECT setting_value FROM app_settings WHERE setting_key=?').get(key)?.setting_value ?? null;
  },
  setSetting(key, value) {
    db.prepare(`INSERT INTO app_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at`).run(key, value, Date.now());
  },
  listRoutedModels() {
    return db.prepare(`SELECT DISTINCT r.public_model AS id FROM model_routes r
      JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1 ORDER BY id`).all().map((row) => row.id);
  },
  hasRoutedModel(modelId) {
    return Boolean(db.prepare(`SELECT 1 FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 LIMIT 1`).get(modelId));
  },
  listAutoRouteUpstreams(skipUpstreamId = null) {
    const rows = db.prepare(`SELECT id, name, base_url, protocol, api_key_enc, enabled, auto_route, fingerprint, extra_headers, request_passthrough, privacy_config FROM upstreams
      WHERE enabled=1 AND auto_route=1 ORDER BY id`).all();
    return skipUpstreamId ? rows.filter((row) => row.id !== skipUpstreamId) : rows;
  },
  findAutoRouteUpstreamsForModel(modelId) {
    return db.prepare(`SELECT u.id, u.name, u.base_url, u.protocol, u.api_key_enc, u.enabled, u.auto_route, u.fingerprint, u.extra_headers, u.request_passthrough, u.privacy_config
      FROM discovered_models d JOIN upstreams u ON u.id=d.upstream_id
      WHERE d.model_id=? AND u.enabled=1 AND u.auto_route=1 ORDER BY u.id`).all(modelId);
  },
  isDiscoveredAnywhere(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM discovered_models WHERE model_id=? LIMIT 1').get(modelId));
  },
  createApiKey({ id, prefix, name, secretHash, secretEnc = null, allowedModels }) {
    db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(id, prefix, name, secretHash, secretEnc, allowedModels ? JSON.stringify(allowedModels) : null, Date.now());
    return this.listApiKeys().find((row) => row.prefix === prefix);
  },
  createApiKeys(items) {
    const insert = db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const item of items) insert.run(item.id, item.prefix, item.name, item.secretHash, item.secretEnc, item.allowedModels ? JSON.stringify(item.allowedModels) : null, now);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  },
  getApiKeyByPrefix(prefix) {
    return db.prepare('SELECT * FROM api_keys WHERE prefix=?').get(prefix) ?? null;
  },
  getApiKeyById(id) {
    return db.prepare('SELECT * FROM api_keys WHERE id=?').get(id) ?? null;
  },
  listApiKeys() {
    return db.prepare('SELECT id, prefix, name, secret_enc, allowed_models, enabled, created_at, last_used_at FROM api_keys ORDER BY created_at DESC')
      .all().map((row) => ({
        id: row.id, prefix: row.prefix, name: row.name, has_secret: Boolean(row.secret_enc),
        allowed_models: row.allowed_models ? JSON.parse(row.allowed_models) : null,
        enabled: Boolean(row.enabled), created_at: row.created_at, last_used_at: row.last_used_at
      }));
  },
  disableApiKey(id) {
    return db.prepare('UPDATE api_keys SET enabled=0 WHERE id=? AND enabled=1').run(id).changes > 0;
  },
  disableApiKeys(ids) {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return db.prepare(`UPDATE api_keys SET enabled=0 WHERE enabled=1 AND id IN (${placeholders})`).run(...ids).changes;
  },
  touchApiKey(id) {
    // Buffered: one UPDATE per key per flush window instead of one write per request.
    pendingTouches.set(id, Date.now());
    scheduleFlush();
  },
  recordRequest({ requestId, keyPrefix, publicModel, upstreamId, upstreamName, status, durationMs, inputTokens = 0, outputTokens = 0 }) {
    pendingLogs.push([requestId, keyPrefix, publicModel, upstreamId, upstreamName, status, durationMs, inputTokens, outputTokens, Date.now()]);
    scheduleFlush();
  },
  flushPending() { flushPending(); },
  listRequests({ page = 1, pageSize = 20, query = '' } = {}) {
    flushPending();
    const where = query ? "WHERE instr(lower(COALESCE(public_model,'') || ' ' || COALESCE(upstream_name,'') || ' ' || request_id || ' ' || status), lower(?)) > 0" : '';
    const args = query ? [query] : [];
    const total = db.prepare(`SELECT COUNT(*) AS total FROM request_logs ${where}`).get(...args).total;
    const data = db.prepare(`SELECT request_id, key_prefix, public_model, upstream_name, status, duration_ms, input_tokens, output_tokens, created_at
      FROM request_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, pageSize, (page - 1) * pageSize);
    return { data, total, page, page_size: pageSize };
  },
  getOverview() {
    // Flush buffered request logs so the dashboard never lags behind the live traffic it reports.
    flushPending();
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM upstreams) AS upstreams_total,
      (SELECT COUNT(*) FROM upstreams WHERE enabled=1) AS upstreams_enabled,
      (SELECT COUNT(DISTINCT public_model) FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) AS models_total,
      (SELECT COUNT(*) FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) AS routes_enabled,
      (SELECT COUNT(*) FROM api_keys WHERE enabled=1) AS keys_enabled,
      (SELECT COUNT(*) FROM request_logs WHERE created_at >= ?) AS requests_24h,
      (SELECT COALESCE(SUM(input_tokens),0) FROM request_logs WHERE created_at >= ?) AS input_tokens_24h,
      (SELECT COALESCE(SUM(output_tokens),0) FROM request_logs WHERE created_at >= ?) AS output_tokens_24h`).get(Date.now() - 86400000, Date.now() - 86400000, Date.now() - 86400000);
    const byStatus = db.prepare(`SELECT CASE WHEN status < 400 THEN 'success' WHEN status < 500 THEN 'client_error' ELSE 'upstream_error' END AS category,
      COUNT(*) AS requests FROM request_logs WHERE created_at >= ? GROUP BY category`).all(Date.now() - 86400000);
    const byProvider = db.prepare(`SELECT COALESCE(upstream_name, '未路由') AS name, COUNT(*) AS requests,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM request_logs
      WHERE created_at >= ? GROUP BY upstream_name ORDER BY requests DESC LIMIT 8`).all(Date.now() - 86400000);
    const byModel = db.prepare(`SELECT COALESCE(public_model, '未知模型') AS name, COUNT(*) AS requests,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM request_logs
      WHERE created_at >= ? GROUP BY public_model ORDER BY requests DESC LIMIT 8`).all(Date.now() - 86400000);
    const latency = db.prepare('SELECT COALESCE(AVG(duration_ms),0) AS average_ms FROM request_logs WHERE created_at >= ?').get(Date.now() - 86400000);
    const firstHour = Math.floor(Date.now() / 3600000) * 3600000 - 23 * 3600000;
    const buckets = new Map(db.prepare(`SELECT CAST(created_at / 3600000 AS INTEGER) * 3600000 AS hour, COUNT(*) AS requests,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors FROM request_logs WHERE created_at >= ? GROUP BY hour`).all(firstHour).map((row) => [row.hour, row]));
    const hourly = Array.from({ length: 24 }, (_, index) => { const hour = firstHour + index * 3600000; return buckets.get(hour) ?? { hour, requests: 0, errors: 0 }; });
    const recent = db.prepare(`SELECT request_id, key_prefix, public_model, upstream_name, status, duration_ms,
      input_tokens, output_tokens, created_at FROM request_logs ORDER BY id DESC LIMIT 200`).all();
    return { ...counts, average_ms: Math.round(latency.average_ms), hourly, by_status: byStatus, by_provider: byProvider, by_model: byModel, recent };
  }
};

export function closeStore() { db.close(); }

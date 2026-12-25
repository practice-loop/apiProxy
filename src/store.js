import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const filename = resolve(process.env.DATABASE_PATH || 'data/gateway.db');
const REQUEST_LOG_RETENTION_DAYS = Number(process.env.REQUEST_LOG_RETENTION_DAYS ?? 30);
if (!Number.isInteger(REQUEST_LOG_RETENTION_DAYS) || REQUEST_LOG_RETENTION_DAYS < 0 || REQUEST_LOG_RETENTION_DAYS > 3650) throw new Error('REQUEST_LOG_RETENTION_DAYS must be 0–3650');
process.umask(0o077);
mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
const logFields = `request_id, key_prefix, public_model, upstream_name, status, duration_ms, first_output_ms,
  input_tokens, output_tokens, created_at, first_byte_ms, client_ip, protocol, upstream_protocol,
  streaming, request_bytes, response_bytes, error_code`;
const insertFields = `${logFields}, upstream_id`;
function logResult(row) {
  const { output_tokens, duration_ms, status } = row;
  const rate = status >= 200 && status < 300 && output_tokens > 0 && duration_ms > 0
    ? Number((output_tokens * 1000 / duration_ms).toFixed(2)) : null;
  return { ...row, streaming: row.streaming == null ? null : Boolean(row.streaming), output_tokens_per_second: rate };
}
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
      const insert = db.prepare(`INSERT INTO request_logs(${insertFields}) VALUES (${insertFields.split(',').map(() => '?').join(',')})`);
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
  CREATE INDEX IF NOT EXISTS idx_model_routes_upstream_model ON model_routes(upstream_id, upstream_model);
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
    effort_metadata TEXT,
    PRIMARY KEY (upstream_id, model_id)
  );
  CREATE INDEX IF NOT EXISTS idx_discovered_models_model ON discovered_models(model_id);
`);
const logColumns = new Set(db.prepare('PRAGMA table_info(request_logs)').all().map(column => column.name));
for (const [name, type] of Object.entries({
  first_output_ms: 'INTEGER', first_byte_ms: 'INTEGER', client_ip: 'TEXT', protocol: 'TEXT', upstream_protocol: 'TEXT',
  streaming: 'INTEGER', request_bytes: 'INTEGER', response_bytes: 'INTEGER', error_code: 'TEXT'
})) {
  if (!logColumns.has(name)) db.exec(`ALTER TABLE request_logs ADD COLUMN ${name} ${type}`);
}
if (!db.prepare('PRAGMA table_info(discovered_models)').all().some(column => column.name === 'effort_metadata')) {
  db.exec('ALTER TABLE discovered_models ADD COLUMN effort_metadata TEXT');
}
const searchable = ['public_model', 'upstream_name', 'request_id', 'status', 'client_ip', 'error_code', 'key_prefix'];
let requestLogFtsAvailable = false;
try {
  // Rebuild the external-content index once when the search contract changes.
  // A failed migration must leave the old triggers and index together.
  db.exec('BEGIN IMMEDIATE');
  const indexed = db.prepare('PRAGMA table_info(request_logs_fts)').all().map(column => column.name);
  const changed = indexed.join(',') !== searchable.join(',');
  if (changed) db.exec(`DROP TRIGGER IF EXISTS request_logs_fts_ai;
    DROP TRIGGER IF EXISTS request_logs_fts_ad;
    DROP TRIGGER IF EXISTS request_logs_fts_au;
    DROP TABLE IF EXISTS request_logs_fts;`);
  const fields = searchable.join(', ');
  const values = prefix => searchable.map(name => `${prefix}.${name}`).join(', ');
  const add = `INSERT INTO request_logs_fts(rowid, ${fields}) VALUES (new.id, ${values('new')});`;
  const remove = `INSERT INTO request_logs_fts(request_logs_fts, rowid, ${fields}) VALUES ('delete', old.id, ${values('old')});`;
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS request_logs_fts USING fts5(${fields}, content='request_logs', content_rowid='id', tokenize='trigram');
    CREATE TABLE IF NOT EXISTS request_logs_fts_state (id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_ai AFTER INSERT ON request_logs BEGIN ${add} END;
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_ad AFTER DELETE ON request_logs BEGIN ${remove} END;
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_au AFTER UPDATE OF ${fields} ON request_logs BEGIN ${remove} ${add} END;`);
  if (changed || !db.prepare('SELECT ready FROM request_logs_fts_state WHERE id=1').get()?.ready) {
    db.exec("INSERT INTO request_logs_fts(request_logs_fts) VALUES ('rebuild')");
    db.exec('INSERT OR REPLACE INTO request_logs_fts_state(id, ready) VALUES (1, 1)');
  }
  db.exec('COMMIT');
  requestLogFtsAvailable = true;
} catch (error) {
  try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
  console.warn(`request log FTS unavailable; using bounded-retention scan: ${error.message}`);
}

const upstreamColumns = db.prepare('PRAGMA table_info(upstreams)').all().map((column) => column.name);
if (!upstreamColumns.includes('protocol')) db.exec("ALTER TABLE upstreams ADD COLUMN protocol TEXT NOT NULL DEFAULT 'responses'");
if (!upstreamColumns.includes('auto_route')) db.exec('ALTER TABLE upstreams ADD COLUMN auto_route INTEGER NOT NULL DEFAULT 1');
if (!upstreamColumns.includes('fingerprint')) db.exec("ALTER TABLE upstreams ADD COLUMN fingerprint TEXT NOT NULL DEFAULT 'auto'");
if (!upstreamColumns.includes('extra_headers')) db.exec('ALTER TABLE upstreams ADD COLUMN extra_headers TEXT');
if (!upstreamColumns.includes('request_passthrough')) db.exec('ALTER TABLE upstreams ADD COLUMN request_passthrough TEXT');
if (!upstreamColumns.includes('privacy_config')) db.exec('ALTER TABLE upstreams ADD COLUMN privacy_config TEXT');
// A changed channel may serve a different model catalog, even if discovery fails.
db.exec(`CREATE TRIGGER IF NOT EXISTS reset_model_efforts AFTER UPDATE OF base_url, protocol, api_key_enc, fingerprint, extra_headers ON upstreams
  WHEN OLD.base_url IS NOT NEW.base_url OR OLD.protocol IS NOT NEW.protocol OR OLD.api_key_enc IS NOT NEW.api_key_enc
    OR OLD.fingerprint IS NOT NEW.fingerprint OR OLD.extra_headers IS NOT NEW.extra_headers
  BEGIN UPDATE discovered_models SET effort_metadata=NULL WHERE upstream_id=NEW.id AND effort_metadata IS NOT NULL; END`);
const apiKeyColumns = db.prepare('PRAGMA table_info(api_keys)').all().map((column) => column.name);
if (!apiKeyColumns.includes('secret_enc')) db.exec('ALTER TABLE api_keys ADD COLUMN secret_enc TEXT');

const safeUpstream = (row) => row ? ({
  id: row.id, name: row.name, base_url: row.base_url, protocol: row.protocol ?? 'responses',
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

// Logs are append-only except for retention. Reuse a fixed snapshot for up to
// one hour; reconcile both edges of the rolling window using indexed ranges.
let logSnapshot = null;
function aggregateRange(filter, ...args) {
  return db.prepare(`SELECT CAST(created_at / 3600000 AS INTEGER) * 3600000 AS hour,
      upstream_name, public_model,
      CASE WHEN status < 400 THEN 'success' WHEN status < 500 THEN 'client_error' ELSE 'upstream_error' END AS category,
      COUNT(*) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(duration_ms) AS duration_total
      FROM request_logs WHERE ${filter}
      GROUP BY hour, upstream_name, public_model, category`).all(...args);
}
function logAggregates(now) {
  const cutoff = now - 86400000;
  const version = db.prepare('PRAGMA data_version').get().data_version;
  const lastId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM request_logs').get().id;
  const base = logSnapshot;
  if (!base || version !== base.version || cutoff < base.cutoff || cutoff - base.cutoff >= 3600000 || lastId - base.lastId > 4096) {
    const rows = aggregateRange('created_at >= ?', cutoff);
    // Bound retained groups even when most requests have a distinct model name.
    logSnapshot = rows.length <= 16384 ? { cutoff, version, lastId, rows } : null;
    return rows;
  }
  // Unary + keeps the append scan on the rowid range rather than the entire day.
  const tail = lastId === base.lastId ? [] : aggregateRange('id > ? AND +created_at >= ?', base.lastId, cutoff);
  const expired = aggregateRange('created_at >= ? AND created_at < ? AND id <= ?', base.cutoff, cutoff, base.lastId);
  for (const row of expired) {
    row.requests *= -1; row.input_tokens *= -1; row.output_tokens *= -1; row.duration_total *= -1;
  }
  return base.rows.concat(tail, expired);
}

export const store = {
  listUpstreams(options = null) {
    const base = `SELECT u.*, (SELECT COUNT(*) FROM discovered_models d WHERE d.upstream_id=u.id) AS model_count,
      (SELECT COUNT(*) FROM model_routes r WHERE r.upstream_id=u.id) AS route_count FROM upstreams u`;
    if (!options) return db.prepare(`${base} ORDER BY u.created_at DESC, u.id`).all().map((row) => ({ ...safeUpstream(row), model_count: row.model_count ?? 0, route_count: row.route_count }));
    const pattern = `%${options.query.replace(/[!%_]/g, '!$&')}%`;
    const where = options.query ? " WHERE u.name LIKE ? ESCAPE '!' OR u.base_url LIKE ? ESCAPE '!'" : '';
    const args = options.query ? [pattern, pattern] : [];
    const total = db.prepare(`SELECT COUNT(*) AS total FROM upstreams u${where}`).get(...args).total;
    const rows = db.prepare(`${base}${where} ORDER BY u.created_at DESC, u.id LIMIT ? OFFSET ?`).all(...args, options.pageSize, (options.page - 1) * options.pageSize);
    return { data: rows.map((row) => ({ ...safeUpstream(row), model_count: row.model_count ?? 0, route_count: row.route_count })), total, page: options.page, page_size: options.pageSize };
  },
  getUpstream(id) {
    return db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id) ?? null;
  },
  exportConfiguration() {
    const upstreams = db.prepare(`SELECT id, name, base_url, protocol, enabled, fingerprint, extra_headers, privacy_config
      FROM upstreams ORDER BY name COLLATE NOCASE, id`).all().map((row) => ({
      id: row.id, name: row.name, base_url: row.base_url, protocol: row.protocol,
      enabled: Boolean(row.enabled), fingerprint: row.fingerprint ?? 'auto',
      extra_headers: row.extra_headers ? JSON.parse(row.extra_headers) : null,
      privacy_config: row.privacy_config ? JSON.parse(row.privacy_config) : null
    }));
    const routes = db.prepare(`SELECT id, public_model, upstream_id, upstream_model, weight, enabled
      FROM model_routes ORDER BY public_model, upstream_id, upstream_model`).all().map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
    return { format: 'relay-gateway-config', version: 1, exported_at: new Date().toISOString(), upstreams, routes };
  },
  importConfiguration({ upstreams, routes }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const saveUpstream = db.prepare(`INSERT INTO upstreams(id, name, base_url, protocol, auto_route, fingerprint, extra_headers, request_passthrough, privacy_config, api_key_enc, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, base_url=excluded.base_url, protocol=excluded.protocol,
          fingerprint=excluded.fingerprint, extra_headers=excluded.extra_headers, privacy_config=excluded.privacy_config,
          api_key_enc=COALESCE(excluded.api_key_enc, upstreams.api_key_enc), enabled=excluded.enabled, updated_at=excluded.updated_at`);
      for (const upstream of upstreams) {
        const now = Date.now();
        saveUpstream.run(upstream.id, upstream.name, upstream.baseUrl, upstream.protocol, upstream.fingerprint,
          upstream.extraHeaders ? JSON.stringify(upstream.extraHeaders) : null,
          upstream.privacyConfig ? JSON.stringify(upstream.privacyConfig) : null,
          upstream.encryptedKey, Number(upstream.enabled), now, now);
      }
      const findRoute = db.prepare('SELECT id FROM model_routes WHERE public_model=? AND upstream_id=? AND upstream_model=?');
      const insertRoute = db.prepare(`INSERT INTO model_routes(id, public_model, upstream_id, upstream_model, weight, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const updateRoute = db.prepare('UPDATE model_routes SET weight=?, enabled=?, updated_at=? WHERE id=?');
      for (const route of routes) {
        const existing = findRoute.get(route.publicModel, route.upstreamId, route.upstreamModel);
        if (existing) updateRoute.run(route.weight, Number(route.enabled), Date.now(), existing.id);
        else { const now = Date.now(); insertRoute.run(route.id, route.publicModel, route.upstreamId, route.upstreamModel, route.weight, Number(route.enabled), now, now); }
      }
      db.exec('COMMIT');
      return { upstreams: upstreams.length, routes: routes.length };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  },
  createUpstream({ id, name, baseUrl, protocol, encryptedKey, enabled, autoRoute = false, fingerprint = 'auto', extraHeaders = null, requestPassthrough = null, privacyConfig = null }) {
    const now = Date.now();
    db.prepare('INSERT INTO upstreams(id, name, base_url, protocol, auto_route, fingerprint, extra_headers, request_passthrough, privacy_config, api_key_enc, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, name, baseUrl, protocol, Number(autoRoute), fingerprint, extraHeaders ? JSON.stringify(extraHeaders) : null, requestPassthrough ? JSON.stringify(requestPassthrough) : null, privacyConfig ? JSON.stringify(privacyConfig) : null, encryptedKey, Number(enabled), now, now);
    return safeUpstream(this.getUpstream(id));
  },
  updateUpstream(id, { name, baseUrl, protocol, encryptedKey, enabled, autoRoute = false, fingerprint = 'auto', extraHeaders = null, requestPassthrough = null, privacyConfig = null }) {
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
  listRoutes(options = null) {
    const base = `SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.enabled AS upstream_enabled FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id`;
    if (!options) return db.prepare(`${base} ORDER BY r.public_model, r.created_at, r.id`).all().map(safeRoute);
    const pattern = `%${options.query.replace(/[!%_]/g, '!$&')}%`;
    const where = options.query ? " WHERE r.public_model LIKE ? ESCAPE '!' OR u.name LIKE ? ESCAPE '!' OR r.upstream_model LIKE ? ESCAPE '!'" : '';
    const args = options.query ? [pattern, pattern, pattern] : [];
    const total = db.prepare(`SELECT COUNT(*) AS total FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id${where}`).get(...args).total;
    const rows = db.prepare(`${base}${where} ORDER BY r.public_model, r.created_at, r.id LIMIT ? OFFSET ?`).all(...args, options.pageSize, (options.page - 1) * options.pageSize);
    return { data: rows.map(safeRoute), total, page: options.page, page_size: options.pageSize };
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
  importModels(upstreamId, modelIds, { weight = 1, prefix = '' } = {}) {
    const insert = db.prepare(`INSERT INTO model_routes(id, public_model, upstream_id, upstream_model, weight, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(public_model, upstream_id, upstream_model) DO NOTHING`);
    const models = [];
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const modelId of modelIds) {
        const alias = prefix + modelId;
        if (insert.run(randomUUID(), alias, upstreamId, modelId, weight, now, now).changes) models.push(alias);
      }
      db.exec('COMMIT');
      return { created: models.length, skipped: modelIds.length - models.length, models };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  },
  hasUpstreamModelRoute(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE upstream_model=? LIMIT 1').get(modelId));
  },
  replaceDiscoveredModels(upstreamId, models) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM discovered_models WHERE upstream_id=?').run(upstreamId);
      const insert = db.prepare('INSERT OR REPLACE INTO discovered_models(upstream_id, model_id, display_name, created_at, discovered_at, effort_metadata) VALUES (?, ?, ?, ?, ?, ?)');
      for (const model of models) insert.run(upstreamId, model.id, model.display_name ?? null, model.created_at ?? null, now, model.efforts ? JSON.stringify(model.efforts) : null);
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
  listDiscoveredModels(upstreamId = null) {
    return db.prepare(`SELECT d.upstream_id, d.model_id, d.display_name, d.created_at, d.discovered_at, u.name AS upstream_name, u.protocol AS protocol,
      EXISTS(SELECT 1 FROM model_routes r WHERE r.upstream_id=d.upstream_id AND r.upstream_model=d.model_id) AS routed
      FROM discovered_models d JOIN upstreams u ON u.id=d.upstream_id
      ${upstreamId === null ? '' : 'WHERE d.upstream_id=?'}
      ORDER BY d.upstream_id, d.model_id`).all(...(upstreamId === null ? [] : [upstreamId]));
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
  publicModelRoutes(modelId = null) {
    // Start from enabled routes, not discovery: unpublished IDs must stay internal.
    return db.prepare(`SELECT r.public_model AS id, d.effort_metadata
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      LEFT JOIN discovered_models d ON d.upstream_id=r.upstream_id AND d.model_id=r.upstream_model
      WHERE r.enabled=1 AND u.enabled=1 ${modelId === null ? '' : 'AND r.public_model=?'}`)
      .all(...(modelId === null ? [] : [modelId]));
  },
  hasPublicModel(modelId) {
    return Boolean(db.prepare(`SELECT 1 FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 LIMIT 1`).get(modelId));
  },
  isDiscoveredAnywhere(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM discovered_models WHERE model_id=? LIMIT 1').get(modelId));
  },
  createApiKey({ id, prefix, name, secretHash, secretEnc = null }) {
    db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, 1, ?)`).run(id, prefix, name, secretHash, secretEnc, Date.now());
    return this.listApiKeys().find((row) => row.prefix === prefix);
  },
  createApiKeys(items) {
    const insert = db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, 1, ?)`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const item of items) insert.run(item.id, item.prefix, item.name, item.secretHash, item.secretEnc, now);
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
  listApiKeys(options = null) {
    const base = 'SELECT id, prefix, name, secret_enc, enabled, created_at, last_used_at FROM api_keys WHERE enabled=1';
    const decorate = (rows) => rows.map((row) => ({ id: row.id, prefix: row.prefix, name: row.name, has_secret: Boolean(row.secret_enc), allowed_models: null, enabled: true, created_at: row.created_at, last_used_at: row.last_used_at }));
    if (!options) return decorate(db.prepare(`${base} ORDER BY created_at DESC, id`).all());
    const pattern = `%${options.query.replace(/[!%_]/g, '!$&')}%`;
    const where = options.query ? " AND (name LIKE ? ESCAPE '!' OR prefix LIKE ? ESCAPE '!')" : '';
    const args = options.query ? [pattern, pattern] : [];
    const total = db.prepare(`SELECT COUNT(*) AS total FROM api_keys WHERE enabled=1${where}`).get(...args).total;
    const rows = db.prepare(`${base}${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`).all(...args, options.pageSize, (options.page - 1) * options.pageSize);
    return { data: decorate(rows), total, page: options.page, page_size: options.pageSize };
  },
  saveApiKeySecret(id, secretHash, secretEnc) {
    return db.prepare('UPDATE api_keys SET secret_hash=?, secret_enc=? WHERE id=? AND enabled=1 AND secret_enc IS NULL').run(secretHash, secretEnc, id).changes > 0;
  },
  deleteApiKey(id) {
    return db.prepare('DELETE FROM api_keys WHERE id=?').run(id).changes > 0;
  },
  deleteApiKeys(ids) {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return db.prepare(`DELETE FROM api_keys WHERE id IN (${placeholders})`).run(...ids).changes;
  },
  touchApiKey(id) {
    // Buffered: one UPDATE per key per flush window instead of one write per request.
    pendingTouches.set(id, Date.now());
    scheduleFlush();
  },
  recordRequest({ requestId, keyPrefix, publicModel, upstreamId, upstreamName, status, durationMs, firstOutputMs,
    inputTokens, outputTokens, firstByteMs, clientIp, protocol, upstreamProtocol, streaming, requestBytes, responseBytes, errorCode }) {
    if (typeof requestId !== 'string') return;
    const text = value => typeof value === 'string' ? value : null;
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    pendingLogs.push([requestId, text(keyPrefix), text(publicModel), text(upstreamName), count(status) ?? 0,
      count(durationMs) ?? 0, count(firstOutputMs), count(inputTokens) ?? 0, count(outputTokens) ?? 0, Date.now(),
      count(firstByteMs), text(clientIp), text(protocol), text(upstreamProtocol), typeof streaming === 'boolean' ? Number(streaming) : null,
      count(requestBytes), count(responseBytes), text(errorCode), text(upstreamId)]);
    scheduleFlush();
  },
  flushPending() { flushPending(); },
  cleanupExpiredRequestLogs(batchSize = 1000, now = Date.now()) {
    if (REQUEST_LOG_RETENTION_DAYS === 0) return 0;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10000) throw new RangeError('batchSize must be 1–10000');
    const cutoff = now - REQUEST_LOG_RETENTION_DAYS * 86400000;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare(`DELETE FROM request_logs WHERE id IN (
        SELECT id FROM request_logs WHERE created_at < ? ORDER BY created_at LIMIT ?
      )`).run(cutoff, batchSize);
      db.exec('COMMIT');
      if (result.changes) logSnapshot = null;
      return result.changes;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  },
  listRequests({ page = 1, pageSize = 20, query = '', status = '', protocol = '' } = {}) {
    flushPending();
    const search = String(query ?? '').trim().slice(0, 160);
    const filters = [], args = [];
    if (search && requestLogFtsAvailable && [...search].length >= 3) {
      filters.push('id IN (SELECT rowid FROM request_logs_fts WHERE request_logs_fts MATCH ?)');
      args.push(`"${search.replaceAll('"', '""')}"`);
    } else if (search) {
      filters.push(`(${searchable.map(name => `instr(lower(${name}), lower(?)) > 0`).join(' OR ')})`);
      args.push(...searchable.map(() => search));
    }
    if (status === 'success') filters.push('status < 400');
    if (status === 'error') filters.push('status >= 400');
    if (status === '4xx') filters.push('status BETWEEN 400 AND 499');
    if (status === '5xx') filters.push('status BETWEEN 500 AND 599');
    if (protocol) { filters.push('protocol = ?'); args.push(protocol); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS total FROM request_logs ${where}`).get(...args).total;
    const data = db.prepare(`SELECT ${logFields} FROM request_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...args, pageSize, (page - 1) * pageSize).map(logResult);
    return { data, total, page, page_size: pageSize };
  },
  getCounts() {
    return db.prepare(`SELECT
      (SELECT COUNT(*) FROM upstreams) AS upstreams_total,
      (SELECT COUNT(*) FROM upstreams WHERE enabled=1) AS upstreams_enabled,
      (SELECT COUNT(DISTINCT public_model) FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) AS models_total,
      (SELECT COUNT(*) FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) AS routes_enabled,
      (SELECT COUNT(*) FROM api_keys WHERE enabled=1) AS keys_enabled`).get();
  },
  getOverview({ includeRecent = true } = {}) {
    flushPending();
    const now = Date.now();
    const counts = this.getCounts();
    const aggregates = logAggregates(now);
    const statusCounts = new Map();
    const providers = new Map();
    const models = new Map();
    const hours = new Map();
    let requests24h = 0; let inputTokens24h = 0; let outputTokens24h = 0; let durationTotal = 0;
    for (const row of aggregates) {
      const requests = Number(row.requests);
      const inputTokens = Number(row.input_tokens ?? 0);
      const outputTokens = Number(row.output_tokens ?? 0);
      requests24h += requests; inputTokens24h += inputTokens; outputTokens24h += outputTokens;
      durationTotal += Number(row.duration_total ?? 0);
      statusCounts.set(row.category, (statusCounts.get(row.category) ?? 0) + requests);
      const providerName = row.upstream_name ?? '未路由';
      const provider = providers.get(providerName) ?? { name: providerName, requests: 0, input_tokens: 0, output_tokens: 0 };
      provider.requests += requests; provider.input_tokens += inputTokens; provider.output_tokens += outputTokens;
      providers.set(providerName, provider);
      const modelName = row.public_model ?? '未知模型';
      const model = models.get(modelName) ?? { name: modelName, requests: 0, input_tokens: 0, output_tokens: 0 };
      model.requests += requests; model.input_tokens += inputTokens; model.output_tokens += outputTokens;
      models.set(modelName, model);
      const hour = hours.get(row.hour) ?? { hour: row.hour, requests: 0, errors: 0 };
      hour.requests += requests;
      if (row.category !== 'success') hour.errors += requests;
      hours.set(row.hour, hour);
    }
    const byStatus = [...statusCounts].filter(([, requests]) => requests > 0).map(([category, requests]) => ({ category, requests }));
    const byProvider = [...providers.values()].filter(row => row.requests > 0).sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)).slice(0, 8);
    const byModel = [...models.values()].filter(row => row.requests > 0).sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)).slice(0, 8);
    const firstHour = Math.floor(now / 3600000) * 3600000 - 23 * 3600000;
    const hourly = Array.from({ length: 24 }, (_, index) => hours.get(firstHour + index * 3600000) ?? { hour: firstHour + index * 3600000, requests: 0, errors: 0 });
    const recent = includeRecent ? db.prepare(`SELECT ${logFields} FROM request_logs ORDER BY id DESC LIMIT 200`).all().map(logResult) : undefined;
    const upstreamsPreview = db.prepare(`SELECT u.id, u.name, u.base_url, u.enabled,
      COUNT(CASE WHEN r.enabled=1 AND u.enabled=1 THEN 1 END) AS effective_routes
      FROM upstreams u LEFT JOIN model_routes r ON r.upstream_id=u.id
      GROUP BY u.id ORDER BY u.created_at DESC, u.id LIMIT 5`).all().map((row) => ({ ...row, enabled: Boolean(row.enabled), effective_routes: Number(row.effective_routes) }));
    return { ...counts, upstreams_preview: upstreamsPreview, requests_24h: requests24h, input_tokens_24h: inputTokens24h, output_tokens_24h: outputTokens24h,
      average_ms: requests24h ? Math.round(durationTotal / requests24h) : 0, hourly, by_status: byStatus, by_provider: byProvider, by_model: byModel, ...(includeRecent ? { recent } : {}) };
  }
};

function scheduleRequestLogCleanup(delay = 10_000) {
  if (REQUEST_LOG_RETENTION_DAYS === 0) return;
  const timer = setTimeout(() => {
    let deleted = 0;
    try { deleted = store.cleanupExpiredRequestLogs(1000); }
    catch (error) { console.error(`request log retention cleanup failed: ${error.message}`); }
    scheduleRequestLogCleanup(deleted === 1000 ? 60_000 : 6 * 60 * 60_000);
  }, delay);
  timer.unref?.();
}
scheduleRequestLogCleanup();

export function closeStore() { db.close(); }

import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const filename = resolve(process.env.DATABASE_PATH || 'data/gateway.db');
const REQUEST_LOG_RETENTION_DAYS = Number(process.env.REQUEST_LOG_RETENTION_DAYS ?? 30);
if (!Number.isInteger(REQUEST_LOG_RETENTION_DAYS) || REQUEST_LOG_RETENTION_DAYS < 0 || REQUEST_LOG_RETENTION_DAYS > 3650) throw new Error('REQUEST_LOG_RETENTION_DAYS must be 0–3650');
process.umask(0o077);
mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
let pendingLogs = [];
const pendingTouches = new Map();
const pendingSpeedLatency = new Map();
let flushTimer = null;
const FLUSH_INTERVAL_MS = 250;
function flushPending() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (pendingLogs.length) {
    const rows = pendingLogs; pendingLogs = [];
    try {
      db.exec('BEGIN');
      const routeLatency = db.prepare(`INSERT INTO route_latency(route_id, sample_count, ewma_ms, updated_at)
        SELECT ?, 1, ?, ? WHERE ? = 1 AND EXISTS(SELECT 1 FROM model_routes WHERE id=?)
        ON CONFLICT(route_id) DO UPDATE SET
          sample_count=route_latency.sample_count+1,
          ewma_ms=route_latency.ewma_ms*0.8+excluded.ewma_ms*0.2,
          updated_at=excluded.updated_at`);
      const speedLatency = db.prepare(`INSERT INTO speed_latency(route_id, sample_count, ewma_ms, updated_at)
        SELECT ?, 1, ?, ? WHERE ? = 1 AND EXISTS(SELECT 1 FROM speed_routes WHERE id=?)
        ON CONFLICT(route_id) DO UPDATE SET sample_count=speed_latency.sample_count+1,
          ewma_ms=speed_latency.ewma_ms*0.8+excluded.ewma_ms*0.2, updated_at=excluded.updated_at`);
      const insert = db.prepare(`INSERT INTO request_logs(request_id, key_prefix, public_model, upstream_id, upstream_name, status, duration_ms, input_tokens, output_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of rows) {
        insert.run(...row.slice(0, 10));
        const latency = row[10];
        if (latency?.routeId) {
          const statement = latency.routeKind === 'speed' ? speedLatency : routeLatency;
          statement.run(latency.routeId, latency.durationMs, latency.createdAt, Number(latency.status >= 200 && latency.status < 300), latency.routeId);
        }
      }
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
  CREATE TABLE IF NOT EXISTS speed_routes (
    id TEXT PRIMARY KEY,
    public_model TEXT NOT NULL,
    upstream_id TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    upstream_model TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(public_model, upstream_id, upstream_model)
  );
  CREATE INDEX IF NOT EXISTS idx_speed_routes_lookup ON speed_routes(public_model, enabled);
  CREATE TABLE IF NOT EXISTS speed_latency (
    route_id TEXT PRIMARY KEY REFERENCES speed_routes(id) ON DELETE CASCADE,
    sample_count INTEGER NOT NULL DEFAULT 0,
    ewma_ms REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS route_latency (
    route_id TEXT PRIMARY KEY REFERENCES model_routes(id) ON DELETE CASCADE,
    sample_count INTEGER NOT NULL DEFAULT 0,
    ewma_ms REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    prefix TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    secret_enc TEXT,
    allowed_models TEXT,
    routing_mode TEXT NOT NULL DEFAULT 'weighted' CHECK(routing_mode IN ('weighted', 'fastest')),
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
let requestLogFtsAvailable = false;
try {
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS request_logs_fts USING fts5(public_model, upstream_name, request_id, status, content='request_logs', content_rowid='id', tokenize='trigram')");
  db.exec('CREATE TABLE IF NOT EXISTS request_logs_fts_state (id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL)');
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_ai AFTER INSERT ON request_logs BEGIN
      INSERT INTO request_logs_fts(rowid, public_model, upstream_name, request_id, status) VALUES (new.id, new.public_model, new.upstream_name, new.request_id, CAST(new.status AS TEXT));
    END;
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_ad AFTER DELETE ON request_logs BEGIN
      INSERT INTO request_logs_fts(request_logs_fts, rowid, public_model, upstream_name, request_id, status) VALUES ('delete', old.id, old.public_model, old.upstream_name, old.request_id, CAST(old.status AS TEXT));
    END;
    CREATE TRIGGER IF NOT EXISTS request_logs_fts_au AFTER UPDATE OF public_model, upstream_name, request_id, status ON request_logs BEGIN
      INSERT INTO request_logs_fts(request_logs_fts, rowid, public_model, upstream_name, request_id, status) VALUES ('delete', old.id, old.public_model, old.upstream_name, old.request_id, CAST(old.status AS TEXT));
      INSERT INTO request_logs_fts(rowid, public_model, upstream_name, request_id, status) VALUES (new.id, new.public_model, new.upstream_name, new.request_id, CAST(new.status AS TEXT));
    END;
  `);
  const ready = db.prepare('SELECT ready FROM request_logs_fts_state WHERE id=1').get()?.ready === 1;
  if (!ready) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec("INSERT INTO request_logs_fts(request_logs_fts) VALUES ('rebuild')");
      db.prepare('INSERT INTO request_logs_fts_state(id, ready) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET ready=1').run();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  }
  requestLogFtsAvailable = true;
} catch (error) {
  console.warn(`request log FTS unavailable; using bounded-retention scan: ${error.message}`);
}

const upstreamColumns = db.prepare('PRAGMA table_info(upstreams)').all().map((column) => column.name);
if (!upstreamColumns.includes('protocol')) db.exec("ALTER TABLE upstreams ADD COLUMN protocol TEXT NOT NULL DEFAULT 'responses'");
if (!upstreamColumns.includes('auto_route')) db.exec('ALTER TABLE upstreams ADD COLUMN auto_route INTEGER NOT NULL DEFAULT 1');
if (!upstreamColumns.includes('fingerprint')) db.exec("ALTER TABLE upstreams ADD COLUMN fingerprint TEXT NOT NULL DEFAULT 'auto'");
if (!upstreamColumns.includes('extra_headers')) db.exec('ALTER TABLE upstreams ADD COLUMN extra_headers TEXT');
if (!upstreamColumns.includes('request_passthrough')) db.exec('ALTER TABLE upstreams ADD COLUMN request_passthrough TEXT');
if (!upstreamColumns.includes('privacy_config')) db.exec('ALTER TABLE upstreams ADD COLUMN privacy_config TEXT');
const apiKeyColumns = db.prepare('PRAGMA table_info(api_keys)').all().map((column) => column.name);
if (!apiKeyColumns.includes('secret_enc')) db.exec('ALTER TABLE api_keys ADD COLUMN secret_enc TEXT');
if (!apiKeyColumns.includes('routing_mode')) db.exec("ALTER TABLE api_keys ADD COLUMN routing_mode TEXT NOT NULL DEFAULT 'weighted' CHECK(routing_mode IN ('weighted', 'fastest'))");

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
  latency_ms: row.latency_ms === null || row.latency_ms === undefined ? null : Math.round(row.latency_ms), latency_samples: row.latency_samples ?? 0,
  upstream_enabled: Boolean(row.upstream_enabled),
  effective_enabled: Boolean(row.enabled && row.upstream_enabled),
  created_at: row.created_at, updated_at: row.updated_at
}) : null;

export const store = {
  listUpstreams(options = null) {
    const base = `SELECT u.*, (SELECT COUNT(*) FROM discovered_models d WHERE d.upstream_id=u.id) AS model_count FROM upstreams u`;
    if (!options) return db.prepare(`${base} ORDER BY u.created_at DESC, u.id`).all().map((row) => ({ ...safeUpstream(row), model_count: row.model_count ?? 0 }));
    const pattern = `%${options.query.replace(/[!%_]/g, '!$&')}%`;
    const where = options.query ? " WHERE u.name LIKE ? ESCAPE '!' OR u.base_url LIKE ? ESCAPE '!'" : '';
    const args = options.query ? [pattern, pattern] : [];
    const total = db.prepare(`SELECT COUNT(*) AS total FROM upstreams u${where}`).get(...args).total;
    const rows = db.prepare(`${base}${where} ORDER BY u.created_at DESC, u.id LIMIT ? OFFSET ?`).all(...args, options.pageSize, (options.page - 1) * options.pageSize);
    return { data: rows.map((row) => ({ ...safeUpstream(row), model_count: row.model_count ?? 0 })), total, page: options.page, page_size: options.pageSize };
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
    const speed_routes = db.prepare(`SELECT id, public_model, upstream_id, upstream_model, enabled
      FROM speed_routes ORDER BY public_model, upstream_id, upstream_model`).all().map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
    return { format: 'relay-gateway-config', version: 1, exported_at: new Date().toISOString(), upstreams, routes, speed_routes };
  },
  importConfiguration({ upstreams, routes, speedRoutes = [] }) {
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
      const findSpeedRoute = db.prepare('SELECT id FROM speed_routes WHERE public_model=? AND upstream_id=? AND upstream_model=?');
      const insertSpeedRoute = db.prepare(`INSERT INTO speed_routes(id, public_model, upstream_id, upstream_model, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const rememberImportedModel = db.prepare(`INSERT INTO discovered_models(upstream_id, model_id, display_name, created_at, discovered_at)
        VALUES (?, ?, NULL, NULL, ?) ON CONFLICT(upstream_id, model_id) DO UPDATE SET discovered_at=excluded.discovered_at`);
      for (const route of speedRoutes) {
        const existing = findSpeedRoute.get(route.publicModel, route.upstreamId, route.upstreamModel);
        if (existing) db.prepare('UPDATE speed_routes SET enabled=?, updated_at=? WHERE id=?').run(Number(route.enabled), Date.now(), existing.id);
        else { const now = Date.now(); insertSpeedRoute.run(route.id, route.publicModel, route.upstreamId, route.upstreamModel, Number(route.enabled), now, now); }
        rememberImportedModel.run(route.upstreamId, route.upstreamModel, Date.now());
      }
      db.exec('COMMIT');
      return { upstreams: upstreams.length, routes: routes.length, speed_routes: speedRoutes.length };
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
    db.prepare('DELETE FROM route_latency WHERE route_id IN (SELECT id FROM model_routes WHERE upstream_id=?)').run(id);
    for (const route of db.prepare('SELECT id FROM speed_routes WHERE upstream_id=?').all(id)) pendingSpeedLatency.delete(route.id);
    db.prepare('DELETE FROM speed_latency WHERE route_id IN (SELECT id FROM speed_routes WHERE upstream_id=?)').run(id);
    return safeUpstream(this.getUpstream(id));
  },
  setUpstreamEnabled(id, enabled) {
    return db.prepare('UPDATE upstreams SET enabled=?, updated_at=? WHERE id=?').run(Number(enabled), Date.now(), id).changes > 0;
  },
  deleteUpstream(id) {
    for (const route of db.prepare('SELECT id FROM speed_routes WHERE upstream_id=?').all(id)) pendingSpeedLatency.delete(route.id);
    return db.prepare('DELETE FROM upstreams WHERE id = ?').run(id).changes > 0;
  },
  listRoutes(options = null) {
    const base = `SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.enabled AS upstream_enabled, l.ewma_ms AS latency_ms, COALESCE(l.sample_count, 0) AS latency_samples FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id LEFT JOIN route_latency l ON l.route_id=r.id`;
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
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id LEFT JOIN route_latency l ON l.route_id=r.id WHERE r.id=?`).get(id);
    return safeRoute(row);
  },
  getRoutesForModel(publicModel) {
    return db.prepare(`SELECT r.*, u.name AS upstream_name, u.protocol AS protocol, u.fingerprint AS fingerprint, u.extra_headers AS extra_headers, u.request_passthrough AS request_passthrough,
      u.base_url AS upstream_base_url, u.api_key_enc AS upstream_api_key_enc, u.enabled AS upstream_enabled, u.privacy_config AS privacy_config,
      l.sample_count AS latency_samples, l.ewma_ms AS latency_ms
      FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id LEFT JOIN route_latency l ON l.route_id=r.id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 ORDER BY r.id`).all(publicModel);
  },
  hasModelRoutes(publicModel) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE public_model=? LIMIT 1').get(publicModel));
  },
  hasRouteTriple(publicModel, upstreamId, upstreamModel) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE public_model=? AND upstream_id=? AND upstream_model=?').get(publicModel, upstreamId, upstreamModel));
  },
  hasUpstreamModelRoute(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM model_routes WHERE upstream_model=? LIMIT 1').get(modelId));
  },
  addDiscoveredModels(upstreamId, models) {
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO discovered_models(upstream_id, model_id, display_name, created_at, discovered_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(upstream_id, model_id) DO UPDATE SET
        display_name=COALESCE(excluded.display_name, discovered_models.display_name),
        created_at=COALESCE(excluded.created_at, discovered_models.created_at), discovered_at=excluded.discovered_at`);
    for (const model of models) insert.run(upstreamId, model.id, model.display_name ?? null, model.created_at ?? null, now);
    return models.length;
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
  hasDiscoveredModel(upstreamId, modelId) {
    return Boolean(db.prepare('SELECT 1 FROM discovered_models WHERE upstream_id=? AND model_id=? LIMIT 1').get(upstreamId, modelId));
  },
  listSpeedRoutes(options = null) {
    const base = `SELECT r.*, u.name AS upstream_name, u.protocol, u.enabled AS upstream_enabled,
      l.ewma_ms AS latency_ms, COALESCE(l.sample_count, 0) AS latency_samples
      FROM speed_routes r JOIN upstreams u ON u.id=r.upstream_id LEFT JOIN speed_latency l ON l.route_id=r.id`;
    const decorate = (rows) => rows.map((row) => {
      const current = pendingSpeedLatency.get(row.id);
      const samples = current?.sampleCount ?? row.latency_samples;
      const latency = current?.ewmaMs ?? row.latency_ms;
      return { ...row, latency_samples: samples, enabled: Boolean(row.enabled), upstream_enabled: Boolean(row.upstream_enabled), effective_enabled: Boolean(row.enabled && row.upstream_enabled), latency_ms: latency == null ? null : Math.round(latency) };
    });
    if (!options) return decorate(db.prepare(`${base} ORDER BY r.public_model, u.name, r.upstream_model`).all());
    const rows = decorate(db.prepare(`${base} ORDER BY r.public_model, u.name, r.upstream_model`).all());
    const filtered = options.query ? rows.filter((row) => `${row.public_model} ${row.upstream_name} ${row.upstream_model}`.toLowerCase().includes(options.query.toLowerCase())) : rows;
    return { data: filtered.slice((options.page - 1) * options.pageSize, options.page * options.pageSize), total: filtered.length, page: options.page, page_size: options.pageSize };
  },
  listSpeedRouteGroups(options = null) {
    const all = this.listSpeedRoutes();
    const groups = new Map();
    for (const route of all) {
      let group = groups.get(route.public_model);
      if (!group) { group = { public_model: route.public_model, members: [] }; groups.set(route.public_model, group); }
      group.members.push(route);
    }
    let rows = [...groups.values()].map((group) => ({ ...group, total_members: group.members.length, enabled_members: group.members.filter((member) => member.effective_enabled).length }));
    if (options?.query) {
      const query = options.query.toLowerCase();
      rows = rows.filter((group) => group.public_model.toLowerCase().includes(query) || group.members.some((member) => `${member.upstream_name} ${member.upstream_model}`.toLowerCase().includes(query)));
    }
    rows.sort((a, b) => a.public_model.localeCompare(b.public_model));
    if (!options) return rows;
    return { data: rows.slice((options.page - 1) * options.pageSize, options.page * options.pageSize), total: rows.length, page: options.page, page_size: options.pageSize };
  },
  getSpeedRoutesForModel(publicModel) {
    return db.prepare(`SELECT r.*, u.name AS upstream_name, u.protocol, u.fingerprint, u.extra_headers, u.request_passthrough,
      u.base_url AS upstream_base_url, u.api_key_enc AS upstream_api_key_enc, u.enabled AS upstream_enabled, u.privacy_config,
      l.sample_count AS latency_samples, l.ewma_ms AS latency_ms
      FROM speed_routes r JOIN upstreams u ON u.id=r.upstream_id LEFT JOIN speed_latency l ON l.route_id=r.id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 ORDER BY r.id`).all(publicModel).map((row) => {
        const current = pendingSpeedLatency.get(row.id);
        return current ? { ...row, latency_samples: current.sampleCount, latency_ms: current.ewmaMs } : row;
      });
  },
  hasSpeedModel(publicModel) { return Boolean(db.prepare('SELECT 1 FROM speed_routes WHERE public_model=? LIMIT 1').get(publicModel)); },
  listSpeedPublicModels() {
    return db.prepare(`SELECT r.public_model AS id FROM speed_routes r JOIN upstreams u ON u.id=r.upstream_id
      WHERE r.enabled=1 AND u.enabled=1 GROUP BY r.public_model HAVING COUNT(DISTINCT r.upstream_id) >= 2 ORDER BY id`).all().map((row) => row.id);
  },
  hasSpeedRoute(publicModel, upstreamId, upstreamModel) {
    return Boolean(db.prepare('SELECT 1 FROM speed_routes WHERE public_model=? AND upstream_id=? AND upstream_model=? LIMIT 1').get(publicModel, upstreamId, upstreamModel));
  },
  createSpeedRoute({ id, publicModel, upstreamId, upstreamModel, enabled = true }) {
    const now = Date.now();
    db.prepare('INSERT INTO speed_routes(id, public_model, upstream_id, upstream_model, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, publicModel, upstreamId, upstreamModel, Number(enabled), now, now);
    return this.listSpeedRoutes().find((route) => route.id === id);
  },
  deleteSpeedRoute(id) { pendingSpeedLatency.delete(id); return db.prepare('DELETE FROM speed_routes WHERE id=?').run(id).changes > 0; },
  setSpeedRouteEnabled(id, enabled) { return db.prepare('UPDATE speed_routes SET enabled=?, updated_at=? WHERE id=?').run(Number(enabled), Date.now(), id).changes > 0; },
  updateApiKeyRoutingMode(id, routingMode) {
    return db.prepare('UPDATE api_keys SET routing_mode=? WHERE id=? AND enabled=1').run(routingMode, id).changes > 0;
  },
  createRoute({ id, publicModel, upstreamId, upstreamModel, weight, enabled }) {
    const now = Date.now();
    db.prepare(`INSERT INTO model_routes(id, public_model, upstream_id, upstream_model, weight, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, publicModel, upstreamId, upstreamModel, weight, Number(enabled), now, now);
    return this.getRoute(id);
  },
  updateRoute(id, { publicModel, upstreamId, upstreamModel, weight, enabled }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE model_routes SET public_model=?, upstream_id=?, upstream_model=?, weight=?, enabled=?, updated_at=? WHERE id=?`)
        .run(publicModel, upstreamId, upstreamModel, weight, Number(enabled), Date.now(), id);
      db.prepare('DELETE FROM route_latency WHERE route_id=?').run(id);
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ } throw error; }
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
  listPublicModels(routingMode = 'weighted') {
    if (routingMode === 'fastest') return this.listSpeedPublicModels();
    return db.prepare(`SELECT DISTINCT r.public_model AS id FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1 ORDER BY id`).all().map((row) => row.id);
  },
  hasPublicModel(modelId) {
    return Boolean(db.prepare(`SELECT 1 FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id
      WHERE r.public_model=? AND r.enabled=1 AND u.enabled=1 LIMIT 1`).get(modelId));
  },
  isDiscoveredAnywhere(modelId) {
    return Boolean(db.prepare('SELECT 1 FROM discovered_models WHERE model_id=? LIMIT 1').get(modelId));
  },
  createApiKey({ id, prefix, name, secretHash, secretEnc = null, routingMode = 'weighted' }) {
    db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, routing_mode, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, 1, ?)`).run(id, prefix, name, secretHash, secretEnc, routingMode, Date.now());
    return this.listApiKeys().find((row) => row.prefix === prefix);
  },
  createApiKeys(items) {
    const insert = db.prepare(`INSERT INTO api_keys(id, prefix, name, secret_hash, secret_enc, allowed_models, routing_mode, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, 1, ?)`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      for (const item of items) insert.run(item.id, item.prefix, item.name, item.secretHash, item.secretEnc, item.routingMode ?? 'weighted', now);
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
    const base = 'SELECT id, prefix, name, secret_enc, routing_mode, enabled, created_at, last_used_at FROM api_keys WHERE enabled=1';
    const decorate = (rows) => rows.map((row) => ({ id: row.id, prefix: row.prefix, name: row.name, has_secret: Boolean(row.secret_enc), allowed_models: null, routing_mode: row.routing_mode ?? 'weighted', enabled: true, created_at: row.created_at, last_used_at: row.last_used_at }));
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
  recordRequest({ requestId, keyPrefix, publicModel, upstreamId, upstreamName, routeId, routeKind = 'direct', status, durationMs, inputTokens = 0, outputTokens = 0 }) {
    if (typeof requestId !== 'string') return;
    const text = (value) => typeof value === 'string' ? value : null;
    const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const cleanStatus = count(status), cleanDuration = count(durationMs), createdAt = Date.now();
    const latency = { routeId: text(routeId), routeKind: routeKind === 'speed' ? 'speed' : 'direct', status: cleanStatus, durationMs: cleanDuration, createdAt };
    pendingLogs.push([requestId, text(keyPrefix), text(publicModel), text(upstreamId), text(upstreamName), cleanStatus, cleanDuration, count(inputTokens), count(outputTokens), createdAt, latency]);
    if (latency.routeKind === 'speed' && latency.routeId && cleanStatus >= 200 && cleanStatus < 300) {
      const prior = pendingSpeedLatency.get(latency.routeId) ?? db.prepare('SELECT sample_count, ewma_ms FROM speed_latency WHERE route_id=?').get(latency.routeId);
      pendingSpeedLatency.set(latency.routeId, prior
        ? { sampleCount: prior.sampleCount + 1, ewmaMs: prior.ewmaMs * 0.8 + cleanDuration * 0.2 }
        : { sampleCount: 1, ewmaMs: cleanDuration });
    }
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
      return result.changes;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      throw error;
    }
  },
  listRequests({ page = 1, pageSize = 20, query = '' } = {}) {
    flushPending();
    const search = String(query ?? '').trim().slice(0, 160);
    let where = '';
    let args = [];
    if (search && requestLogFtsAvailable && search.length >= 3) {
      where = 'WHERE id IN (SELECT rowid FROM request_logs_fts WHERE request_logs_fts MATCH ?)';
      args = [`"${search.replaceAll('"', '""')}"`];
    } else if (search) {
      where = "WHERE instr(lower(COALESCE(public_model,'') || ' ' || COALESCE(upstream_name,'') || ' ' || request_id || ' ' || status), lower(?)) > 0";
      args = [search];
    }
    const total = db.prepare(`SELECT COUNT(*) AS total FROM request_logs ${where}`).get(...args).total;
    const data = db.prepare(`SELECT request_id, key_prefix, public_model, upstream_name, status, duration_ms, input_tokens, output_tokens, created_at
      FROM request_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, pageSize, (page - 1) * pageSize);
    return { data, total, page, page_size: pageSize };
  },
  getOverview() {
    // Read request logs once for all 24-hour metrics rather than repeating range scans.
    flushPending();
    const now = Date.now();
    const cutoff = now - 86400000;
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM upstreams) AS upstreams_total,
      (SELECT COUNT(*) FROM upstreams WHERE enabled=1) AS upstreams_enabled,
      (SELECT COUNT(DISTINCT public_model) FROM (
        SELECT r.public_model FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1
        UNION SELECT r.public_model FROM speed_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1
      )) AS models_total,
      (SELECT COUNT(*) FROM model_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) +
      (SELECT COUNT(*) FROM speed_routes r JOIN upstreams u ON u.id=r.upstream_id WHERE r.enabled=1 AND u.enabled=1) AS routes_enabled,
      (SELECT COUNT(*) FROM api_keys WHERE enabled=1) AS keys_enabled`).get();
    const aggregates = db.prepare(`SELECT CAST(created_at / 3600000 AS INTEGER) * 3600000 AS hour,
      upstream_name, public_model,
      CASE WHEN status < 400 THEN 'success' WHEN status < 500 THEN 'client_error' ELSE 'upstream_error' END AS category,
      COUNT(*) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(duration_ms) AS duration_total
      FROM request_logs WHERE created_at >= ?
      GROUP BY hour, upstream_name, public_model, category`).all(cutoff);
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
    const byStatus = [...statusCounts].map(([category, requests]) => ({ category, requests }));
    const byProvider = [...providers.values()].sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)).slice(0, 8);
    const byModel = [...models.values()].sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name)).slice(0, 8);
    const firstHour = Math.floor(now / 3600000) * 3600000 - 23 * 3600000;
    const hourly = Array.from({ length: 24 }, (_, index) => hours.get(firstHour + index * 3600000) ?? { hour: firstHour + index * 3600000, requests: 0, errors: 0 });
    const recent = db.prepare(`SELECT request_id, key_prefix, public_model, upstream_name, status, duration_ms,
      input_tokens, output_tokens, created_at FROM request_logs ORDER BY id DESC LIMIT 200`).all();
    const upstreamsPreview = db.prepare(`SELECT u.id, u.name, u.base_url, u.enabled,
      (SELECT COUNT(*) FROM model_routes r WHERE r.upstream_id=u.id AND r.enabled=1) +
      (SELECT COUNT(*) FROM speed_routes s WHERE s.upstream_id=u.id AND s.enabled=1) AS effective_routes
      FROM upstreams u GROUP BY u.id ORDER BY u.created_at DESC, u.id LIMIT 5`).all().map((row) => ({ ...row, enabled: Boolean(row.enabled), effective_routes: Number(row.effective_routes) }));
    return { ...counts, upstreams_preview: upstreamsPreview, requests_24h: requests24h, input_tokens_24h: inputTokens24h, output_tokens_24h: outputTokens24h,
      average_ms: requests24h ? Math.round(durationTotal / requests24h) : 0, hourly, by_status: byStatus, by_provider: byProvider, by_model: byModel, recent };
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

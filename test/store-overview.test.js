import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('catalog import, incremental overview and migration preserve data', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-stats-'));
  process.env.DATABASE_PATH = join(dir, 'gateway.db');
  process.env.REQUEST_LOG_RETENTION_DAYS = '1';
  const db = new DatabaseSync(process.env.DATABASE_PATH);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  db.exec(`CREATE TABLE request_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, key_prefix TEXT,
    public_model TEXT, upstream_id TEXT, upstream_name TEXT, status INTEGER, duration_ms INTEGER,
    input_tokens INTEGER, output_tokens INTEGER, created_at INTEGER)`);
  db.prepare(`INSERT INTO request_logs(request_id,status,duration_ms,input_tokens,output_tokens,created_at) VALUES('old',502,20,5,6,?)`).run(now - 86400000);
  db.exec(`CREATE VIRTUAL TABLE request_logs_fts USING fts5(public_model, upstream_name, request_id, status, content='request_logs', content_rowid='id', tokenize='trigram');
    CREATE TABLE request_logs_fts_state(id INTEGER PRIMARY KEY, ready INTEGER);
    INSERT INTO request_logs_fts_state VALUES(1,1);
    INSERT INTO request_logs_fts(request_logs_fts) VALUES('rebuild');`);
  db.exec(`CREATE TABLE discovered_models(upstream_id TEXT, model_id TEXT, display_name TEXT, created_at INTEGER, discovered_at INTEGER,
    PRIMARY KEY(upstream_id, model_id));
    INSERT INTO discovered_models(upstream_id, model_id, discovered_at) VALUES('legacy', 'existing', 1)`);
  const { store, closeStore } = await import('../src/store.js');
  t.after(() => { db.close(); closeStore(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const legacy = store.listRequests({ query: 'old' }).data[0];
  for (const key of ['first_output_ms', 'first_byte_ms', 'client_ip', 'protocol', 'streaming', 'request_bytes', 'response_bytes', 'error_code']) {
    assert.equal(legacy[key], null, key);
  }
  assert.equal(legacy.output_tokens_per_second, null);
  assert.ok(db.prepare('PRAGMA table_info(request_logs_fts)').all().some(col => col.name === 'client_ip'));
  assert.equal(db.prepare("SELECT effort_metadata FROM discovered_models WHERE model_id='existing'").get().effort_metadata, null);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_model_routes_upstream_model'").get());
  for (const id of ['a', 'b']) {
    store.createUpstream({ id, name: id, baseUrl: 'http://127.0.0.1', protocol: 'openai', enabled: true, encryptedKey: 'fixture' });
    store.replaceDiscoveredModels(id, [{ id: 'model-a' }, { id: 'model-b' }]);
  }
  const models = ['model-a', 'model-a', 'model-b'];
  assert.deepEqual(store.importModels('a', models, { prefix: 'p-', weight: 3 }), { created: 2, skipped: 1, models: ['p-model-a', 'p-model-b'] });
  assert.equal(store.importModels('a', models, { prefix: 'p-' }).skipped, 3);
  assert.equal(store.getRoutesForModel('p-model-a')[0].weight, 3);
  assert.equal(store.listUpstreams().find(row => row.id === 'a').route_count, 2);
  for (const id of ['a', 'b']) {
    const rows = store.listDiscoveredModels(id);
    assert.deepEqual(rows, store.listDiscoveredModels().filter(row => row.upstream_id === id));
    assert.ok(rows.every(row => row.routed === Number(id === 'a')));
  }
  assert.throws(() => store.importModels('a', ['new', null]), /NOT NULL/);
  assert.equal(store.hasModelRoutes('new'), false);
  store.replaceDiscoveredModels('a', [{ id: 'model-a', efforts: { levels: ['high', 'xhigh', 'max'], preferred: 'high' } }]);
  const metadata = () => store.publicModelRoutes('p-model-a')[0].effort_metadata;
  assert.deepEqual(JSON.parse(metadata()).levels, ['high', 'xhigh', 'max']);
  store.setUpstreamEnabled('a', false);
  assert.deepEqual(store.publicModelRoutes('p-model-a'), []);
  store.setUpstreamEnabled('a', true);
  assert.ok(metadata());
  store.updateUpstream('a', { name: 'a', baseUrl: 'http://127.0.0.1/v1', protocol: 'openai', enabled: true });
  assert.equal(metadata(), null);
  const summary = () => store.getOverview({ includeRecent: false });
  assert.equal(summary().requests_24h, 1);
  store.recordRequest({ requestId: 'ok', publicModel: 'p-model-a', status: 200, durationMs: 8, inputTokens: 7, firstOutputMs: 0 });
  assert.equal(summary().average_ms, 14);
  assert.equal(store.getOverview().recent[0].first_output_ms, 0);
  Date.now.mock.mockImplementation(() => now + 1);
  const current = summary();
  assert.equal(current.requests_24h, 1);
  assert.deepEqual(current.by_status, [{ category: 'success', requests: 1 }]);
  assert.equal(current.by_model.length, 1);
  assert.equal(current.average_ms, 8);
  assert.equal(current.input_tokens_24h, 7);
  assert.equal(current.output_tokens_24h, 0);
  assert.deepEqual(summary(), current);
  assert.equal(store.cleanupExpiredRequestLogs(), 1);
  assert.deepEqual(summary(), current);
  db.exec('UPDATE request_logs SET duration_ms=98');
  assert.equal(summary().average_ms, 98);
});

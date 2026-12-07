import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const directory = mkdtempSync(join(tmpdir(), 'relay-log-retention-'));
const filename = join(directory, 'gateway.db');
process.env.DATABASE_PATH = filename;
process.env.REQUEST_LOG_RETENTION_DAYS = '30';
const { store, closeStore } = await import('../src/store.js');

test('one invalid model value cannot roll back neighboring request logs', () => {
  store.recordRequest({ requestId: 'req_valid_before', keyPrefix: 'key', publicModel: 'model-ok', upstreamId: null, upstreamName: 'Provider', status: 200, durationMs: 8 });
  store.recordRequest({ requestId: 'req_invalid_model', keyPrefix: 'key', publicModel: { unexpected: true }, upstreamId: null, upstreamName: 'Provider', status: 400, durationMs: 1 });
  store.recordRequest({ requestId: 'req_valid_after', keyPrefix: 'key', publicModel: 'model-ok', upstreamId: null, upstreamName: 'Provider', status: 200, durationMs: 9 });
  store.flushPending();
  const db = new DatabaseSync(filename);
  const rows = db.prepare("SELECT request_id, public_model FROM request_logs WHERE request_id LIKE 'req_valid_%' OR request_id='req_invalid_model' ORDER BY request_id").all();
  db.close();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { request_id: 'req_invalid_model', public_model: null },
    { request_id: 'req_valid_after', public_model: 'model-ok' },
    { request_id: 'req_valid_before', public_model: 'model-ok' }
  ]);
});
test('request logs use substring FTS and expire in bounded indexed batches', (t) => {
  t.after(() => { closeStore(); rmSync(directory, { recursive: true, force: true }); });
  const now = Date.now();
  for (let index = 0; index < 3; index += 1) {
    store.recordRequest({ requestId: `req_retention_needle_${index}`, keyPrefix: 'key', publicModel: 'model-needle', upstreamId: null, upstreamName: 'Provider Needle', status: 200, durationMs: 12 });
  }
  store.recordRequest({ requestId: 'req_retention_recent', keyPrefix: 'key', publicModel: 'model-live', upstreamId: null, upstreamName: 'Provider Live', status: 200, durationMs: 8 });
  store.flushPending();

  const db = new DatabaseSync(filename);
  db.prepare("UPDATE request_logs SET created_at=? WHERE request_id LIKE 'req_retention_needle_%'").run(now - 31 * 86400000);
  db.close();

  const found = store.listRequests({ page: 1, pageSize: 10, query: 'needle' });
  assert.equal(found.total, 3);
  assert.ok(found.data.every((row) => row.public_model === 'model-needle'));

  assert.equal(store.cleanupExpiredRequestLogs(2, now), 2);
  assert.equal(store.listRequests({ query: 'needle' }).total, 1);
  assert.equal(store.cleanupExpiredRequestLogs(2, now), 1);
  assert.equal(store.listRequests({ query: 'needle' }).total, 0);
  assert.equal(store.listRequests({ query: 'live' }).total, 1);
});

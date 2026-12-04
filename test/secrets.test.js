import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretBox, SecretBoxError } from '../src/secrets.js';

test('accepts a short passphrase MASTER_KEY and round-trips credentials', () => {
  const box = createSecretBox({ masterKey: '314452' });
  const encrypted = box.encrypt('sk-upstream-secret');
  assert.match(encrypted, /^v2\./);
  assert.equal(encrypted.includes('sk-upstream-secret'), false);
  assert.equal(box.decrypt(encrypted), 'sk-upstream-secret');
  assert.equal(box.source, 'MASTER_KEY (passphrase)');
});

test('accepts a 64-character hex MASTER_KEY as a raw AES-256 key', () => {
  const box = createSecretBox({ masterKey: 'b'.repeat(64) });
  const encrypted = box.encrypt('sk-hex-secret');
  assert.match(encrypted, /^v1\./);
  assert.equal(box.decrypt(encrypted), 'sk-hex-secret');
});

test('trims surrounding whitespace and quotes in MASTER_KEY', () => {
  const box = createSecretBox({ masterKey: '  "my pass phrase"  ' });
  const encrypted = box.encrypt('secret');
  assert.equal(createSecretBox({ masterKey: 'my pass phrase' }).decrypt(encrypted), 'secret');
});

test('generates and reuses a key file when MASTER_KEY is empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-secrets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'gateway.db.master-key');
  const first = createSecretBox({ masterKey: '', masterKeyFile: file });
  const encrypted = first.encrypt('persisted-secret');
  const stored = readFileSync(file, 'utf8').trim();
  assert.match(stored, /^[a-f0-9]{64}$/);
  const second = createSecretBox({ masterKey: '', masterKeyFile: file });
  assert.equal(second.decrypt(encrypted), 'persisted-secret');
  assert.equal(second.source, file);
});

test('reuses a passphrase stored in the key file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-secrets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'master.key');
  writeFileSync(file, 'file-passphrase\n');
  const box = createSecretBox({ masterKey: '', masterKeyFile: file });
  const encrypted = box.encrypt('secret');
  assert.match(encrypted, /^v2\./);
  assert.equal(createSecretBox({ masterKey: '', masterKeyFile: file }).decrypt(encrypted), 'secret');
});

test('reports a clear error when the master key changed', () => {
  const encrypted = createSecretBox({ masterKey: 'old-passphrase' }).encrypt('secret');
  const changed = createSecretBox({ masterKey: 'new-passphrase' });
  assert.throws(() => changed.decrypt(encrypted), (error) => error instanceof SecretBoxError && error.code === 'credential_decrypt_failed');
  const hexChanged = createSecretBox({ masterKey: 'c'.repeat(64) });
  assert.throws(() => hexChanged.decrypt(encrypted), (error) => error instanceof SecretBoxError && error.code === 'master_key_mismatch');
});

test('rejects malformed stored credentials instead of returning garbage', () => {
  const box = createSecretBox({ masterKey: 'pass' });
  assert.throws(() => box.decrypt('not-a-credential'), (error) => error instanceof SecretBoxError && error.code === 'credential_format_invalid');
  assert.throws(() => box.decrypt('v3.a.b.c'), (error) => error instanceof SecretBoxError && error.code === 'credential_format_invalid');
});
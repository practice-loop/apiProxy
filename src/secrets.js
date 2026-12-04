import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';

const SALT = 'relay-master-key-v1';
const HEX_KEY = /^[a-fA-F0-9]{64}$/;

export class SecretBoxError extends Error {
  constructor(message, code = 'secret_box_error') {
    super(message);
    this.name = 'SecretBoxError';
    this.code = code;
  }
}

function deriveFromPassphrase(passphrase) {
  return scryptSync(passphrase, SALT, 32);
}

export function createSecretBox({ masterKey = '', masterKeyFile }) {
  const configured = String(masterKey ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  let cached = null;

  function resolve() {
    if (cached) return cached;
    if (configured) {
      cached = HEX_KEY.test(configured)
        ? { version: 'v1', key: Buffer.from(configured, 'hex'), source: 'MASTER_KEY (hex)' }
        : { version: 'v2', key: deriveFromPassphrase(configured), source: 'MASTER_KEY (passphrase)' };
      return cached;
    }
    if (!masterKeyFile) throw new SecretBoxError('MASTER_KEY is empty and no key file path is configured', 'master_key_missing');
    try {
      const stored = readFileSync(masterKeyFile, 'utf8').trim();
      if (HEX_KEY.test(stored)) {
        cached = { version: 'v1', key: Buffer.from(stored, 'hex'), source: masterKeyFile };
        return cached;
      }
      cached = { version: 'v2', key: deriveFromPassphrase(stored), source: masterKeyFile };
      return cached;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const generated = randomBytes(32).toString('hex');
    try {
      writeFileSync(masterKeyFile, `${generated}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try { chmodSync(masterKeyFile, 0o600); } catch { /* Windows ACLs are managed by the host. */ }
      cached = { version: 'v1', key: Buffer.from(generated, 'hex'), source: masterKeyFile };
      return cached;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const concurrent = readFileSync(masterKeyFile, 'utf8').trim();
      cached = HEX_KEY.test(concurrent)
        ? { version: 'v1', key: Buffer.from(concurrent, 'hex'), source: masterKeyFile }
        : { version: 'v2', key: deriveFromPassphrase(concurrent), source: masterKeyFile };
      return cached;
    }
  }

  function keyFor(version) {
    const current = resolve();
    if (current.version === version) return current.key;
    if (!configured) return current.key;
    if (configured) {
      const candidate = version === 'v1' && HEX_KEY.test(configured)
        ? Buffer.from(configured, 'hex')
        : version === 'v2' && !HEX_KEY.test(configured)
          ? deriveFromPassphrase(configured)
          : null;
      if (candidate) return candidate;
    }
    throw new SecretBoxError('Stored credential was encrypted with a different MASTER_KEY; restore the original key or re-enter the upstream API key', 'master_key_mismatch');
  }

  return {
    get source() { return resolve().source; },
    get isGeneratedFile() { return !configured; },
    encrypt(plaintext) {
      const { version, key } = resolve();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return `${version}.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
    },
    decrypt(encoded) {
      const [version, iv, tag, ciphertext] = String(encoded ?? '').split('.');
      if (!['v1', 'v2'].includes(version) || !iv || !tag || ciphertext === undefined) {
        throw new SecretBoxError('Stored upstream credential has an unsupported format', 'credential_format_invalid');
      }
      const key = keyFor(version);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(tag, 'base64url'));
        return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
      } catch {
        throw new SecretBoxError('Stored credential could not be decrypted with the current MASTER_KEY; restore the original key or re-enter the upstream API key', 'credential_decrypt_failed');
      }
    }
  };
}

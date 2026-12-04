// Detect whether the database directory sits on a mounted volume or on the
// container's own filesystem. Railway, Docker and most PaaS runtimes discard
// the container filesystem on every deploy; only a mount survives.
import { readFileSync } from 'node:fs';

const UNESCAPE = { '040': ' ', '011': '\t', '012': '\n', '134': '\\' };

const normalize = (value) => {
  const text = String(value ?? '').replace(/\/{2,}/g, '/');
  if (text.length <= 1) return text || '/';
  return text.replace(/\/+$/, '') || '/';
};

export function parseMounts(text) {
  if (typeof text !== 'string' || !text) return [];
  const mounts = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const [device, rawPoint, fsType] = fields;
    const mountPoint = rawPoint.replace(/\\(040|011|012|134)/g, (_, code) => UNESCAPE[code]);
    mounts.push({ device, mountPoint, fsType });
  }
  return mounts;
}

export function findMount(mounts, target) {
  const path = normalize(target);
  let best = null;
  for (const mount of mounts) {
    const point = normalize(mount.mountPoint);
    const covers = point === '/' ? path.startsWith('/') : path === point || path.startsWith(`${point}/`);
    if (covers && (!best || point.length > best.mountPoint.length)) best = { ...mount, mountPoint: point };
  }
  return best;
}

export function storageStatus({ databasePath, mountText } = {}) {
  let text = mountText;
  if (text === undefined) {
    try { text = readFileSync('/proc/self/mounts', 'utf8'); } catch { return null; }
  }
  const mount = findMount(parseMounts(text), databasePath);
  if (!mount) return null;
  return { ...mount, persistent: mount.mountPoint !== '/' };
}

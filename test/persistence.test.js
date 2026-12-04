import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMounts, findMount, storageStatus } from '../src/persistence.js';

const railwayMounts = [
  'overlay / overlay rw,relatime,lowerdir=/var/lib/docker/overlay2/l/ABC 0 0',
  'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0',
  '/dev/disk/by-id/scsi-0RailwayVolume-relay-data /app/data ext4 rw,relatime 0 0',
  'tmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0'
].join('\n');

test('detects the Railway volume that covers the database file', () => {
  const status = storageStatus({ databasePath: '/app/data/gateway.db', mountText: railwayMounts });
  assert.equal(status.mountPoint, '/app/data');
  assert.equal(status.fsType, 'ext4');
  assert.equal(status.persistent, true);
});

test('treats the container overlay as non-persistent', () => {
  const status = storageStatus({ databasePath: '/app/data/gateway.db', mountText: 'overlay / overlay rw 0 0' });
  assert.equal(status.mountPoint, '/');
  assert.equal(status.persistent, false);
});

test('picks the longest matching mount point', () => {
  const mounts = parseMounts([
    '/dev/sda1 /app ext4 rw 0 0',
    '/dev/sdb1 /app/data ext4 rw 0 0'
  ].join('\n'));
  assert.equal(findMount(mounts, '/app/data/gateway.db').mountPoint, '/app/data');
  assert.equal(findMount(mounts, '/app/public/index.html').mountPoint, '/app');
});

test('does not match a sibling directory with a shared prefix', () => {
  const mounts = parseMounts('/dev/sdb1 /app/data ext4 rw 0 0');
  assert.equal(findMount(mounts, '/app/database/gateway.db'), null);
});

test('decodes escaped spaces in mount points', () => {
  const mounts = parseMounts('/dev/sdc1 /mnt/my\\040data ext4 rw 0 0');
  assert.equal(findMount(mounts, '/mnt/my data/gateway.db').mountPoint, '/mnt/my data');
});

test('returns null when the mount table is unavailable or has no match', () => {
  assert.equal(storageStatus({ databasePath: '/app/data/gateway.db', mountText: '' }), null);
  assert.equal(findMount([], '/app/data/gateway.db'), null);
  assert.equal(storageStatus({ databasePath: 'C:\\app\\data\\gateway.db', mountText: railwayMounts }), null);
});

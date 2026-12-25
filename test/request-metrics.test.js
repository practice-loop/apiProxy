import test from 'node:test';
import assert from 'node:assert/strict';
import { createIpResolver } from '../src/request-metrics.js';

const peer = (remoteAddress, chain) => ({ socket: { remoteAddress }, headers: { 'x-forwarded-for': chain } });

test('request IP defaults to the socket and normalizes IPv4-mapped IPv6', () => {
  const direct = createIpResolver();
  assert.equal(direct(peer('::ffff:127.0.0.1', '192.0.2.1')), '127.0.0.1');
  assert.equal(direct(peer('2001:db8:0:0:0:0:0:5', '::1')), '2001:db8::5');
  assert.equal(direct(peer(undefined, '192.0.2.1')), null);
});

test('trusted proxy resolution stops at the first untrusted or malformed hop', () => {
  const resolve = createIpResolver('127.0.0.1, 192.0.2.0/24, 2001:db8::/32');
  assert.equal(resolve(peer('203.0.113.12', '198.51.100.8')), '203.0.113.12');
  assert.equal(resolve(peer('::ffff:127.0.0.1', '198.51.100.8, 203.0.113.12, 192.0.2.3')), '203.0.113.12');
  assert.equal(resolve(peer('2001:db8::1', '198.51.100.8, unknown, 192.0.2.9')), '192.0.2.9');
  assert.equal(resolve(peer('127.0.0.1', '198.51.100.8, 2001:db8::3')), '198.51.100.8');
  assert.equal(resolve(peer('127.0.0.1', undefined)), '127.0.0.1');
  for (const invalid of ['192.0.2.1/33', 'localhost', '::/129', '::1/', '127.0.0.1/24/foo']) {
    assert.throws(() => createIpResolver(invalid), /TRUSTED_PROXIES/);
  }
});

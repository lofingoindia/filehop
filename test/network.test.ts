import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickInterface } from '../src/main/network';

test('automatic binding avoids a virtual-only connection, but allows explicit selection', () => {
  const vpn = { name: 'VPN', address: '10.10.10.4', virtual: true };
  const lan = { name: 'Wi-Fi', address: '192.168.0.4', virtual: false };
  assert.equal(pickInterface([], null), null);
  assert.equal(pickInterface([vpn], null), null);
  assert.equal(pickInterface([vpn, lan], null), lan);
  assert.equal(pickInterface([vpn, lan], 'VPN'), vpn);
  assert.equal(pickInterface([vpn, lan], 'Ethernet'), lan);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Devices } from '../src/main/devices';
import { ShareManager } from '../src/main/shares';
import { DesktopPeers, verifyManualPairing } from '../src/main/peers';
import { isLanAddress } from '../src/main/peer-protocol';
import { peerJson } from '../src/main/peer-transport';
import { CompanionServer } from '../src/server/companion';
import { FileHopServer } from '../src/server/server';

const address = Object.values(os.networkInterfaces()).flat().find((iface) => iface && isLanAddress(iface.address))?.address;
const secret = () => randomBytes(32).toString('base64url');

async function machine(t: TestContext, host: string) {
  let value: string | null = null;
  const store = { load: async () => value, save: async (snapshot: string) => { value = snapshot; } };
  const devices = await Devices.open(store);
  const manager = new ShareManager({ sweepMs: 0 });
  const files = new FileHopServer(manager, path.join(__dirname, '../../src/server/mobile'));
  const api = new CompanionServer(devices, manager, files, (err) => assert.fail(String(err)));
  const endpoint = { address: host, port: await api.listen(host, 0, false) };
  const peers = new DesktopPeers(devices, () => endpoint);
  t.after(async () => { await api.stop(); await files.close(); await manager.close(); });
  return { devices, manager, endpoint, peers, store };
}

test('manual pairing opens two independent authenticated paths without transitive trust', { skip: !address && 'Requires a private IPv4 interface' }, async (t) => {
  const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => machine(t, address!)));
  const invitation = b.devices.invite(address!, b.endpoint.port);
  assert.match(invitation.code, /^[A-HJ-NP-Z2-9]{7}$/);
  const wrong = (invitation.code[0] === 'A' ? 'B' : 'A') + invitation.code.slice(1);
  await assert.rejects(a.peers.begin(b.endpoint, wrong), /pairing-verification-failed/);
  assert.equal(b.devices.invitations.pending(), null);
  await assert.rejects(a.peers.begin(c.endpoint, invitation.code), /invitation-unavailable/);
  const formatted = invitation.code.toLowerCase().replace(/^(.{4})/, '$1-');
  const verified = await a.peers.begin(b.endpoint, formatted);
  assert.equal(verified.id, b.devices.identity.id);
  assert.equal(b.devices.invitations.pending()?.id, a.devices.identity.id);
  const qr = new URL(invitation.url).searchParams.get('code');
  await assert.rejects(b.devices.pair({ id: 'a'.repeat(32), name: 'Android', credential: secret(), code: qr }), /invitation-unavailable/);
  assert.equal(b.devices.list(true).length, 0);
  assert.equal(await a.peers.finish(b.devices.identity.id), 'waiting');
  assert.equal(a.devices.list(true).length, 0);
  assert.equal(b.devices.list(true).length, 0);
  await b.devices.invitations.approve();
  // Use a fresh client over the durable enrollment to simulate an interruption before local activation.
  const restarted = await Devices.open(a.store);
  assert.equal(restarted.enrollments().length, 1);
  assert.equal(await new DesktopPeers(restarted, () => a.endpoint).finish(b.devices.identity.id), 'paired');
  assert.equal(await a.peers.finish(b.devices.identity.id), 'paired', 'lost commit acknowledgement recovers through the authenticated session');
  const toB = await a.peers.connect(b.devices.identity.id);
  const toA = await b.peers.connect(a.devices.identity.id);
  assert.notEqual(toA.credential, toB.credential);
  assert.equal(a.devices.authenticate(b.devices.identity.id, 'Bearer ' + toB.credential), null);
  assert.equal(b.devices.authenticate(a.devices.identity.id, 'Bearer ' + toA.credential), null);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-peer-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [i, machine] of [a, b, c].entries()) {
    const file = path.join(dir, `machine-${i}.txt`);
    await fs.writeFile(file, 'local source');
    const share = await machine.manager.add(file);
    machine.manager.setAudience(share.id, 'all', []);
  }
  const verifyLibrary = async (peer: DesktopPeers, id: string, name: string) => {
    const result = await peer.json(await peer.connect(id), '/v1/shares');
    assert.deepEqual((result.body.files as { name: string }[]).map((file) => file.name), [name]);
  };
  await verifyLibrary(a.peers, b.devices.identity.id, 'machine-1.txt');
  await verifyLibrary(b.peers, a.devices.identity.id, 'machine-0.txt');
  const another = b.devices.invite(address!, b.endpoint.port);
  await c.peers.begin(b.endpoint, another.code);
  await b.devices.invitations.approve();
  await c.peers.finish(b.devices.identity.id);
  await verifyLibrary(b.peers, c.devices.identity.id, 'machine-2.txt');
  await verifyLibrary(a.peers, b.devices.identity.id, 'machine-1.txt');
  await assert.rejects(a.peers.connect(c.devices.identity.id), /directly paired/);
  await assert.rejects(peerJson(c.endpoint, '/v1/shares', { pin: c.devices.pin,
    headers: { 'X-FileHop-Device': a.devices.identity.id, Authorization: 'Bearer ' + toB.credential } }), /device-not-authorized/);
  await assert.rejects(peerJson(c.endpoint, '/v1/session', { pin: b.devices.pin,
    headers: { 'X-FileHop-Device': a.devices.identity.id, Authorization: 'Bearer ' + toB.credential } }), /identity-verification-failed/);
  await b.devices.revoke(a.devices.identity.id);
  await assert.rejects(a.peers.connect(b.devices.identity.id), /device-not-authorized/);
  await verifyLibrary(c.peers, b.devices.identity.id, 'machine-1.txt');
});

test('manual challenges are bounded and old invitations cannot be replayed', async (t) => {
  const a = await machine(t, '127.0.0.1');
  const b = await machine(t, '127.0.0.1');
  const invite = b.devices.invite(b.endpoint.address, b.endpoint.port);
  const verified = await verifyManualPairing(a.devices, b.endpoint, invite.code);
  await peerJson(b.endpoint, '/v2/pair/cancel', { pin: b.devices.pin, data: { ticket: verified.ticket } });
  await assert.rejects(peerJson(b.endpoint, '/v2/pair/commit', { pin: b.devices.pin, data: { ticket: verified.ticket, credential: secret() } }), /invitation-unavailable/);
  const next = b.devices.invite(b.endpoint.address, b.endpoint.port);
  const wrong = (next.code[0] === 'A' ? 'B' : 'A') + next.code.slice(1);
  for (let i = 0; i < 12; i++) await assert.rejects(verifyManualPairing(a.devices, b.endpoint, wrong), /pairing-verification-failed/);
  await assert.rejects(verifyManualPairing(a.devices, b.endpoint, next.code), /invitation-unavailable/);
});

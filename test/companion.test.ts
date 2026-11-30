import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:https';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Devices } from '../src/main/devices';
import { ShareManager } from '../src/main/shares';
import { FileHopServer } from '../src/server/server';
import { CompanionServer } from '../src/server/companion';

function approveInvitations(devices: Devices) {
  devices.on('pairing', () => {
    if (devices.invitations.pending()?.approved === false) void devices.invitations.approve().catch(() => {});
  });
}

test('pairing over TLS consumes one invite, protects the library, and preserves independent revocation across restarts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-companion-'));
  let stored: string | null = null;
  let now = 1_800_000_000_000;
  const store = { load: async () => stored, save: async (value: string) => { stored = value; } };
  const devices = await Devices.open(store, () => now);
  const manager = new ShareManager({ sweepMs: 0 });
  const server = new FileHopServer(manager, path.join(__dirname, '..', '..', 'src', 'server', 'mobile'));
  const companion = new CompanionServer(devices, manager, server, (err) => assert.fail(String(err)));
  t.after(async () => {
    await companion.stop();
    await server.close();
    await manager.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'notes.txt');
  await fs.writeFile(file, 'hello');
  const share = await manager.add(file);
  const port = await companion.listen('127.0.0.1', 0, false);
  const a = { id: 'aa'.repeat(16), name: 'Phone A', credential: crypto.randomBytes(32).toString('base64url') };
  const b = { id: 'bb'.repeat(16), name: 'Phone B', credential: crypto.randomBytes(32).toString('base64url') };
  const req = (route: string, device?: typeof a, data?: object, headers?: Record<string, string>, trust = true) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const body = data ? JSON.stringify(data) : undefined;
      const request = http.request({
        hostname: '127.0.0.1', port, path: route, method: data ? 'POST' : 'GET',
        servername: `filehop-${devices.identity.id}.local`, ca: trust ? devices.identity.cert : undefined,
        headers: {
          ...(device && { 'X-FileHop-Device': device.id, Authorization: `Bearer ${device.credential}` }),
          ...(body && { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json; charset=utf-8' }), ...headers,
        },
      }, (response) => {
        let content = '';
        response.setEncoding('utf8').on('data', (c) => content += c).on('end', () => {
          resolve({ status: response.statusCode!, body: content });
        }).on('error', reject);
      });
      request.on('error', reject).end(body);
    });

  const invite = () => new URL(devices.invite('127.0.0.1', port).url).searchParams.get('code')!;
  const expired = invite();
  now += 120_001;
  assert.equal((await req('/v1/pair', undefined, { ...a, code: expired })).status, 410);
  assert.equal((await req('/v1/shares')).status, 401);
  await assert.rejects(req('/v1/session', a, undefined, undefined, false), /self.signed/i);
  const code = invite();
  const beforeApproval = req('/v1/pair', undefined, { ...a, code });
  for (let attempt = 0; attempt < 100 && !devices.invitations.pending(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(devices.invitations.pending()?.id, a.id);
  assert.equal((await req('/v1/session', a)).status, 401, 'scanning alone grants no access');
  assert.equal((await req('/v1/pair', undefined, { ...b, code })).status, 410);
  await devices.invitations.approve();
  assert.equal((await beforeApproval).status, 200);
  await devices.revoke(a.id);
  approveInvitations(devices);
  const competing = invite();
  const results = await Promise.all([a, b].map((device) => req('/v1/pair', undefined, { ...device, code: competing })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 410]);
  const winner = results[0].status === 200 ? a : b;
  const second = winner === a ? b : a;
  assert.equal((await req('/v1/session', winner)).status, 200, 'a lost response can be recovered using the saved credential');
  assert.equal((await req('/v1/pair', undefined, { ...second, code: invite() })).status, 200);
  assert.equal(devices.list(true).length, 2);
  assert.deepEqual(JSON.parse((await req('/v1/shares', winner)).body).files, []);
  assert.equal((await req(`/v1/shares/${share.id}`, winner)).status, 404);
  manager.setAudience(share.id, 'specific', [second.id]);
  assert.equal((await req(`/v1/shares/${share.id}/file?v=1`, winner, undefined, { Range: 'bytes=0-' })).status, 404);
  const catalog = JSON.parse((await req('/v1/shares', second)).body);
  assert.equal(catalog.files[0].id, share.id);
  assert.equal(catalog.files[0].sha256, share.hash);
  assert.equal(catalog.files[0].path, undefined);
  assert.equal(catalog.files[0].token, undefined);
  assert.equal((await req(`/v1/shares/${share.id}/file`, second)).status, 428);
  const resumed = await req(`/v1/shares/${share.id}/file?v=1`, second, undefined, {
    Range: 'bytes=2-', 'If-Match': `"${share.hash}"`,
  });
  assert.deepEqual(resumed, { status: 206, body: 'llo' });

  const largePath = path.join(dir, 'large.bin');
  const largeSize = 16 * 1024 * 1024;
  await fs.writeFile(largePath, Buffer.alloc(largeSize, 4));
  const large = await manager.add(largePath);
  manager.setAudience(large.id, 'all', []);
  const activeRead = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = http.get({
      hostname: '127.0.0.1', port, path: `/v1/shares/${large.id}/file?v=${large.version}`,
      servername: `filehop-${devices.identity.id}.local`, ca: devices.identity.cert,
      headers: { 'X-FileHop-Device': winner.id, Authorization: `Bearer ${winner.credential}` },
    }, (response) => {
      response.once('error', reject);
      response.once('data', () => { response.pause(); resolve(response); });
    });
    request.once('error', reject);
  });
  assert.equal(activeRead.statusCode, 200);
  const activeReadClosed = new Promise<void>((resolve) => activeRead.once('close', resolve));
  manager.setAudience(large.id, 'specific', [second.id]);
  activeRead.resume();
  await activeReadClosed;
  assert.equal(activeRead.complete, false, 'share revocation closes the already-streaming response');
  assert.equal((await req(`/v1/shares/${large.id}/file?v=1`, winner)).status, 404);
  assert.equal((await req(`/v1/shares/${large.id}/file?v=1`, second, undefined, { Range: 'bytes=0-4' })).status, 206);
  await devices.revoke(winner.id);
  assert.equal((await req('/v1/shares', winner)).status, 401);
  assert.equal((await req('/v1/shares', second)).status, 200);
  assert.ok(!stored!.includes(second.credential));
  const unused = invite();
  const restarted = await Devices.open(store, () => now);
  await assert.rejects(restarted.pair({ ...winner, code: unused }), /invitation-unavailable/);
  assert.equal(restarted.pin, devices.pin);
  assert.equal(restarted.list(true)[0].reachable, false, 'last-seen alone does not establish reachability');
  assert.equal(restarted.authenticate(winner.id, `Bearer ${winner.credential}`), null);
  assert.ok(restarted.authenticate(second.id, `Bearer ${second.credential}`));

  const recoveredShare = { ...share, id: 'r'.repeat(12), status: 'paused' as const, recovered: true };
  manager.load([recoveredShare]);
  const recoveredRoute = `/v1/shares/${recoveredShare.id}`;
  assert.equal((await req(recoveredRoute, second)).status, 404);
  assert.equal(JSON.parse((await req('/v1/shares', second)).body).files.length, 2);
  manager.setPaused(recoveredShare.id, false);
  assert.equal((await req(recoveredRoute, second)).status, 200);
  assert.equal(JSON.parse((await req('/v1/shares', second)).body).files.length, 3);

  const record = JSON.parse(stored!);
  record.devices.push({ id: 'cc'.repeat(16), fingerprint: 23 }, null);
  stored = JSON.stringify(record);
  const recovered = await Devices.open(store, () => now);
  assert.equal(recovered.pin, devices.pin);
  assert.ok(recovered.authenticate(second.id, `Bearer ${second.credential}`));
  assert.equal(recovered.authenticate(winner.id, `Bearer ${winner.credential}`), null);

  record.devices.push({ ...record.devices[0], name: 'Duplicate' });
  stored = JSON.stringify(record);
  const ambiguous = await Devices.open(store, () => now);
  assert.equal(ambiguous.authenticate(second.id, `Bearer ${second.credential}`), null);
});

test('a failed pairing save can retry unless its invitation was cancelled or replaced', async () => {
  let save: (value: string) => Promise<void> = async () => {};
  const devices = await Devices.open({ load: async () => null, save: (value) => save(value) });
  approveInvitations(devices);
  const device = { id: 'dd'.repeat(16), name: 'Lab phone', credential: crypto.randomBytes(32).toString('base64url') };
  const invite = () => new URL(devices.invite('127.0.0.1', 8766).url).searchParams.get('code')!;

  async function failSave(code: string, duringSave: () => void) {
    let entered!: () => void;
    const enteredSave = new Promise<void>((resolve) => { entered = resolve; });
    let fail!: (error: Error) => void;
    save = () => new Promise<void>((_resolve, reject) => { fail = reject; entered(); });
    const attempt = assert.rejects(devices.pair({ ...device, code }), /write failed/);
    await enteredSave;
    duringSave();
    fail(new Error('write failed'));
    await attempt;
    save = async () => {};
  }

  const cancelled = invite();
  await failSave(cancelled, () => devices.cancelInvite());
  await assert.rejects(devices.pair({ ...device, code: cancelled }), /invitation-unavailable/);

  const old = invite();
  let replacement = '';
  await failSave(old, () => { replacement = invite(); });
  await assert.rejects(devices.pair({ ...device, code: old }), /invitation-unavailable/);
  await failSave(replacement, () => {});
  await devices.pair({ ...device, code: replacement });
  await assert.rejects(devices.pair({ ...device, code: replacement }), /invitation-unavailable/);
});

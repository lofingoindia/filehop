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
  const results = await Promise.all([a, b].map((device) => req('/v1/pair', undefined, { ...device, code })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 410]);
  const winner = results[0].status === 200 ? a : b;
  const second = winner === a ? b : a;
  assert.equal((await req('/v1/session', winner)).status, 200, 'a lost response can be recovered using the saved credential');
  assert.equal((await req('/v1/pair', undefined, { ...second, code: invite() })).status, 200);
  assert.equal(devices.list(true).length, 2);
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
});

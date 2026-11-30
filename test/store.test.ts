import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Devices } from '../src/main/devices';
import { ShareManager } from '../src/main/shares';
import { DEFAULT_SETTINGS, DesktopStore, loadData } from '../src/main/store';
import { testProtection } from './profile-protection';

async function fixture(t: import('node:test').TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'filehop.json');
  const sqlite = path.join(dir, 'filehop.sqlite');
  const legacy = path.join(dir, 'filehop-devices');
  const share = { id: 'a'.repeat(12), token: 'b'.repeat(32), path: path.join(dir, 'report.txt') };
  const protection = testProtection();
  return { dir, file, sqlite, legacy, share, protection, open: () => new DesktopStore(sqlite, file, protection) };
}

test('a legacy fallback keeps evidence, rotates links and requires local reactivation', async (t) => {
  const { dir, file, share, open, protection } = await fixture(t);
  const snapshot = JSON.stringify({ settings: { port: 9001 }, shares: [share] });
  await fs.writeFile(file, '{');
  await fs.writeFile(file + '.bak', snapshot);
  assert.equal(loadData(file).settings.port, 9001);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
  const db = open();
  const restored = db.load();
  db.close();
  assert.equal(restored.shares[0].status, 'paused');
  assert.equal(restored.shares[0].recovered, true);
  assert.notEqual(restored.shares[0].token, share.token);
  const second = open();
  assert.deepEqual(second.load(), restored);
  second.close();
  const evidence = (await fs.readdir(dir)).find((name) => name.startsWith('filehop.json.bak.pre-sqlite-'))!;
  const archive = await fs.readFile(path.join(dir, evidence));
  assert.equal(archive.includes(Buffer.from(share.token)), false);
  assert.equal(protection.decrypt(archive), snapshot);
});

test('migrates current settings, stable share and version history once', async (t) => {
  const { file, share, open, sqlite } = await fixture(t);
  const hash = 'a1'.repeat(32);
  const settings = { ...DEFAULT_SETTINGS, port: 9001, interfaceName: 'Ethernet', autoStart: false, theme: 'dark' } as const;
  const history = [{ version: 2, hash, size: 9, time: 10 }, { version: 1, hash, size: 8, time: 1 }];
  const legacy = JSON.stringify({ schema: 1, settings, shares: [{ ...share, version: 2, hash, history, size: 9 }] });
  await fs.writeFile(file, legacy);
  const db = open();
  const loaded = db.load();
  assert.deepEqual(loaded.settings, settings);
  assert.equal(loaded.shares[0].id, share.id);
  assert.equal(loaded.shares[0].token, share.token);
  assert.deepEqual(loaded.shares[0].history, history);
  assert.equal((await fs.readFile(sqlite + '-wal')).includes(Buffer.from(share.token)), false);
  db.removeShare(share.id);
  db.saveSettings({ ...settings, sharingPaused: true });
  db.close();
  await fs.writeFile(file, legacy);
  const restarted = open();
  assert.deepEqual(restarted.load(), { settings: { ...settings, sharingPaused: true }, shares: [] });
  restarted.close();
  await fs.unlink(sqlite);
  assert.throws(open, /database is missing/i);
});

test('upgrades existing SQLite settings to system theme and persists theme changes', async (t) => {
  const { file, sqlite, open } = await fixture(t);
  await fs.writeFile(file, JSON.stringify({ settings: { port: 9001, theme: 'invalid' }, shares: [] }));
  const fresh = open();
  assert.equal(fresh.load().settings.theme, 'system');
  fresh.close();
  const previous = new DatabaseSync(sqlite);
  previous.exec("ALTER TABLE settings DROP COLUMN theme; UPDATE settings SET download_directory='received'; PRAGMA user_version=4;");
  previous.close();
  const expected = { ...DEFAULT_SETTINGS, port: 9001, downloadDirectory: 'received' };
  const upgraded = open();
  assert.deepEqual(upgraded.load().settings, expected);
  upgraded.close();
  for (const theme of ['light', 'dark', 'system'] as const) {
    const db = open();
    db.saveSettings({ ...expected, theme });
    db.close();
    const reopened = open();
    assert.deepEqual(reopened.load().settings, { ...expected, theme });
    reopened.close();
  }
});

test('legacy identity survives migration and revoked devices stay revoked', async (t) => {
  const { legacy, open, dir, file, share } = await fixture(t);
  await fs.writeFile(file, JSON.stringify({ shares: [share] }));
  const phone = { id: 'f'.repeat(32), name: 'Test phone', credential: randomBytes(32).toString('base64url') };
  let state: string | null = null;
  const original = await Devices.open({ load: async () => state, save: async (value) => { state = value; } });
  const code = new URL(original.invite('127.0.0.1', 8766).url).searchParams.get('code');
  const originalPair = original.pair({ ...phone, code });
  await original.invitations.approve();
  await originalPair;
  const key = randomBytes(32);
  const transform = (input: Buffer) => Buffer.from(input.map((value, index) => value ^ key[index % key.length]));
  const encrypt = async (plain: string) => transform(Buffer.from(plain));
  const decrypt = async (cipher: Buffer) => transform(cipher).toString();
  const previous = (await encrypt(state!)).toString('base64');
  await fs.writeFile(legacy, previous);
  let db = open();
  await assert.rejects(Devices.open(db.pairing(legacy, async () => { throw new Error('failed'); }, decrypt)), /failed/);
  assert.equal(await fs.readFile(legacy, 'utf8'), previous);
  const migrated = await Devices.open(db.pairing(legacy, encrypt, decrypt));
  migrated.on('pairing', () => {
    if (migrated.invitations.pending()?.approved === false) void migrated.invitations.approve();
  });
  assert.equal(migrated.pin, original.pin);
  assert.ok(migrated.authenticate(phone.id, 'Bearer ' + phone.credential));
  const imported = db.load().shares[0];
  assert.equal(imported.audience, 'specific');
  assert.deepEqual(imported.recipients, [phone.id]);
  assert.equal(imported.linkEnabled, true);
  assert.equal(imported.token, share.token);
  const later = { ...phone, id: 'a'.repeat(32), credential: randomBytes(32).toString('base64url') };
  const invite = () => new URL(migrated.invite('127.0.0.1', 8766).url).searchParams.get('code');
  await migrated.pair({ ...later, code: invite() });
  assert.deepEqual(db.load().shares[0].recipients, [phone.id]);
  await migrated.revoke(phone.id);
  await migrated.pair({ ...phone, code: invite() });
  assert.deepEqual(db.load().shares[0].recipients, []);
  await migrated.revoke(phone.id);
  db.close();
  await fs.writeFile(legacy, previous);
  db = open();
  const restarted = await Devices.open(db.pairing(legacy, encrypt, decrypt));
  assert.equal(restarted.pin, original.pin);
  assert.equal(restarted.authenticate(phone.id, 'Bearer ' + phone.credential), null);
  db.close();
  assert.ok(!(await fs.readFile(path.join(dir, 'filehop.sqlite'))).includes(Buffer.from('PRIVATE KEY')));
});

test('a failed SQLite write rolls back share and version together and keeps memory unchanged', async (t) => {
  const { share, sqlite, open } = await fixture(t);
  await fs.writeFile(share.path, 'report');
  const db = open();
  const manager = new ShareManager({ sweepMs: 0, persist: (value) => db.saveShare(value) });
  const added = await manager.add(share.path);
  const raw = new DatabaseSync(sqlite);
  raw.exec("CREATE TRIGGER fail_history BEFORE INSERT ON share_versions BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  assert.throws(() => manager.setPaused(added.id, true), /blocked/);
  assert.equal(added.status, 'available');
  assert.equal(db.load().shares[0].history.length, 1);
  assert.equal(db.load().shares[0].status, 'missing');
  raw.exec('DROP TRIGGER fail_history');
  manager.setPaused(added.id, true);
  assert.equal(db.load().shares[0].status, 'paused');
  raw.close();
  await manager.close();
  db.close();
});

test('database corruption leaves the existing file and does not import stale records', async (t) => {
  const { sqlite, file, open } = await fixture(t);
  await fs.writeFile(sqlite, 'invalid sqlite');
  await fs.writeFile(file, JSON.stringify({ shares: [] }));
  assert.throws(open, /database/i);
  assert.equal(await fs.readFile(sqlite, 'utf8'), 'invalid sqlite');
  assert.ok(await fs.readFile(file, 'utf8'));
});

test('Windows enrollment stays inactive during restart and keeps both credentials protected', async (t) => {
  const { open, legacy, sqlite } = await fixture(t);
  const transform = (input: Buffer) => Buffer.from(input.map((value) => value ^ 0x95));
  const encrypt = async (plain: string) => transform(Buffer.from(plain));
  const decrypt = async (cipher: Buffer) => transform(cipher).toString();
  const host = { id: 'a'.repeat(32), name: 'Test computer', platform: 'Windows' as const, pin: 'b'.repeat(64) };
  const incomingCredential = randomBytes(32).toString('base64url');
  const outgoing = randomBytes(32).toString('base64url');
  const ticket = randomBytes(32).toString('base64url');
  const endpoint = { address: '192.168.30.75', port: 8766 };
  let db = open();
  const first = await Devices.open(db.pairing(legacy, encrypt, decrypt));
  await first.establish(host, incomingCredential, { ...endpoint, pin: host.pin, credential: outgoing },
    { ticket, incomingCredential, expiresAt: Date.now() + 10_000 });
  db.close();
  const physical = await fs.readFile(sqlite);
  for (const value of [incomingCredential, outgoing, ticket]) assert.equal(physical.includes(Buffer.from(value)), false);
  db = open();
  const restarted = await Devices.open(db.pairing(legacy, encrypt, decrypt));
  assert.equal(restarted.enrollments()[0].enrollment?.ticket, ticket);
  assert.equal(restarted.authenticate(host.id, 'Bearer ' + incomingCredential), null);
  await restarted.updateEndpoint(host.id, endpoint, outgoing, true);
  assert.equal(restarted.enrollments().length, 0);
  assert.ok(restarted.authenticate(host.id, 'Bearer ' + incomingCredential));
  assert.equal(restarted.authenticate(host.id, 'Bearer ' + outgoing), null);
  db.close();
});

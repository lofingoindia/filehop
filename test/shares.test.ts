import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ShareManager } from '../src/main/shares';
import type { Share } from '../src/shared/types';

let dir: string;
let manager: ShareManager;
let versions: number[];

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for the watcher's debounce to fire and every check to finish. */
async function settle(): Promise<void> {
  await wait(400); // let fs.watch deliver events
  await manager.idle();
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-test-'));
  manager = new ShareManager({ debounceMs: 150, stableIntervalMs: 60, sweepMs: 0 });
  versions = [];
  manager.on('update', (s: Share, kind: string) => kind === 'version' && versions.push(s.version));
});

afterEach(async () => {
  await manager.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('a new share starts at version 1 with the content hash', async () => {
  const file = path.join(dir, 'notes.txt');
  await fs.writeFile(file, 'hello');
  const s = await manager.add(file);
  assert.equal(s.version, 1);
  assert.equal(s.hash, sha('hello'));
  assert.equal(s.mime, 'text/plain');
  assert.equal(s.history.length, 1);
  assert.ok(Buffer.from(s.token, 'base64url').length >= 16, 'token has at least 128 bits');
  assert.equal((await manager.add(file)).id, s.id, 'adding the same path twice returns the same share');
});

test('parallel imports of one canonical path publish exactly one share', async () => {
  const file = path.join(dir, 'parallel.txt');
  await fs.writeFile(file, 'one');
  const results = await Promise.all(Array.from({ length: 16 }, () => manager.add(file)));
  assert.equal(new Set(results.map((s) => s.id)).size, 1);
  assert.equal(manager.list().length, 1);
});

test('a write between the first stat and hash validation never publishes a share', async (t) => {
  const file = path.join(dir, 'unstable.txt');
  await fs.writeFile(file, 'one');
  const stat = fs.stat.bind(fs);
  let reads = 0;
  t.mock.method(fs, 'stat', async (target: string) => {
    if (target === file && ++reads === 2) await fs.writeFile(file, 'a different file');
    return stat(target);
  });
  await assert.rejects(manager.add(file), /changed while being added/);
  assert.deepEqual(manager.list(), []);
  assert.equal((await manager.add(file)).hash, sha('a different file'));
});

test('an in-place edit bumps the version exactly once', async () => {
  const file = path.join(dir, 'a.txt');
  await fs.writeFile(file, 'one');
  const s = await manager.add(file);
  // Several writes in a burst, like an editor saving in chunks.
  const h = await fs.open(file, 'w');
  for (const part of ['t', 'w', 'o']) {
    await h.write(part);
    await wait(20);
  }
  await h.close();
  await settle();
  assert.equal(s.version, 2);
  assert.equal(s.hash, sha('two'));
  assert.deepEqual(versions, [2]);
  assert.deepEqual(s.history.map((v) => v.version), [2, 1]);
});

test('a redundant check does not reopen a validated file to hash it', async (t) => {
  const file = path.join(dir, 'unchanged.bin');
  await fs.writeFile(file, Buffer.alloc(1024 * 1024, 1));
  const share = await manager.add(file);
  const open = t.mock.method(fs, 'open');
  manager.schedule(share.id, 0);
  await manager.idle();
  assert.equal(open.mock.callCount(), 0);
  assert.equal(share.version, 1);
});

test('an atomic save (write temp file, rename over original) is detected', async () => {
  const file = path.join(dir, 'doc.md');
  await fs.writeFile(file, '# v1');
  const s = await manager.add(file);
  const tmp = path.join(dir, '.doc.md.tmp~');
  await fs.writeFile(tmp, '# v2');
  await fs.rename(tmp, file);
  await settle();
  assert.equal(s.version, 2);
  assert.equal(s.hash, sha('# v2'));
  assert.equal(s.status, 'available');
  // The watcher must survive the replacement: a second atomic save is seen too.
  await fs.writeFile(tmp, '# v3');
  await fs.rename(tmp, file);
  await settle();
  assert.equal(s.version, 3);
  assert.deepEqual(versions, [2, 3]);
});

test('a save that only touches the mtime does not create a version', async () => {
  const file = path.join(dir, 'same.txt');
  await fs.writeFile(file, 'unchanged');
  const s = await manager.add(file);
  const future = new Date(Date.now() + 60_000);
  await fs.utimes(file, future, future);
  await fs.writeFile(file, 'unchanged'); // rewrite identical bytes as well
  await settle();
  assert.equal(s.version, 1);
  assert.deepEqual(versions, []);
  assert.equal(s.statMtimeMs, (await fs.stat(file)).mtimeMs, 'stat snapshot follows the touch');
});

test('a deleted file goes missing, and coming back resumes with a new version only if content differs', async () => {
  const file = path.join(dir, 'gone.bin');
  await fs.writeFile(file, 'abc');
  const s = await manager.add(file);
  await fs.rm(file);
  await settle();
  assert.equal(s.status, 'missing');
  await fs.writeFile(file, 'abc');
  await settle();
  assert.equal(s.status, 'available');
  assert.equal(s.version, 1, 'same bytes back: same version');
  await fs.rm(file);
  await settle();
  await fs.writeFile(file, 'xyz');
  await settle();
  assert.equal(s.status, 'available');
  assert.equal(s.version, 2);
});

test('edits made while the app was closed become a new version on load', async () => {
  const file = path.join(dir, 'offline.txt');
  await fs.writeFile(file, 'before');
  const s = await manager.add(file);
  const saved: Share = JSON.parse(JSON.stringify(s));
  await manager.close();
  await fs.writeFile(file, 'after');

  manager = new ShareManager({ debounceMs: 150, stableIntervalMs: 60, sweepMs: 0 });
  manager.load([saved]);
  await manager.idle();
  const restored = manager.get(saved.id)!;
  assert.equal(restored.version, 2);
  assert.equal(restored.token, saved.token, 'same link after restart');
  assert.equal(restored.hash, sha('after'));
});

test('pause keeps the share paused and resume re-checks it', async () => {
  const file = path.join(dir, 'p.txt');
  await fs.writeFile(file, 'x');
  const s = await manager.add(file);
  manager.setPaused(s.id, true);
  assert.equal(s.status, 'paused');
  await fs.rm(file);
  await settle();
  assert.equal(s.status, 'paused');
  manager.setPaused(s.id, false);
  await manager.idle();
  assert.equal(s.status, 'missing');
});

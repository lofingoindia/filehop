import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, JsonStore, loadData } from '../src/main/store';

test('recovers a corrupted primary from the backup without replacing the evidence', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'filehop.json');
  await fs.writeFile(file, '{');
  await fs.writeFile(file + '.bak', JSON.stringify({ settings: { port: 9001 }, shares: [] }));
  assert.equal(loadData(file).settings.port, 9001);
  assert.equal(await fs.readFile(file, 'utf8'), '{');
});

test('fallback share recovery rotates links and persists the need for local reactivation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-store-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'filehop.json');
  const snapshot = JSON.stringify({
    settings: DEFAULT_SETTINGS,
    shares: [{ id: 'a'.repeat(12), token: 'b'.repeat(32), path: path.join(dir, 'report.txt') }],
  });
  await fs.writeFile(file, snapshot);
  await fs.writeFile(file + '.bak', snapshot);
  assert.equal(loadData(file).shares[0].token, 'b'.repeat(32));
  await fs.writeFile(file, '{');
  const restored = loadData(file);
  assert.equal(restored.shares[0].status, 'paused');
  assert.equal(restored.shares[0].recovered, true);
  assert.notEqual(restored.shares[0].token, 'b'.repeat(32));
  await new JsonStore(file).save(restored);
  assert.deepEqual(loadData(file).shares, restored.shares);
  assert.equal(await fs.readFile(file + '.bak', 'utf8'), snapshot);
});

test('a synchronous read failure does not leave future flushes attached to a rejected write', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'filehop.json');
  await fs.mkdir(file);
  const store = new JsonStore(file);
  await assert.rejects(store.save({ settings: DEFAULT_SETTINGS, shares: [] }));
  await fs.rmdir(file);
  await store.flush();
  assert.equal(loadData(file).settings.port, DEFAULT_SETTINGS.port);
});

test('coalesces newest settings and retries failed pending saves on flush', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const inner = path.join(dir, 'missing');
  const file = path.join(inner, 'filehop.json');
  const store = new JsonStore(file);
  const save = (port: number) => store.save({ settings: { ...DEFAULT_SETTINGS, port }, shares: [] });
  const result = Promise.allSettled([save(9001), save(9002), save(9003)]);
  assert.ok((await result).every((item) => item.status === 'rejected'));
  await fs.mkdir(inner);
  await store.flush();
  assert.equal(loadData(file).settings.port, 9003);
});

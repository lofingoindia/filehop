import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingDownload } from '../src/shared/types';
import { Downloads, safeDownloadName } from '../src/main/downloads';
import { DesktopStore } from '../src/main/store';
import { Devices } from '../src/main/devices';
import { DesktopPeers } from '../src/main/peers';
import { RemoteFiles } from '../src/main/remote-files';
import { isLanAddress } from '../src/main/peer-protocol';
import { ShareManager } from '../src/main/shares';
import { FileHopServer } from '../src/server/server';
import { CompanionServer } from '../src/server/companion';
import { testProtection } from './profile-protection';

const ip = Object.values(os.networkInterfaces()).flat().find((iface) => iface && isLanAddress(iface.address))?.address;
const address = ip ?? '127.0.0.1';
const secret = () => crypto.randomBytes(32).toString('base64url');
const isStatus = (entry: IncomingDownload | undefined, ...values: IncomingDownload['status'][]) => entry && values.includes(entry.status);

async function waitFor(downloads: Downloads, id: string, ...statuses: IncomingDownload['status'][]) {
  for (let i = 0; i < 240; i++) {
    const entry = downloads.list().find((item) => item.id === id);
    if (isStatus(entry, ...statuses)) return entry!;
    if (entry?.status === 'failed') assert.fail(entry.error ?? 'Download failed');
    await delay(50);
  }
  assert.fail(JSON.stringify(downloads.list()));
}

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-desktop-downloads-'));
  const output = path.join(dir, 'output');
  await fs.mkdir(output);
  const protection = testProtection();
  const open = () => new DesktopStore(path.join(dir, 'data.sqlite'), path.join(dir, 'filehop.json'), protection);
  const memory = { load: async () => null, save: async () => {} };
  const [host, receiver] = await Promise.all([Devices.open(memory), Devices.open(memory)]);
  const manager = new ShareManager({ sweepMs: 0 });
  const browser = new FileHopServer(manager, path.join(__dirname, '../../src/server/mobile'));
  const companion = new CompanionServer(host, manager, browser, (err) => assert.fail(String(err)));
  const port = await companion.listen(address, 0, false);
  const fromReceiver = secret();
  const fromHost = secret();
  const endpoint = { address, port };
  await host.establish(receiver.card(), fromReceiver, { ...endpoint, pin: receiver.pin, credential: fromHost });
  await receiver.establish(host.card(), fromHost, { ...endpoint, pin: host.pin, credential: fromReceiver });
  const peers = new DesktopPeers(receiver, () => endpoint);
  const remote = new RemoteFiles(peers);
  let store = open();
  let downloads = create(store);
  function create(store: DesktopStore) { return new Downloads(store, () => peers, () => output, (err) => assert.fail(String(err))); }
  t.after(async () => {
    await downloads.close();
    store.close();
    await companion.stop();
    await browser.close();
    await manager.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const add = async (name: string, bytes: Buffer) => {
    const source = path.join(dir, name);
    await fs.writeFile(source, bytes);
    const share = await manager.add(source);
    manager.setAudience(share.id, 'specific', [receiver.identity.id]);
    return share;
  };
  return {
    dir, output, add, browser, manager, remote, peerId: host.identity.id,
    get downloads() { return downloads; },
    get store() { return store; },
    async restart() {
      await downloads.close();
      store.close();
      store = open();
      downloads = create(store);
      await downloads.recover();
    },
  };
}

function holdFirstResponse(browser: FileHopServer, cut: boolean) {
  const firstWrite = Promise.withResolvers<void>();
  const ranges: (string | undefined)[] = [];
  const next = browser.file.bind(browser);
  let first = true;
  browser.file = (...args) => {
    const [req, res] = args;
    ranges.push(req.headers.range);
    if (first) {
      first = false;
      let sent = false;
      const write = res.write.bind(res);
      res.write = ((...data: Parameters<typeof write>) => {
        if (sent) return false;
        sent = true;
        const result = Reflect.apply(write, res, data) as boolean;
        if (cut) setTimeout(() => res.destroy(), 120);
        firstWrite.resolve();
        return result;
      }) as typeof res.write;
    }
    return next(...args);
  };
  return { firstWrite: firstWrite.promise, ranges };
}

test('resumes a versioned download after restart, verifies its hash and avoids overwrite', { timeout: 18_000 }, async (t) => {
  const setup = await fixture(t);
  const contents = Buffer.alloc(14 * 1024 * 1024, 39);
  const share = await setup.add('example.dat', contents);
  await fs.writeFile(path.join(setup.output, 'example.dat'), 'existing file');
  const reads = holdFirstResponse(setup.browser, true);
  const [metadata] = await setup.remote.library(setup.peerId);
  assert.equal(metadata.sha256, share.hash);
  const id = await setup.downloads.start(setup.peerId, metadata);
  await reads.firstWrite;
  const interrupted = await waitFor(setup.downloads, id, 'interrupted');
  assert.ok(interrupted.bytes > 0 && interrupted.bytes < contents.length);
  assert.deepEqual(await fs.readdir(setup.output), ['.filehop-partials', 'example.dat']);
  await setup.restart();
  assert.equal(setup.downloads.list()[0].bytes, interrupted.bytes);
  await setup.downloads.action(id, 'resume');
  const finished = await waitFor(setup.downloads, id, 'complete');
  assert.equal(reads.ranges[1], `bytes=${interrupted.bytes}-`);
  assert.equal(finished.output, path.join(setup.output, 'example (2).dat'));
  assert.equal(await fs.readFile(path.join(setup.output, 'example.dat'), 'utf8'), 'existing file');
  assert.deepEqual(await fs.readFile(finished.output!), contents);
  assert.equal(setup.manager.list().length, 1);
  await setup.restart();
  await setup.downloads.action(id, 'forget');
  assert.deepEqual(setup.downloads.list(), []);
  assert.deepEqual(await fs.readFile(finished.output!), contents);
});

test('pause and revoked access leave no completed file and deny resumption', { timeout: 18_000 }, async (t) => {
  const setup = await fixture(t);
  const share = await setup.add('permission.dat', Buffer.alloc(12 * 1024 * 1024, 44));
  const reads = holdFirstResponse(setup.browser, false);
  const metadata = await setup.remote.detail(setup.peerId, share.id);
  const id = await setup.downloads.start(setup.peerId, metadata);
  await reads.firstWrite;
  await setup.downloads.action(id, 'pause');
  await waitFor(setup.downloads, id, 'paused');
  setup.manager.setAudience(share.id, 'only', []);
  await setup.downloads.action(id, 'resume');
  const failed = await waitFor(setup.downloads, id, 'failed');
  assert.match(failed.error ?? '', /no longer shared/);
  assert.equal(failed.output, null);
  assert.deepEqual(await setup.remote.library(setup.peerId), []);
  assert.equal(reads.ranges.length, 1, 'denied before issuing a range');
  await setup.downloads.action(id, 'cancel');
  await waitFor(setup.downloads, id, 'cancelled');
  assert.deepEqual(await fs.readdir(path.join(setup.output, '.filehop-partials')), []);
});

test('recovery validates a published file and never adopts an unrelated collision', async (t) => {
  const setup = await fixture(t);
  const data = Buffer.from('complete fixture');
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const work = path.join(setup.output, '.filehop-partials');
  await fs.mkdir(work);
  for (const [letter, owned] of [['a', true], ['b', false]] as const) {
    const id = letter.repeat(32);
    const stage = path.join(work, id + '.part');
    const output = path.join(setup.output, letter + '.txt');
    await fs.writeFile(stage, data);
    if (owned) await fs.link(stage, output);
    else await fs.writeFile(output, data);
    setup.store.saveDownload({ id, peerId: setup.peerId, peerName: 'Source', shareId: 'A'.repeat(12),
      name: letter + '.txt', size: data.length, sha256, version: 1, directory: setup.output, output,
      status: 'publishing', bytes: data.length, speed: 0, error: null, startedAt: Date.now(), completedAt: null });
  }
  await setup.restart();
  const entries = setup.downloads.list();
  assert.equal(entries.find((r) => r.id.startsWith('a'))?.status, 'complete');
  assert.equal(entries.find((r) => r.id.startsWith('b'))?.status, 'interrupted');
  assert.deepEqual(await fs.readdir(work), ['b'.repeat(32) + '.part']);
});

test('a corrupt retained partial is discarded and the next attempt can finish', async (t) => {
  const setup = await fixture(t);
  const data = Buffer.alloc(128 * 1024, 17);
  const share = await setup.add('integrity.bin', data);
  const id = '8'.repeat(32);
  const work = path.join(setup.output, '.filehop-partials');
  await fs.mkdir(work);
  await fs.writeFile(path.join(work, id + '.part'), Buffer.alloc(50, 66));
  setup.store.saveDownload({ id, peerId: setup.peerId, peerName: 'Source', shareId: share.id,
    name: share.name, size: data.length, sha256: share.hash, version: share.version, directory: setup.output, output: null,
    status: 'interrupted', bytes: 50, speed: 0, error: null, startedAt: Date.now(), completedAt: null });
  await setup.restart();
  await setup.downloads.action(id, 'resume');
  const failed = await waitFor(setup.downloads, id, 'failed');
  assert.match(failed.error ?? '', /SHA-256/);
  assert.equal(failed.bytes, 0);
  await setup.downloads.action(id, 'resume');
  const finished = await waitFor(setup.downloads, id, 'complete');
  assert.deepEqual(await fs.readFile(finished.output!), data);
});

test('unsafe Windows and oversized filename components are made usable', () => {
  assert.equal(safeDownloadName('CON.txt'), '_CON.txt');
  assert.equal(safeDownloadName('LPT¹.docx'), '_LPT¹.docx');
  assert.equal(safeDownloadName('..'), 'FileHop download');
  assert.equal(safeDownloadName('image.png...'), 'image.png');
  assert.ok(!/[/\\:]/.test(safeDownloadName('../..\\C:\\song.flac')));
  const long = safeDownloadName('💿'.repeat(200) + '.tar');
  assert.ok(Buffer.byteLength(long) <= 140);
  assert.ok(long.endsWith('.tar'));
});

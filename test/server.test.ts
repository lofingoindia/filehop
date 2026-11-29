import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ShareManager } from '../src/main/shares';
import { FileHopServer, parseRange, tokenMatches, deviceLabel } from '../src/server/server';
import type { Share } from '../src/shared/types';

let dir: string;
let manager: ShareManager;
let server: FileHopServer;
let origin: string;
let share: Share;
const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(''));

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'filehop-srv-'));
  await fs.writeFile(path.join(dir, 'alpha.txt'), body);
  manager = new ShareManager({ sweepMs: 0 });
  share = await manager.add(path.join(dir, 'alpha.txt'));
  manager.setLinkEnabled(share.id, true);
  server = new FileHopServer(manager, path.join(__dirname, '..', '..', 'src', 'server', 'mobile'));
  const port = await server.listen('127.0.0.1', 0);
  origin = `http://127.0.0.1:${port}`;
});

after(async () => {
  await server.close();
  await manager.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const base = () => `${origin}/s/${share.id}/${share.token}`;

test('listener retries an occupied port and rebinds after a stop', async (t) => {
  const occupied = net.createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => { occupied.close(); });
  const preferred = (occupied.address() as net.AddressInfo).port;
  const fresh = new FileHopServer(manager, path.join(__dirname, '..', '..', 'src', 'server', 'mobile'));
  t.after(() => fresh.close());
  const port = await fresh.listen('127.0.0.1', preferred);
  assert.ok(port > preferred);
  await fresh.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
  assert.equal(await fresh.listen('127.0.0.1', port), port);
});

test('parseRange handles the common forms', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=50-5000', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null, 'multi-range falls back to the full body');
  assert.equal(parseRange('bytes=9-1', 100), null);
  assert.equal(parseRange('items=0-1', 100), null);
  assert.equal(parseRange(undefined, 100), null);
});

test('tokenMatches is exact', () => {
  assert.equal(tokenMatches('abc', 'abc'), true);
  assert.equal(tokenMatches('abc', 'abd'), false);
  assert.equal(tokenMatches('abc', 'abcd'), false);
  assert.equal(tokenMatches('abc', ''), false);
});

test('deviceLabel shortens user agents', () => {
  assert.equal(
    deviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'),
    'Chrome on Android',
  );
  assert.equal(
    deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'),
    'Safari on iPhone',
  );
  assert.equal(deviceLabel(undefined), 'Unknown device');
});

test('the page and metadata work with the right token', async () => {
  const page = await fetch(base());
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(page.headers.get('access-control-allow-origin'), null, 'no CORS');
  const meta: any = await (await fetch(`${base()}/meta`)).json();
  assert.equal(meta.name, 'alpha.txt');
  assert.equal(meta.version, 1);
  assert.equal(meta.status, 'available');
  assert.equal(meta.hash, share.hash.slice(0, 12));
  assert.equal(meta.preview, 'text');
  assert.equal(meta.path, undefined, 'never leaks the local path');
});

test('wrong, missing or unknown tokens all get the same expired response', async () => {
  for (const url of [
    `${origin}/s/${share.id}/wrong-token/meta`,
    `${origin}/s/${share.id}/${share.token.slice(0, -1)}/file`,
    `${origin}/s/nope/${share.token}/file`,
  ]) {
    const r = await fetch(url);
    assert.equal(r.status, 404, url);
    assert.deepEqual(await r.json(), { error: 'expired' });
  }
  const page = await fetch(`${origin}/s/${share.id}/wrong`);
  assert.equal(page.status, 404);
  assert.match(await page.text(), /<title>FileHop<\/title>/, 'friendly page, no details');
});

test('paths in the request are never used to find files', async () => {
  for (const p of ['/s/../../etc/passwd', `/s/${share.id}/${share.token}/../alpha.txt`, '/alpha.txt', '/s/%2e%2e/x/file']) {
    const r = await fetch(origin + p);
    assert.ok(r.status === 404, `${p} -> ${r.status}`);
  }
});

test('full download has correct headers and ETag equal to the SHA-256', async () => {
  const r = await fetch(`${base()}/file`);
  assert.equal(r.status, 200);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.deepEqual(buf, body);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  assert.equal(r.headers.get('etag'), `"${sha}"`);
  assert.equal(r.headers.get('content-length'), String(body.length));
  assert.equal(r.headers.get('accept-ranges'), 'bytes');
  assert.match(r.headers.get('content-type') ?? '', /^text\/plain/);
  assert.match(r.headers.get('content-disposition') ?? '', /^inline; filename="alpha.txt"/);
  const dl = await fetch(`${base()}/file?dl=1`);
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment/);
  await dl.arrayBuffer();
});

test('Range requests return 206 with the right bytes', async () => {
  const cases: [string, number, number][] = [
    ['bytes=0-9', 0, 9],
    ['bytes=500-', 500, 999],
    ['bytes=-26', 974, 999],
  ];
  for (const [range, start, end] of cases) {
    const r = await fetch(`${base()}/file`, { headers: { Range: range } });
    assert.equal(r.status, 206, range);
    assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/1000`);
    assert.equal(r.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), body.subarray(start, end + 1));
  }
  const bad = await fetch(`${base()}/file`, { headers: { Range: 'bytes=5000-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */1000');
  await bad.arrayBuffer();
});

test('an explicit old version and stale If-Match cannot serve current bytes', async () => {
  for (const [suffix, headers] of [
    ['?v=100', { Range: 'bytes=0-9' }],
    ['', { 'If-Match': '"old"', Range: 'bytes=0-9' }],
  ] as const) {
    const response = await fetch(`${base()}/file${suffix}`, { headers });
    assert.equal(response.status, 412);
    assert.equal(response.headers.get('content-range'), null);
  }
});

test('If-Range with a stale ETag returns the whole file', async () => {
  const r = await fetch(`${base()}/file`, { headers: { Range: 'bytes=0-9', 'If-Range': '"old"' } });
  assert.equal(r.status, 200);
  assert.equal((await r.arrayBuffer()).byteLength, 1000);
  const ok = await fetch(`${base()}/file`, { headers: { Range: 'bytes=0-9', 'If-Range': `"${share.hash}"` } });
  assert.equal(ok.status, 206);
  await ok.arrayBuffer();
});

test('a tracked download reports progress and completion', async () => {
  const seen: string[] = [];
  const onT = (list: { id: string; status: string }[]) => {
    const t = list.find((x) => x.id === 'transfer-abc123');
    if (t) seen.push(t.status);
  };
  server.on('transfers', onT);
  const r = await fetch(`${base()}/file?dl=1&c=client1&x=transfer-abc123`);
  await r.arrayBuffer();
  await new Promise((r) => setTimeout(r, 50));
  server.off('transfers', onT);
  assert.equal(seen[0], 'active');
  assert.equal(seen.at(-1), 'done');
});

test('parallel and overlapping ranges report one transfer and only count unique bytes', async () => {
  const url = `${base()}/file?dl=1&c=parallel-client&x=parallel-0001`;
  const request = async (range: string) => (await fetch(url, { headers: { Range: range } })).arrayBuffer();
  await Promise.all([request('bytes=200-499'), request('bytes=400-799')]);
  await new Promise((resolve) => setImmediate(resolve));
  const transfer = () => server.transfers().filter((item) => item.id === 'parallel-0001');
  assert.equal(transfer().length, 1);
  assert.equal(transfer()[0].status, 'active');
  assert.equal(transfer()[0].bytes, 600);
  await Promise.all([request('bytes=800-'), request('bytes=0-299')]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transfer().length, 1);
  assert.equal(transfer()[0].status, 'done');
  assert.equal(transfer()[0].bytes, 1000);
});

test('an unhashed edit makes downloads wait instead of serving a wrong ETag', async () => {
  const file = path.join(dir, 'alpha.txt');
  const future = new Date(Date.now() + 120_000);
  await fs.utimes(file, future, future);
  const r = await fetch(`${base()}/file`);
  assert.equal(r.status, 503);
  assert.ok(r.headers.get('retry-after'));
  await r.text();
  await new Promise((r) => setTimeout(r, 100));
  await manager.idle();
  const again = await fetch(`${base()}/file`);
  assert.equal(again.status, 200);
  assert.equal(share.version, 1, 'touch alone is not a new version');
  await again.arrayBuffer();
});

test('regenerating the token revokes the old link', async () => {
  const old = share.token;
  manager.regenerateToken(share.id);
  const r = await fetch(`${origin}/s/${share.id}/${old}/meta`);
  assert.equal(r.status, 404);
  await r.arrayBuffer();
  const ok = await fetch(`${base()}/meta`);
  assert.equal(ok.status, 200);
  await ok.arrayBuffer();
});

test('paused shares show their status but refuse downloads', async () => {
  manager.setPaused(share.id, true);
  const meta: any = await (await fetch(`${base()}/meta`)).json();
  assert.equal(meta.status, 'paused');
  const r = await fetch(`${base()}/file`);
  assert.equal(r.status, 403);
  await r.arrayBuffer();
  manager.setPaused(share.id, false);
  await manager.idle();
});

test('a new version mid-download aborts that transfer instead of sending a mixed file', async () => {
  const file = path.join(dir, 'big.bin');
  await fs.writeFile(file, Buffer.alloc(40 * 1024 * 1024, 1));
  const big = await manager.add(file);
  manager.setLinkEnabled(big.id, true);
  const statuses: string[] = [];
  const onT = (list: { id: string; status: string }[]) => {
    const t = list.find((x) => x.id === 'transfer-big0001');
    if (t) statuses.push(t.status);
  };
  server.on('transfers', onT);
  const r = await fetch(`${origin}/s/${big.id}/${big.token}/file?dl=1&c=c2&x=transfer-big0001`);
  const reader = r.body!.getReader();
  let received = (await reader.read()).value!.length; // started, then stall like a slow phone
  await fs.writeFile(file, Buffer.alloc(40 * 1024 * 1024, 2));
  await new Promise((res) => setTimeout(res, 300));
  await manager.idle();
  assert.equal(big.version, 2);
  await assert.rejects(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
    }
  });
  server.off('transfers', onT);
  assert.ok(received < 40 * 1024 * 1024, 'client never got a complete body');
  assert.equal(statuses.at(-1), 'aborted');
});

test('a response closed before writing the body does not count as a completed transfer', async (t) => {
  const fresh = new FileHopServer(manager, path.join(__dirname, '..', '..', 'src', 'server', 'mobile'), 20);
  t.after(() => fresh.close());
  const port = await fresh.listen('127.0.0.1', 0);
  fresh.http.prependOnceListener('request', (_req: IncomingMessage, res: ServerResponse) => {
    res.write = () => {
      res.destroy();
      return false;
    };
  });
  const terminal = new Promise<string>((resolve) => fresh.on('transfers', (list: { status: string }[]) => {
    const status = list[0]?.status;
    if (status && status !== 'active') resolve(status);
  }));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/s/${share.id}/${share.token}/file?x=broken-pipe`));
  assert.equal(await terminal, 'interrupted');
});

test('a browser download URL stays bound to its selected digest on a later range request', async () => {
  const file = path.join(dir, 'browser-version.txt');
  await fs.writeFile(file, 'first');
  const added = await manager.add(file);
  manager.setLinkEnabled(added.id, true);
  const url = `${origin}/s/${added.id}/${added.token}/file`;
  const selected = `${url}?v=${added.version}&h=${added.hash}&dl=1`;
  const initial = await fetch(selected, { headers: { Range: 'bytes=0-1' } });
  assert.equal(initial.status, 206);
  assert.equal(await initial.text(), 'fi');

  await fs.writeFile(file, 'later');
  manager.schedule(added.id, 0);
  await manager.idle();
  const pinned = await fetch(selected, { headers: { Range: 'bytes=2-' } });
  assert.equal(pinned.status, 412);
  const wrongDigest = await fetch(`${url}?v=${added.version}&h=${'0'.repeat(64)}`);
  assert.equal(wrongDigest.status, 412);
  assert.equal(await (await fetch(url)).text(), 'later');
});

test('an empty text share can be previewed and a filename extension cannot break the metadata type', async () => {
  const file = path.join(dir, 'empty.txt');
  await fs.writeFile(file, '');
  const empty = await manager.add(file);
  manager.setLinkEnabled(empty.id, true);
  const url = `${origin}/s/${empty.id}/${empty.token}/file?v=${empty.version}`;
  const result = await fetch(url, { headers: { Range: 'bytes=0-255' } });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), '');

  const unusualPath = path.join(dir, 'unusual.constructor');
  await fs.writeFile(unusualPath, 'example');
  const unusual = await manager.add(unusualPath);
  manager.setLinkEnabled(unusual.id, true);
  const metadata = await fetch(`${origin}/s/${unusual.id}/${unusual.token}/meta`);
  assert.equal(metadata.status, 200);
  assert.equal((await metadata.json() as { mime: string }).mime, 'application/octet-stream');
});

test('browser policy invalidates all routes and the live event stream when the audience narrows', async () => {
  const file = path.join(dir, 'policy.txt');
  await fs.writeFile(file, 'private file');
  const added = await manager.add(file);
  const link = () => `${origin}/s/${added.id}/${added.token}`;
  const notEnabled = link();
  assert.equal((await fetch(notEnabled)).status, 404);
  manager.setAudience(added.id, 'all', []);
  manager.setLinkEnabled(added.id, true);
  const old = link();
  assert.notEqual(old, notEnabled);
  const events = await fetch(old + '/events');
  assert.equal(events.status, 200);
  manager.setAudience(added.id, 'specific', ['a'.repeat(32)]);
  assert.match(await events.text(), /event: expired/);
  for (const route of ['', '/meta', '/events', '/file?v=1']) {
    const response = await fetch(old + route, { headers: { Range: 'bytes=0-', 'If-None-Match': `"${added.hash}"` } });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('etag'), null);
  }
  assert.equal(added.linkEnabled, false);
  manager.setLinkEnabled(added.id, true);
  assert.equal((await fetch(old)).status, 404);
  assert.equal((await fetch(link() + '/file')).status, 200);
});

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Share, Transfer } from '../shared/types';
import { canReadShare, matchesSnapshot, sameStat, type ShareEvent, type ShareManager } from '../main/shares';
import { previewKind } from '../main/mime';

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// Shared files are served from our origin; make sure an inline file can never run script there.
const FILE_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";
const MAX_SSE_CLIENTS = 64;
const TRANSFER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RECENT_TRANSFERS = 30;
const MAX_TRACKED_TRANSFERS = 192;

interface SseClient {
  res: http.ServerResponse;
  shareId: string;
  token: string;
  clientId: string;
}

interface TransferStream {
  res: http.ServerResponse;
  start: number;
  sent: number;
}

interface ActiveTransfer {
  key: string;
  t: Transfer;
  clientId: string;
  legacy: boolean;
  streams: Set<TransferStream>;
  ranges: ByteRange[];
  idle: NodeJS.Timeout | null;
  lastEmit: number;
  lastBytes: number;
  lastTime: number;
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Parses a single-range `Range` header. Returns null to serve the whole file
 * (absent, malformed or multi-range) and 'unsatisfiable' for a 416.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null; // invalid per RFC 9110: ignore
  }
  if (start >= size || size === 0) return 'unsatisfiable';
  return { start, end };
}

function mergeRanges(ranges: ByteRange[]): ByteRange[] {
  const merged: ByteRange[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** Constant-time token check. Both sides are hashed first so lengths always match. */
export function tokenMatches(expected: string, given: string): boolean {
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(given).digest();
  return crypto.timingSafeEqual(a, b);
}

/** "Chrome on Android", "Safari on iPhone", ... */
export function deviceLabel(ua: string | undefined): string {
  if (!ua) return 'Unknown device';
  const os = /iPad/.test(ua)
    ? 'iPad'
    : /iPhone|iPod/.test(ua)
      ? 'iPhone'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Macintosh|Mac OS X/.test(ua)
            ? 'Mac'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  const browser = /SamsungBrowser/.test(ua)
    ? 'Samsung Internet'
    : /EdgA?\/|EdgiOS/.test(ua)
      ? 'Edge'
      : /OPR\/|Opera/.test(ua)
        ? 'Opera'
        : /Firefox|FxiOS/.test(ua)
          ? 'Firefox'
          : /CriOS|Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : /curl\//.test(ua)
                ? 'curl'
                : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Unknown device';
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export class FileHopServer extends EventEmitter {
  readonly http: http.Server;
  private sse = new Set<SseClient>();
  private active = new Map<string, ActiveTransfer>();
  private streams = new Map<http.ServerResponse, { id: string; legacy: boolean; token: string; deviceId?: string }>();
  private recent: ActiveTransfer[] = [];
  private assets: Record<string, { type: string; body: Buffer }>;
  private heartbeat: NodeJS.Timeout;
  private paused = false;

  constructor(private manager: ShareManager, mobileDir: string, private transferGraceMs = 5000) {
    super();
    const read = (f: string) => fs.readFileSync(path.join(mobileDir, f));
    this.assets = {
      page: { type: 'text/html; charset=utf-8', body: read('index.html') },
      '/_/app.css': { type: 'text/css; charset=utf-8', body: read('app.css') },
      '/_/app.js': { type: 'text/javascript; charset=utf-8', body: read('app.js') },
    };
    this.http = http.createServer({ headersTimeout: 5000, requestTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) this.text(res, 500, 'Something went wrong.');
        else res.destroy();
      });
    });
    this.http.keepAliveTimeout = 5_000;
    this.http.maxConnections = 128;
    this.http.setTimeout(30_000, (socket) => socket.destroy());
    manager.on('update', (share: Share, kind: ShareEvent) => this.onShareUpdate(share, kind));
    this.heartbeat = setInterval(() => {
      for (const c of this.sse) c.res.write(': ping\n\n');
    }, 20_000);
  }

  /** Listens on host, trying the next ports if the preferred one is taken. Resolves to the port used. */
  async listen(host: string, port: number, attempts = 20): Promise<number> {
    for (let p = port; p < port + attempts && p <= 65535; p++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            this.http.off('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            this.http.off('error', onError);
            resolve();
          };
          this.http.once('error', onError);
          this.http.once('listening', onListening);
          this.http.listen(p, host);
        });
        return (this.http.address() as { port: number }).port;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port === 0) throw err;
      }
    }
    throw new Error(`No free port between ${port} and ${port + attempts - 1}`);
  }

  /** Stops listening and drops every connection (live downloads and event streams). */
  async stop(): Promise<void> {
    for (const a of this.active.values()) this.finish(a, 'interrupted', true);
    for (const c of this.sse) c.res.end();
    this.sse.clear();
    if (!this.http.listening) return;
    await new Promise<void>((resolve) => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    await this.stop();
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      for (const a of [...this.active.values()]) this.finish(a, 'aborted', true);
      for (const res of this.streams.keys()) res.destroy();
    }
    for (const c of this.sse) {
      const share = this.manager.get(c.shareId);
      if (share) this.send(c, 'meta', this.meta(share));
    }
  }

  describe(share: Share) {
    return { ...this.meta(share), id: share.id };
  }

  transfers(): Transfer[] {
    return [...this.active.values(), ...this.recent].map((a) => a.t);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return this.text(res, 405, 'Method not allowed.');
    }
    const url = new URL(req.url ?? '/', 'http://x');
    const asset = Object.hasOwn(this.assets, url.pathname) ? this.assets[url.pathname] : undefined;
    if (asset) {
      res.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.body.length, 'Cache-Control': 'no-cache' });
      return void res.end(req.method === 'HEAD' ? undefined : asset.body);
    }

    // /s/<id>/<token>[/meta|/file|/events]. The id is only ever a map key, never a path.
    const parts = url.pathname.split('/');
    if (parts[1] !== 's' || parts.length < 4 || parts.length > 5) return this.text(res, 404, 'Not found.');
    const [, , id, token, action = ''] = parts;
    const share = this.manager.get(id);
    const valid = tokenMatches(share?.token ?? 'no-such-share', token) && !!share?.linkEnabled && !share.recovered;

    if (action === '') return this.page(req, res, valid);
    if (!valid) return this.json(res, 404, { error: 'expired' });
    if (action === 'meta') return this.json(res, 200, this.meta(share));
    if (action === 'file') return this.file(req, res, share, url.searchParams, () => share.linkEnabled && share.token === token, token);
    if (action === 'events' && req.method === 'GET') return this.events(req, res, share, token, url.searchParams.get('c') ?? '');
    return this.json(res, 404, { error: 'expired' });
  }

  private page(req: http.IncomingMessage, res: http.ServerResponse, valid: boolean): void {
    const { body } = this.assets.page;
    // Same page either way: it shows "link expired" itself, without revealing anything.
    res.writeHead(valid ? 200 : 404, {
      'Content-Type': this.assets.page.type,
      'Content-Length': body.length,
      'Content-Security-Policy': PAGE_CSP,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  private meta(share: Share) {
    return {
      name: share.name,
      size: share.size,
      mime: share.mime,
      preview: previewKind(share.mime),
      version: share.version,
      hash: share.hash.slice(0, 12),
      sha256: share.hash,
      updatedAt: share.updatedAt,
      status: this.paused ? 'paused' : share.status,
      now: Date.now(), // lets the phone show "updated 2 min ago" despite clock skew
    };
  }

  async file(req: http.IncomingMessage, res: http.ServerResponse, share: Share, q: URLSearchParams, authorized = () => true, legacyToken = share.token, deviceId?: string): Promise<void> {
    if (!authorized()) return this.json(res, 404, { error: 'share-unavailable' });
    if (this.paused || share.status === 'paused') return this.text(res, 403, 'Sharing is paused on the computer.');
    if (share.status === 'missing') return this.text(res, 503, 'The file is not available on the computer right now.', 5);

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(share.path, 'r');
    } catch {
      if (!authorized()) return this.json(res, 404, { error: 'share-unavailable' });
      this.manager.schedule(share.id, 0);
      return this.text(res, 503, 'The file is not available on the computer right now.', 5);
    }
    try {
      const st = await handle.stat();
      // Edited since we last hashed it: our ETag would lie. Ask the client to retry once re-hashed.
      if (res.destroyed) return;
      if (!authorized()) return this.json(res, 404, { error: 'share-unavailable' });
      if (this.manager.get(share.id) !== share || (legacyToken && legacyToken !== share.token)) {
        return this.json(res, 404, { error: 'expired' });
      }
      if (this.paused || share.status !== 'available') return this.text(res, 503, 'The share changed. Try again.', 2);
      if (!matchesSnapshot(share, st)) {
        this.manager.schedule(share.id, 0);
        return this.text(res, 503, 'A new version is being prepared. Try again in a moment.', 2);
      }
      const size = st.size;
      const etag = `"${share.hash}"`;
      const version = share.version;
      const requestedVersion = q.get('v');
      const requestedHash = q.get('h');
      const ifMatch = req.headers['if-match'];
      if ((requestedVersion !== null && requestedVersion !== String(version)) ||
        (requestedHash !== null && requestedHash !== share.hash) ||
        (ifMatch && ifMatch !== '*' && !ifMatch.split(',').some((tag) => tag.trim() === etag))) {
        return this.json(res, 412, { error: 'version-changed' });
      }
      const kind = previewKind(share.mime);
      const headers: http.OutgoingHttpHeaders = {
        'Content-Type': share.mime.startsWith('text/') ? `${share.mime}; charset=utf-8` : share.mime,
        'Content-Disposition': contentDisposition(kind && q.get('dl') !== '1' ? 'inline' : 'attachment', share.name),
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': 'no-store',
      };
      if (share.mime !== 'application/pdf') headers['Content-Security-Policy'] = FILE_CSP;

      if (req.headers['if-none-match'] === etag && !req.headers.range) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
        return void res.end();
      }

      const ifRange = req.headers['if-range'];
      const range = size === 0 || (ifRange && ifRange !== etag) ? null : parseRange(req.headers.range, size);
      if (range === 'unsatisfiable') {
        res.writeHead(416, { 'Content-Range': `bytes */${size}`, ETag: etag });
        return void res.end();
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : size - 1;
      const length = size === 0 ? 0 : end - start + 1;
      headers['Content-Length'] = length;
      if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD') return void res.end();
      const transferId = q.get('x');
      const clientId = deviceId ?? (q.get('c') ?? '').slice(0, 64);
      const stream: TransferStream = { res, start, sent: 0 };
      const tracked = transferId && TRANSFER_ID.test(transferId)
        ? this.startTransfer(transferId, clientId, share, !!legacyToken, stream, req)
        : null;
      if (length === 0) {
        res.end();
        if (tracked) this.endStream(tracked, stream, true);
        return;
      }
      this.streams.set(res, { id: share.id, legacy: !!legacyToken, token: legacyToken, deviceId });

      // Counts bytes for progress, and refuses to complete a body if the file changed while
      // streaming (an in-place rewrite truncates it, which would otherwise look like a short EOF).
      let changed = false;
      const counted = (n: number) => {
        stream.sent += n;
        if (tracked) this.progress(tracked);
      };
      const fail = (cb: (err: Error) => void) => {
        changed = true;
        cb(new Error('file changed during transfer'));
      };
      const guard = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          if (stream.sent + chunk.length < length) {
            counted(chunk.length);
            return cb(null, chunk);
          }
          handle.stat().then((now) => {
            if (!sameStat(now, st) || !authorized()) return fail(cb);
            counted(chunk.length);
            cb(null, chunk);
          }, cb);
        },
        flush(cb) {
          if (stream.sent !== length) return fail(cb);
          cb();
        },
      });
      try {
        await pipeline(handle.createReadStream({ start, end, highWaterMark: 256 * 1024, autoClose: false }), guard, res);
        if (tracked) this.endStream(tracked, stream, true);
      } catch {
        res.destroy();
        if (changed) this.manager.schedule(share.id, 0);
        if (tracked) {
          if (changed || !authorized()) this.finish(tracked, 'aborted', true);
          else this.endStream(tracked, stream, false);
        }
      }
    } finally {
      this.streams.delete(res);
      await handle.close().catch(() => {});
    }
  }

  private startTransfer(
    id: string,
    clientId: string,
    share: Share,
    legacy: boolean,
    stream: TransferStream,
    req: http.IncomingMessage,
  ): ActiveTransfer | null {
    const key = JSON.stringify([share.id, share.version, legacy, clientId, id]);
    const now = Date.now();
    const active = this.active.get(key);
    if (!active && this.active.size >= MAX_TRACKED_TRANSFERS) return null;
    const resumed = this.recent.find((a) => a.key === key && a.t.status === 'interrupted');
    const a: ActiveTransfer = active ?? resumed ?? {
      key,
      t: {
        id, shareId: share.id, version: share.version, device: deviceLabel(req.headers['user-agent']),
        bytes: 0, total: share.size, speed: 0, startedAt: now, status: 'active',
      },
      clientId, legacy, streams: new Set(), ranges: [], idle: null,
      lastEmit: 0, lastBytes: 0, lastTime: now,
    };
    if (a.idle) clearTimeout(a.idle);
    a.idle = null;
    a.t.status = 'active';
    a.streams.add(stream);
    this.active.set(key, a);
    this.recent = this.recent.filter((r) => r.key !== key);
    this.progress(a, true);
    return a;
  }

  private endStream(a: ActiveTransfer, stream: TransferStream, completed: boolean): void {
    if (a.t.status !== 'active' || !a.streams.delete(stream)) return;
    if (completed && stream.sent) {
      a.ranges = mergeRanges([...a.ranges, { start: stream.start, end: stream.start + stream.sent - 1 }]);
      // Never let arbitrary disjoint requests grow the retained progress without bound.
      if (a.ranges.length > 256) a.ranges.length = 256;
    }
    this.progress(a, true);
    if (a.streams.size) return;
    if (a.t.bytes === a.t.total && (a.t.total > 0 || completed)) this.finish(a, 'done');
    else a.idle = setTimeout(() => this.finish(a, 'interrupted'), this.transferGraceMs);
  }

  private progress(a: ActiveTransfer, force = false): void {
    const now = Date.now();
    if (!force && now - a.lastEmit < 250) return;
    const ranges = [...a.ranges];
    for (const stream of a.streams) {
      if (stream.sent) ranges.push({ start: stream.start, end: stream.start + stream.sent - 1 });
    }
    a.t.bytes = mergeRanges(ranges).reduce((sum, range) => sum + range.end - range.start + 1, 0);
    const dt = (now - a.lastTime) / 1000;
    if (dt > 0.2) {
      const inst = (a.t.bytes - a.lastBytes) / dt;
      a.t.speed = a.t.speed ? a.t.speed * 0.6 + inst * 0.4 : inst;
      a.lastBytes = a.t.bytes;
      a.lastTime = now;
    }
    a.lastEmit = now;
    this.emitTransfer(a);
  }

  private finish(a: ActiveTransfer, status: Transfer['status'], destroy = false): void {
    if (a.t.status !== 'active') return;
    a.t.status = status;
    if (a.idle) clearTimeout(a.idle);
    a.idle = null;
    this.active.delete(a.key);
    this.recent = [a, ...this.recent].slice(0, RECENT_TRANSFERS);
    if (destroy) for (const stream of a.streams) stream.res.destroy();
    a.streams.clear();
    a.t.speed = 0;
    this.emitTransfer(a);
  }

  private emitTransfer(a: ActiveTransfer): void {
    this.emit('transfers', this.transfers());
    for (const c of this.sse) {
      if (a.legacy && c.clientId === a.clientId && c.shareId === a.t.shareId) this.send(c, 'transfer', a.t);
    }
  }

  private events(req: http.IncomingMessage, res: http.ServerResponse, share: Share, token: string, clientId: string): void {
    if (this.sse.size >= MAX_SSE_CLIENTS) return this.text(res, 503, 'Too many connections.', 10);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    const client: SseClient = { res, shareId: share.id, token, clientId };
    this.sse.add(client);
    res.on('close', () => this.sse.delete(client));
    res.write('retry: 3000\n\n');
    this.send(client, 'meta', this.meta(share));
    // Let a reconnecting page catch up on its latest transfer.
    const last = [...this.active.values(), ...this.recent].find((a) => a.legacy && a.t.shareId === share.id && a.clientId === clientId);
    if (last) this.send(client, 'transfer', last.t);
  }

  private onShareUpdate(share: Share, kind: ShareEvent): void {
    const revoked = kind === 'token' || kind === 'removed' || !share.linkEnabled;
    // Stop any download that would now be stale, revoked, paused or missing.
    if (kind !== 'meta' && kind !== 'added') {
      for (const a of [...this.active.values()]) {
        if (a.t.shareId !== share.id) continue;
        if (kind === 'removed' || (a.legacy && revoked) ||
          (kind === 'audience' && !a.legacy && !canReadShare(share, a.clientId)) || share.status !== 'available' || a.t.version !== share.version) this.finish(a, 'aborted', true);
      }
    }
    if (kind === 'removed' || kind === 'version' || (kind === 'status' && share.status !== 'available') || kind === 'token' || kind === 'audience') {
      for (const [res, stream] of this.streams) {
        if (stream.id !== share.id) continue;
        if (kind === 'audience') {
          if (stream.legacy ? !share.linkEnabled || stream.token !== share.token :
            !stream.deviceId || !canReadShare(share, stream.deviceId)) res.destroy();
        } else if (kind !== 'token' || stream.legacy) res.destroy();
      }
    }
    for (const c of [...this.sse]) {
      if (c.shareId !== share.id) continue;
      if (revoked || c.token !== share.token) {
        this.send(c, 'expired', {});
        c.res.end();
        this.sse.delete(c);
      } else {
        this.send(c, 'meta', this.meta(share));
      }
    }
  }

  private send(c: SseClient, event: string, data: unknown): void {
    c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
    });
    res.end(text);
  }

  private text(res: http.ServerResponse, status: number, message: string, retryAfter?: number): void {
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(message),
      'Cache-Control': 'no-store',
    };
    if (retryAfter) headers['Retry-After'] = retryAfter;
    res.writeHead(status, headers);
    res.end(message);
  }
}

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingDownload } from '../shared/types';
import { DEVICE_ID } from './peer-protocol';
import type { DesktopPeers } from './peers';
import { PeerError } from './peer-transport';
import { expectVersion, explainPeerError, fileVersion, remoteFile, streamError } from './remote-files';
import { sameStat } from './shares';
import type { DesktopStore } from './store';

const ACTIVE = new Set(['queued', 'downloading', 'verifying', 'publishing']);
const RESTARTABLE = new Set(['paused', 'interrupted', 'failed']);
const MAX_CONCURRENT = 2;
const STAGING_DIR = '.filehop-partials';

export function safeDownloadName(input: string): string {
  const clean = input.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim().replace(/[ .]+$/, '') || 'FileHop download';
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(clean);
  const ext = path.extname(clean);
  // Keep common extensions when truncating, and bound both UTF-8 and UTF-16 filename length.
  const extension = Buffer.byteLength(ext) <= 20 ? ext : '';
  const start = extension ? clean.slice(0, -extension.length) : clean;
  let name = reserved ? '_' : '';
  for (const character of start) {
    if (Buffer.byteLength(name + character + extension) > 140) break;
    name += character;
  }
  return (name.replace(/[ .]+$/, '') || 'FileHop download') + extension;
}

function stagePath(entry: IncomingDownload): string {
  if (!DEVICE_ID.test(entry.id) || !path.isAbsolute(entry.directory)) throw new Error('Invalid local download record.');
  return path.join(entry.directory, STAGING_DIR, entry.id + '.part');
}

function ownedOutput(entry: IncomingDownload): string | null {
  return entry.output && path.dirname(entry.output) === entry.directory ? entry.output : null;
}

function errno(error: unknown, code: string): boolean { return (error as NodeJS.ErrnoException).code === code; }

async function statPart(file: string): Promise<fs.Stats | null> {
  try {
    const info = await fsp.lstat(file);
    if (!info.isFile()) throw new Error('The partial download is not a regular file.');
    return info;
  } catch (err) {
    if (errno(err, 'ENOENT')) return null;
    throw err;
  }
}

async function matchesFile(handle: fsp.FileHandle, entry: IncomingDownload, signal?: AbortSignal): Promise<boolean> {
  const before = await handle.stat();
  if (!before.isFile() || before.size !== entry.size) return false;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  while (offset < entry.size) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, entry.size - offset), offset);
    if (bytesRead === 0) return false;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return sameStat(before, await handle.stat()) && hash.digest('hex') === entry.sha256;
}

function downloadError(err: unknown): string {
  if (errno(err, 'ENOSPC')) return 'There is insufficient space in the download folder.';
  if (errno(err, 'EACCES') || errno(err, 'EPERM') || errno(err, 'EROFS')) return 'FileHop cannot write to this download folder.';
  if (errno(err, 'ENOENT') || errno(err, 'ENOTDIR')) return 'The download folder is unavailable.';
  if (errno(err, 'EXDEV') || errno(err, 'ENOTSUP') || errno(err, 'EOPNOTSUPP')) return 'Choose a download folder on a drive that supports hard links.';
  return explainPeerError(err);
}

interface Job {
  stop: AbortController;
  done: Promise<void>;
}

export class Downloads extends EventEmitter {
  private readonly entries = new Map<string, IncomingDownload>();
  private readonly jobs = new Map<string, Job>();
  private closing = false;

  constructor(
    private readonly store: DesktopStore,
    private readonly peers: () => DesktopPeers | null,
    private readonly directory: () => string,
    private readonly logFailure: (error: unknown) => void,
  ) {
    super();
    for (const entry of store.downloads()) this.entries.set(entry.id, entry);
  }

  list(): IncomingDownload[] {
    return [...this.entries.values()].sort((a, b) => b.startedAt - a.startedAt).map((entry) => ({ ...entry }));
  }

  async recover(): Promise<void> {
    for (const entry of this.entries.values()) {
      if (this.closing) return;
      try {
        if (entry.status === 'publishing' && await this.recoverPublished(entry)) continue;
        if (entry.status === 'complete' || entry.status === 'cancelled') {
          await this.cleanPart(entry);
          continue;
        }
        if (!ACTIVE.has(entry.status) && !RESTARTABLE.has(entry.status)) continue;
        const part = await statPart(stagePath(entry));
        const bytes = Math.min(part?.size ?? 0, entry.size);
        if (ACTIVE.has(entry.status)) this.save(entry, { status: 'interrupted', bytes, output: null,
          error: 'FileHop closed before this download finished. Resume to continue.' });
        else if (entry.bytes !== bytes) this.save(entry, { bytes });
      } catch (err) {
        this.save(entry, { status: 'failed', error: downloadError(err) });
      }
    }
  }

  private async recoverPublished(entry: IncomingDownload): Promise<boolean> {
    const output = ownedOutput(entry);
    if (!output) return false;
    const part = stagePath(entry);
    const [working, published] = await Promise.all([statPart(part), statPart(output)]);
    if (!working || !published || working.dev !== published.dev || working.ino !== published.ino) return false;
    const open = await fsp.open(output, 'r');
    try {
      if (!await matchesFile(open, entry)) return false;
    } finally { await open.close(); }
    this.save(entry, { status: 'complete', bytes: entry.size, completedAt: Date.now(), error: null });
    await this.cleanPart(entry);
    return true;
  }

  async start(peerId: string, input: unknown): Promise<string> {
    if (this.closing) throw new Error('FileHop is closing.');
    const expected = fileVersion(input);
    const peers = this.requirePeers();
    const remote = await peers.connect(peerId);
    const device = peers.registry.outbound(peerId);
    if (!device?.remote || device.remote.credential !== remote.credential) throw new Error('This computer is no longer paired.');
    const file = remoteFile((await peers.json(remote, `/v1/shares/${expected.id}`)).body);
    expectVersion(file, expected);
    const destination = this.directory();
    await fsp.mkdir(destination, { recursive: true });
    const directory = await fsp.realpath(destination);
    if (this.closing || peers.registry.outbound(peerId)?.remote?.credential !== remote.credential) {
      throw new Error('The download could not start because the connection closed.');
    }
    const existing = this.list().find((entry) => entry.peerId === peerId && entry.shareId === file.id &&
      entry.sha256 === file.sha256 && entry.version === file.version && entry.directory === directory &&
      (ACTIVE.has(entry.status) || RESTARTABLE.has(entry.status)));
    if (existing) return existing.id;
    const entry: IncomingDownload = {
      id: randomBytes(16).toString('hex'), peerId, peerName: device.name, shareId: file.id,
      name: file.name, size: file.size, version: file.version, sha256: file.sha256, directory, output: null,
      status: 'queued', bytes: 0, speed: 0, error: null, startedAt: Date.now(), completedAt: null,
    };
    this.store.saveDownload(entry);
    this.entries.set(entry.id, entry);
    this.emit('change');
    this.pump();
    return entry.id;
  }

  async action(id: string, action: 'pause' | 'resume' | 'cancel' | 'forget'): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Unknown download.');
    if (this.closing) throw new Error('FileHop is closing.');
    const job = this.jobs.get(id);
    if (entry.status === 'publishing') throw new Error('FileHop is finishing this download.');
    if (action === 'resume' && RESTARTABLE.has(entry.status)) {
      this.save(entry, { status: 'queued', error: null });
      this.pump();
    } else if (action === 'pause' && (ACTIVE.has(entry.status) || entry.status === 'interrupted')) {
      this.save(entry, { status: 'paused', speed: 0, error: null });
      job?.stop.abort();
    } else if (action === 'cancel' && (ACTIVE.has(entry.status) || RESTARTABLE.has(entry.status))) {
      this.save(entry, { status: 'cancelled', bytes: 0, speed: 0, output: null, error: null });
      job?.stop.abort();
      await job?.done;
      await this.cleanPart(entry);
    } else if (action === 'forget' && (entry.status === 'complete' || entry.status === 'missing' || entry.status === 'cancelled')) {
      await job?.done;
      await this.cleanPart(entry);
      this.store.deleteDownload(id);
      this.entries.delete(id);
      this.emit('change');
    }
  }

  async completedPath(id: string): Promise<string> {
    const entry = this.entries.get(id);
    if (!entry || (entry.status !== 'complete' && entry.status !== 'missing')) throw new Error('This download has not finished.');
    const output = ownedOutput(entry);
    if (!output || (await statPart(output))?.size !== entry.size) {
      this.save(entry, { status: 'missing', error: 'The downloaded file was moved, changed, or removed.' });
      throw new Error('The downloaded file was moved, changed, or removed.');
    }
    if (entry.status === 'missing') this.save(entry, { status: 'complete', error: null });
    return output;
  }

  disconnected(id: string): void {
    for (const entry of this.entries.values()) {
      if (entry.peerId !== id || !ACTIVE.has(entry.status) || entry.status === 'publishing') continue;
      this.jobs.get(entry.id)?.stop.abort();
      this.save(entry, { status: 'interrupted', speed: 0, error: 'This computer is no longer paired.' });
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const [id, job] of this.jobs) {
      if (this.entries.get(id)?.status !== 'publishing') job.stop.abort();
    }
    await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
  }

  private requirePeers(): DesktopPeers {
    const peers = this.peers();
    if (!peers) throw new Error('Device credentials are unavailable.');
    return peers;
  }

  private save(entry: IncomingDownload, change: Partial<IncomingDownload>): void {
    this.store.saveDownload({ ...entry, ...change });
    Object.assign(entry, change);
    this.emit('change');
  }

  private pump(): void {
    if (this.closing) return;
    for (const entry of [...this.entries.values()].reverse()) {
      if (this.jobs.size >= MAX_CONCURRENT) return;
      if (entry.status !== 'queued' || this.jobs.has(entry.id)) continue;
      const stop = new AbortController();
      const done = this.run(entry, stop.signal).catch((err: unknown) => {
        // A failed SQLite write leaves the last durable state for recovery on the next start.
        entry.status = 'failed';
        entry.error = downloadError(err);
        entry.speed = 0;
        this.emit('change');
        this.logFailure(err);
      }).finally(() => { this.jobs.delete(entry.id); this.pump(); });
      this.jobs.set(entry.id, { stop, done });
    }
  }

  private async run(entry: IncomingDownload, signal: AbortSignal): Promise<void> {
    const stage = stagePath(entry);
    try {
      this.save(entry, { status: 'downloading', speed: 0, error: null });
      const peers = this.requirePeers();
      const remote = await peers.connect(entry.peerId);
      signal.throwIfAborted();
      const route = `/v1/shares/${entry.shareId}`;
      const metadata = remoteFile((await peers.json(remote, route, signal)).body);
      expectVersion(metadata, { id: entry.shareId, version: entry.version, sha256: entry.sha256 });
      await fsp.mkdir(path.dirname(stage), { recursive: true, mode: 0o700 });
      if (!(await fsp.lstat(path.dirname(stage))).isDirectory()) throw new Error('The partial downloads folder has changed.');
      const info = await statPart(stage);
      const handle = await fsp.open(stage, info ? 'r+' : 'wx+', 0o600);
      try {
        const before = await handle.stat();
        if (info && !sameStat(before, info)) throw new Error('The partial download changed on disk.');
        const offset = before.size <= entry.size ? before.size : 0;
        if (before.size > entry.size) await handle.truncate(0);
        this.save(entry, { bytes: offset });
        signal.throwIfAborted();
        if (offset < entry.size) {
          const { response } = await peers.stream(remote, `${route}/file?v=${entry.version}&x=${entry.id}&dl=1`, {
            'Accept-Encoding': 'identity', 'If-Match': `"${entry.sha256}"`,
            ...(offset ? { Range: `bytes=${offset}-`, 'If-Range': `"${entry.sha256}"` } : {}),
          }, signal);
          if (response.statusCode !== (offset ? 206 : 200)) throw streamError(response);
          if (response.headers.etag !== `"${entry.sha256}"` || response.headers['content-length'] !== String(entry.size - offset) ||
            (offset && response.headers['content-range'] !== `bytes ${offset}-${entry.size - 1}/${entry.size}`) ||
            (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
            response.destroy();
            throw new Error('The transfer response did not match the selected version and range.');
          }
          let total = offset;
          let lastBytes = offset;
          let last = Date.now();
          const progress = new Transform({
            transform: (chunk: Buffer, _encoding, callback) => {
              total += chunk.length;
              if (total > entry.size) return callback(new Error('The computer sent more bytes than expected.'));
              const now = Date.now();
              if (now - last >= 400) {
                entry.bytes = total;
                entry.speed = (total - lastBytes) * 1000 / (now - last);
                last = now;
                lastBytes = total;
                this.emit('change');
              }
              callback(null, chunk);
            },
          });
          await pipeline(response, progress, handle.createWriteStream({ start: offset, flush: true }), { signal });
        } else {
          await handle.sync();
        }
      } finally {
        await handle.close().catch(() => {});
      }
      signal.throwIfAborted();
      this.save(entry, { status: 'verifying', bytes: entry.size, speed: 0 });
      const verification = await fsp.open(stage, 'r');
      try {
        if (!await matchesFile(verification, entry, signal)) throw new PeerError(0, 'integrity');
      } finally {
        await verification.close();
      }
      signal.throwIfAborted();
      await this.publish(entry, stage);
    } catch (err) {
      if (signal.aborted && !this.closing) return;
      if (entry.status === 'publishing') {
        if (await this.recoverPublished(entry).catch(() => false)) return;
      }
      const integrity = err instanceof PeerError && err.code === 'integrity';
      if (integrity) await this.cleanPart(entry);
      const bytes = Math.min((await statPart(stage).catch(() => null))?.size ?? 0, entry.size);
      this.save(entry, { status: signal.aborted || errno(err, 'ECONNRESET') || errno(err, 'ERR_STREAM_PREMATURE_CLOSE') ? 'interrupted' : 'failed',
        bytes, speed: 0, output: null, error: integrity ? 'The downloaded file failed its SHA-256 check. Retry to download a fresh copy.' :
          this.closing ? 'FileHop closed before this download finished. Resume to continue.' : downloadError(err) });
    }
  }

  private async publish(entry: IncomingDownload, stage: string): Promise<void> {
    const file = safeDownloadName(entry.name);
    const ext = path.extname(file);
    const base = file.slice(0, file.length - ext.length);
    for (let copy = 1; copy <= 1000; copy++) {
      const name = copy === 1 ? file : `${base} (${copy})${ext}`;
      const output = path.join(entry.directory, name);
      this.save(entry, { status: 'publishing', output });
      try {
        await fsp.link(stage, output);
      } catch (err) {
        if (errno(err, 'EEXIST')) continue;
        throw err;
      }
      this.save(entry, { status: 'complete', bytes: entry.size, completedAt: Date.now(), error: null });
      await this.cleanPart(entry);
      return;
    }
    throw new Error('FileHop could not find an unused filename in the download folder.');
  }

  private async cleanPart(entry: IncomingDownload): Promise<void> {
    const stage = stagePath(entry);
    try {
      if ((await fsp.lstat(path.dirname(stage))).isDirectory()) await fsp.unlink(stage);
    } catch (err) { if (!errno(err, 'ENOENT')) this.logFailure(err); }
  }
}

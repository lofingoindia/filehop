import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Share } from '../shared/types';
import { mimeFor } from './mime';

const HISTORY_LIMIT = 10;
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

export type ShareEvent = 'version' | 'status' | 'token' | 'removed' | 'added' | 'meta';

export interface ShareManagerOptions {
  debounceMs?: number;
  stableIntervalMs?: number;
  /** Safety-net stat sweep for events fs.watch can miss (network drives, sleep/resume). 0 disables. */
  sweepMs?: number;
}

function newId(): string {
  return crypto.randomBytes(9).toString('base64url');
}

function newToken(): string {
  return crypto.randomBytes(24).toString('base64url'); // 192 bits
}

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function statFile(file: string): Promise<fs.Stats | null> {
  try {
    const st = await fsp.stat(file);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

const sameStat = (a: fs.Stats, b: fs.Stats) => a.size === b.size && a.mtimeMs === b.mtimeMs;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const key = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

interface CheckState {
  timer: NodeJS.Timeout | null;
  running: boolean;
  again: boolean;
}

/**
 * Owns all shares: content hashing, version bumps and file watching.
 * Emits 'update' (share: Share, kind: ShareEvent) and 'persist' on every durable change.
 */
export class ShareManager extends EventEmitter {
  private shares = new Map<string, Share>();
  private checks = new Map<string, CheckState>();
  private watchers = new Map<string, fs.FSWatcher>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private debounceMs: number;
  private stableIntervalMs: number;

  constructor(opts: ShareManagerOptions = {}) {
    super();
    this.debounceMs = opts.debounceMs ?? 700;
    this.stableIntervalMs = opts.stableIntervalMs ?? 250;
    const sweepMs = opts.sweepMs ?? 10_000;
    if (sweepMs > 0) this.sweepTimer = setInterval(() => void this.sweep(), sweepMs);
  }

  /** Restores persisted shares and re-hashes each one, so edits made while closed become new versions. */
  load(shares: Share[]): void {
    for (const s of shares) {
      this.shares.set(s.id, s);
      this.watchDir(path.dirname(s.path));
      this.schedule(s.id, 0);
    }
  }

  list(): Share[] {
    return [...this.shares.values()];
  }

  get(id: string): Share | undefined {
    return this.shares.get(id);
  }

  /** Adds a file, or returns the existing share for that path. */
  async add(filePath: string): Promise<Share> {
    const abs = path.resolve(filePath);
    const existing = this.list().find((s) => key(s.path) === key(abs));
    if (existing) return existing;
    const st = await statFile(abs);
    if (!st) throw new Error('Not a readable file');
    const hash = await hashFile(abs);
    const after = (await statFile(abs)) ?? st;
    const now = Date.now();
    const share: Share = {
      id: newId(),
      token: newToken(),
      path: abs,
      name: path.basename(abs),
      size: after.size,
      mime: mimeFor(abs),
      version: 1,
      hash,
      updatedAt: now,
      status: 'available',
      history: [{ version: 1, hash, size: after.size, time: now }],
      statSize: after.size,
      statMtimeMs: after.mtimeMs,
    };
    this.shares.set(share.id, share);
    this.watchDir(path.dirname(abs));
    // The file may have changed between the two stats; a normal check settles it.
    if (!sameStat(st, after)) this.schedule(share.id);
    this.changed(share, 'added');
    return share;
  }

  remove(id: string): void {
    const share = this.shares.get(id);
    if (!share) return;
    this.shares.delete(id);
    const c = this.checks.get(id);
    if (c?.timer) clearTimeout(c.timer);
    this.checks.delete(id);
    const dir = path.dirname(share.path);
    if (!this.list().some((s) => key(path.dirname(s.path)) === key(dir))) this.unwatchDir(dir);
    this.changed(share, 'removed');
  }

  setPaused(id: string, paused: boolean): void {
    const share = this.shares.get(id);
    if (!share || (share.status === 'paused') === paused) return;
    if (paused) {
      share.status = 'paused';
      this.changed(share, 'status');
    } else {
      // Status is settled by a fresh check: available or missing.
      share.status = 'available';
      this.changed(share, 'status');
      this.schedule(id, 0);
    }
  }

  regenerateToken(id: string): void {
    const share = this.shares.get(id);
    if (!share) return;
    share.token = newToken();
    this.changed(share, 'token');
  }

  /** Debounced content check for one share. */
  schedule(id: string, delay = this.debounceMs): void {
    if (this.closed || !this.shares.has(id)) return;
    let c = this.checks.get(id);
    if (!c) this.checks.set(id, (c = { timer: null, running: false, again: false }));
    if (c.running) {
      c.again = true;
      return;
    }
    if (c.timer) clearTimeout(c.timer);
    c.timer = setTimeout(() => void this.runCheck(id), delay);
  }

  /** Resolves once no checks are pending or running (used by tests). */
  async idle(): Promise<void> {
    while ([...this.checks.values()].some((c) => c.timer || c.running)) await sleep(20);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const c of this.checks.values()) if (c.timer) clearTimeout(c.timer);
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    while ([...this.checks.values()].some((c) => c.running)) await sleep(20);
  }

  private async runCheck(id: string): Promise<void> {
    const c = this.checks.get(id);
    const share = this.shares.get(id);
    if (!c || !share) return;
    c.timer = null;
    c.running = true;
    c.again = false;
    try {
      await this.check(share);
    } catch {
      // Unreadable right now (locked, permissions); try again shortly.
      c.again = true;
    } finally {
      c.running = false;
    }
    if (c.again && this.shares.get(id) === share) this.schedule(id);
  }

  private async check(share: Share): Promise<void> {
    // Wait until size and mtime hold still across two looks, so a file mid-write is never hashed.
    let prev = await statFile(share.path);
    while (prev) {
      await sleep(this.stableIntervalMs);
      const cur = await statFile(share.path);
      if (cur && sameStat(prev, cur)) break;
      prev = cur;
    }
    if (this.shares.get(share.id) !== share) return;
    if (!prev) {
      if (share.status === 'available') {
        share.status = 'missing';
        this.changed(share, 'status');
      }
      return;
    }
    const hash = await hashFile(share.path);
    const after = await statFile(share.path);
    if (this.shares.get(share.id) !== share) return;
    if (!after || !sameStat(prev, after)) {
      this.checks.get(share.id)!.again = true; // changed while hashing
      return;
    }
    const wasMissing = share.status === 'missing';
    const statChanged = share.statSize !== after.size || share.statMtimeMs !== after.mtimeMs;
    share.statSize = after.size;
    share.statMtimeMs = after.mtimeMs;
    if (wasMissing) share.status = 'available';
    if (hash !== share.hash) {
      const now = Date.now();
      share.version += 1;
      share.hash = hash;
      share.size = after.size;
      share.updatedAt = now;
      share.history = [{ version: share.version, hash, size: after.size, time: now }, ...share.history].slice(0, HISTORY_LIMIT);
      this.changed(share, 'version');
    } else if (wasMissing) {
      this.changed(share, 'status');
    } else if (statChanged) {
      this.changed(share, 'meta'); // touched but identical: no new version
    }
  }

  private changed(share: Share, kind: ShareEvent): void {
    this.emit('update', share, kind);
    this.emit('persist');
  }

  /** Watches a directory, not the file: atomic saves replace the file and would orphan a file watcher. */
  private watchDir(dir: string): void {
    const k = key(dir);
    if (this.closed || this.watchers.has(k)) return;
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        const name = filename ? key(path.basename(filename.toString())) : null;
        for (const s of this.list()) {
          if (key(path.dirname(s.path)) !== k) continue;
          if (name === null || key(path.basename(s.path)) === name) this.schedule(s.id);
        }
      });
    } catch {
      // Directory is gone or unreadable. The sweep marks shares missing and retries the watch.
      return;
    }
    watcher.on('error', () => this.unwatchDir(dir));
    this.watchers.set(k, watcher);
  }

  private unwatchDir(dir: string): void {
    const k = key(dir);
    this.watchers.get(k)?.close();
    this.watchers.delete(k);
  }

  private async sweep(): Promise<void> {
    for (const s of this.list()) {
      this.watchDir(path.dirname(s.path)); // re-arm watchers whose directory came back
      const c = this.checks.get(s.id);
      if (c?.timer || c?.running) continue;
      const st = await statFile(s.path);
      const present = s.status !== 'missing';
      if (!st ? present : !present || st.size !== s.statSize || st.mtimeMs !== s.statMtimeMs) this.schedule(s.id, 0);
    }
  }
}

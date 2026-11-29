import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { Settings, Share, VersionEntry } from '../shared/types';
import { newShareToken } from './shares';

export interface StoredData {
  settings: Settings;
  shares: Share[];
}

export const DEFAULT_SETTINGS: Settings = { port: 8765, interfaceName: null, autoStart: true, sharingPaused: false };
const SCHEMA = 1;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[\w-]{12}$/;
const TOKEN = /^[\w-]{32}$/;

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function integer(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function readShare(input: unknown): Share | null {
  const s = object(input);
  if (!s || typeof s.id !== 'string' || !ID.test(s.id) || typeof s.token !== 'string' || !TOKEN.test(s.token) ||
    typeof s.path !== 'string' || !path.isAbsolute(s.path) || s.path.includes('\0')) return null;
  // Keep the original link even if derived metadata needs to be rebuilt.
  const version = integer(s.version, 1) ? s.version : 1;
  const hash = typeof s.hash === 'string' && HASH.test(s.hash) ? s.hash : '';
  const size = integer(s.size) ? s.size : 0;
  const updatedAt = integer(s.updatedAt) ? s.updatedAt : Date.now();
  const history: VersionEntry[] = [];
  if (Array.isArray(s.history)) {
    for (const entry of s.history.slice(0, 10)) {
      const h = object(entry);
      if (h && integer(h.version, 1) && typeof h.hash === 'string' && HASH.test(h.hash) && integer(h.size) && integer(h.time)) {
        history.push({ version: h.version, hash: h.hash, size: h.size, time: h.time });
      }
    }
  }
  return {
    id: s.id, token: s.token, path: s.path,
    name: path.basename(s.path), mime: 'application/octet-stream',
    version, hash, size, updatedAt, history,
    status: s.recovered === true || s.status === 'paused' ? 'paused' : 'missing',
    ...(s.recovered === true ? { recovered: true } : {}),
    statSize: -1, statMtimeMs: -1,
  };
}

function decode(text: string): { data: StoredData; damaged: boolean } | null {
  let raw: Record<string, unknown> | null;
  try { raw = object(JSON.parse(text)); } catch { return null; }
  if (!raw || !Array.isArray(raw.shares)) return null;
  if (raw.schema !== undefined && raw.schema !== SCHEMA) throw new Error('Unsupported FileHop storage version.');
  const input = object(raw.settings);
  const settings = { ...DEFAULT_SETTINGS };
  if (integer(input?.port, 1024) && input.port <= 65535) settings.port = input.port;
  if (typeof input?.interfaceName === 'string' && input.interfaceName.length <= 256) settings.interfaceName = input.interfaceName;
  if (typeof input?.autoStart === 'boolean') settings.autoStart = input.autoStart;
  if (typeof input?.sharingPaused === 'boolean') settings.sharingPaused = input.sharingPaused;
  const shares = new Map<string, Share>();
  for (const item of raw.shares) {
    const share = readShare(item);
    if (share && !shares.has(share.id)) shares.set(share.id, share);
  }
  return { data: { settings, shares: [...shares.values()] }, damaged: shares.size !== raw.shares.length };
}

function read(file: string): string | null {
  try {
    return fsSync.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function loadData(file: string): StoredData {
  for (const candidate of [file, file + '.tmp', file + '.bak']) {
    const text = read(candidate);
    const stored = text === null ? null : decode(text);
    if (!stored) continue;
    if (candidate === file) return stored.data;
    return {
      ...stored.data,
      // Fallback data may contain shares and credentials removed from the primary.
      shares: stored.data.shares.map((share) => ({ ...share, recovered: true, status: 'paused', token: newShareToken() })),
    };
  }
  return { settings: { ...DEFAULT_SETTINGS }, shares: [] };
}

/** Snapshots are serialized at save time. A failed write leaves the newest snapshot queued. */
export class JsonStore {
  private pending: string | null = null;
  private writing: Promise<void> | null = null;

  constructor(private file: string) {}

  save(data: StoredData): Promise<void> {
    this.pending = JSON.stringify({ schema: SCHEMA, ...data }, null, 2);
    return this.flush();
  }

  flush(): Promise<void> {
    if (!this.writing && this.pending !== null) this.writing = Promise.resolve().then(() => this.drain());
    return this.writing ?? Promise.resolve();
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending !== null) {
        const latest = this.pending;
        this.pending = null;
        try {
          const previous = read(this.file);
          if (previous !== null) {
            const decoded = decode(previous);
            if (!decoded || decoded.damaged) {
              const recovery = this.file + '.recovery-' + Date.now();
              await writeAtomic(recovery, previous);
            } else {
              await writeAtomic(this.file + '.bak', previous);
            }
          }
          await writeAtomic(this.file, latest);
        } catch (err) {
          this.pending ??= latest;
          throw err;
        }
      }
    } finally {
      this.writing = null;
    }
  }
}

export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  const handle = await fs.open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

import fsSync from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import path from 'node:path';
import type { Device } from './devices';
import type { IncomingDownload, Settings, Share, ThemePreference, VersionEntry } from '../shared/types';
import { newShareToken } from './shares';

export interface StoredData {
  settings: Settings;
  shares: Share[];
}

export const DEFAULT_SETTINGS: Settings = { port: 8765, interfaceName: null, autoStart: true, sharingPaused: false, theme: 'system' };
const SCHEMA = 1;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[\w-]{12}$/;
const TOKEN = /^[\w-]{32}$/;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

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
    id: s.id, token: s.token, path: s.path, audience: 'only', recipients: [], linkEnabled: s.recovered !== true,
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
  if (isThemePreference(input?.theme)) settings.theme = input.theme;
  const shares = new Map<string, Share>();
  const seen = new Set<string>();
  for (const item of raw.shares) {
    const share = readShare(item);
    if (share && !seen.has(share.id)) shares.set(share.id, share);
    else if (share) shares.delete(share.id);
    if (share) seen.add(share.id);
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
      shares: stored.data.shares.map((share) => ({ ...share, recovered: true, status: 'paused', linkEnabled: false, token: newShareToken() })),
    };
  }
  return { settings: { ...DEFAULT_SETTINGS }, shares: [] };
}

type Row = Record<string, SQLOutputValue>;

export interface PairingState {
  schema: 1;
  identity: { id: string; key: string; cert: string };
  devices: Device[];
}

export interface PairingStore {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
  finishMigration?(state: PairingState): Promise<void>;
}

const APPLICATION_ID = 0x46484f50;
const DATABASE_VERSION = 5;

export interface ProfileProtection {
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

function archiveLegacy(files: string[], protection?: ProfileProtection): void {
  for (const file of files) {
    const archive = file + '.pre-sqlite-' + randomUUID();
    try {
      if (!protection) {
        fsSync.renameSync(file, archive);
        continue;
      }
      const source = read(file);
      if (source === null) continue;
      const cipher = protection.encrypt(source);
      const descriptor = fsSync.openSync(archive, 'wx', 0o600);
      try {
        fsSync.writeFileSync(descriptor, cipher);
        fsSync.fsyncSync(descriptor);
      } finally { fsSync.closeSync(descriptor); }
      fsSync.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

export class DesktopStore {
  private readonly db: DatabaseSync;
  private readonly tokens = new Map<string, { token: string; cipher: Buffer }>();

  constructor(file: string, legacyFile: string, private readonly protection: ProfileProtection) {
    const marker = file + '.initialized';
    if (!fsSync.existsSync(file) && fsSync.existsSync(marker)) throw new Error('The FileHop database is missing.');
    this.db = new DatabaseSync(file, { timeout: 1000, enableForeignKeyConstraints: true });
    try {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
      const application = this.db.prepare('PRAGMA application_id').get()!.application_id;
      if ((application !== APPLICATION_ID && (application !== 0 || version !== 0)) ||
        typeof version !== 'number' || version < 0 || version > DATABASE_VERSION) {
        throw new Error('Unsupported FileHop database.');
      }
      this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const legacy = version === 0 ? loadData(legacyFile) : undefined;
      if (legacy) this.initialize(legacy);
      if (version < 2) this.migrateAccess();
      if (version < 3) this.transaction(() => this.db.exec(`
        ALTER TABLE devices ADD COLUMN platform TEXT NOT NULL DEFAULT 'Android' CHECK (platform IN ('Android', 'Windows'));
        ALTER TABLE devices ADD COLUMN remote_cipher BLOB;
        PRAGMA user_version=3;
      `));
      if (version < 4) this.transaction(() => this.db.exec(`
        ALTER TABLE settings ADD COLUMN download_directory TEXT;
        CREATE TABLE incoming_downloads (
          id TEXT PRIMARY KEY, peer_id TEXT NOT NULL, peer_name TEXT NOT NULL, share_id TEXT NOT NULL,
          name TEXT NOT NULL, size INTEGER NOT NULL CHECK (size >= 0), version INTEGER NOT NULL CHECK (version > 0),
          sha256 TEXT NOT NULL, directory TEXT NOT NULL, output TEXT,
          status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'verifying', 'publishing',
            'interrupted', 'paused', 'failed', 'complete', 'missing', 'cancelled')),
          bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND size), error TEXT,
          started_at INTEGER NOT NULL, completed_at INTEGER
        ) STRICT;
        PRAGMA user_version=4;
      `));
      if (version < 5) this.transaction(() => {
        this.db.exec(`
          ALTER TABLE settings ADD COLUMN theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark'));
          PRAGMA user_version=5;
        `);
        if (!fsSync.existsSync(marker)) {
          const theme = (legacy ?? loadData(legacyFile)).settings.theme;
          this.db.prepare('UPDATE settings SET theme=? WHERE singleton=1').run(theme);
        }
      });
      archiveLegacy([legacyFile, legacyFile + '.tmp', legacyFile + '.bak'], this.protection);
      if (!fsSync.existsSync(marker)) {
        const descriptor = fsSync.openSync(marker, 'wx', 0o600);
        try { fsSync.fsyncSync(descriptor); } finally { fsSync.closeSync(descriptor); }
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private initialize(data: StoredData): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE settings (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          port INTEGER NOT NULL CHECK (port BETWEEN 1024 AND 65535),
          interface_name TEXT, auto_start INTEGER NOT NULL CHECK (auto_start IN (0, 1)),
          sharing_paused INTEGER NOT NULL CHECK (sharing_paused IN (0, 1))
        ) STRICT;
        CREATE TABLE shares (
          id TEXT PRIMARY KEY, token BLOB NOT NULL, path TEXT NOT NULL,
          version INTEGER NOT NULL CHECK (version >= 1), hash TEXT NOT NULL,
          size INTEGER NOT NULL CHECK (size >= 0), updated_at INTEGER NOT NULL,
          paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
          recovered INTEGER NOT NULL CHECK (recovered IN (0, 1))
        ) STRICT;
        CREATE TABLE share_versions (
          share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
          version INTEGER NOT NULL CHECK (version >= 1), hash TEXT NOT NULL,
          size INTEGER NOT NULL CHECK (size >= 0), time INTEGER NOT NULL,
          PRIMARY KEY (share_id, version)
        ) STRICT;
        CREATE TABLE desktop_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          id TEXT NOT NULL, cert TEXT NOT NULL, key_cipher BLOB NOT NULL
        ) STRICT;
        CREATE TABLE devices (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, fingerprint TEXT NOT NULL,
          paired_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
        ) STRICT;
      `);
      this.db.prepare('INSERT INTO settings VALUES (1, ?, ?, ?, ?)').run(data.settings.port,
        data.settings.interfaceName, Number(data.settings.autoStart), Number(data.settings.sharingPaused));
      const insert = this.db.prepare('INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const share of data.shares) {
        insert.run(share.id, this.sealToken(share), share.path, share.version, share.hash, share.size, share.updatedAt,
          Number(share.status === 'paused'), Number(share.recovered === true));
        this.writeVersions(share);
      }
      this.db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1;`);
    });
  }

  private migrateAccess(): void {
    this.transaction(() => {
      this.db.exec(`
        ALTER TABLE shares ADD COLUMN audience TEXT NOT NULL DEFAULT 'only' CHECK (audience IN ('only', 'all', 'specific'));
        ALTER TABLE shares ADD COLUMN link_enabled INTEGER NOT NULL DEFAULT 0 CHECK (link_enabled IN (0, 1));
        ALTER TABLE shares ADD COLUMN legacy_audience INTEGER NOT NULL DEFAULT 0 CHECK (legacy_audience IN (0, 1));
        UPDATE shares SET link_enabled = 1, legacy_audience = 1 WHERE recovered = 0;
        CREATE TABLE share_recipients (
          share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
          device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
          PRIMARY KEY (share_id, device_id)
        ) STRICT;
        CREATE INDEX share_recipients_device ON share_recipients(device_id);
        PRAGMA user_version=2;
      `);
    });
  }

  load(): StoredData {
    const settings = this.db.prepare('SELECT * FROM settings WHERE singleton = 1').get();
    if (!settings) throw new Error('FileHop settings are missing from the database.');
    const versions = this.db.prepare('SELECT version, hash, size, time FROM share_versions WHERE share_id = ? ORDER BY version DESC');
    const recipients = this.db.prepare('SELECT device_id FROM share_recipients WHERE share_id = ? ORDER BY device_id');
    const shares = this.db.prepare('SELECT * FROM shares ORDER BY rowid').all().map((row) =>
      this.toShare(row, versions.all(row.id), recipients.all(row.id).map((r) => r.device_id as string)));
    return { settings: {
      port: settings.port as number, interfaceName: settings.interface_name as string | null,
      autoStart: settings.auto_start === 1, sharingPaused: settings.sharing_paused === 1,
      theme: isThemePreference(settings.theme) ? settings.theme : DEFAULT_SETTINGS.theme,
      ...(typeof settings.download_directory === 'string' ? { downloadDirectory: settings.download_directory } : {}),
    }, shares };
  }

  private toShare(row: Row, history: Row[], recipients: string[]): Share {
    const file = row.path as string;
    const id = row.id as string;
    const cipher = Buffer.from(row.token as Uint8Array);
    const cached = this.tokens.get(id);
    const decrypted = cached?.cipher.equals(cipher) ? id + ':' + cached.token : this.protection.decrypt(cipher);
    const token = decrypted.startsWith(id + ':') ? decrypted.slice(id.length + 1) : '';
    if (!TOKEN.test(token)) throw new Error('An individual link in the database is invalid.');
    this.tokens.set(id, { token, cipher });
    return {
      id, token, path: file, name: path.basename(file),
      audience: row.audience as Share['audience'], linkEnabled: row.link_enabled === 1, recipients,
      mime: 'application/octet-stream', version: row.version as number, hash: row.hash as string,
      size: row.size as number, updatedAt: row.updated_at as number, history: history.map((v) => ({ version: v.version as number, hash: v.hash as string, size: v.size as number, time: v.time as number })),
      ...(row.recovered === 1 ? { recovered: true } : {}),
      status: row.paused === 1 || row.recovered === 1 ? 'paused' : 'missing',
      statSize: -1, statMtimeMs: -1,
    };
  }

  saveSettings(settings: Settings): void {
    this.db.prepare(`
      UPDATE settings SET port=?, interface_name=?, auto_start=?, sharing_paused=?, download_directory=?, theme=? WHERE singleton=1
    `).run(settings.port, settings.interfaceName, Number(settings.autoStart), Number(settings.sharingPaused), settings.downloadDirectory ?? null, settings.theme);
  }

  downloads(): IncomingDownload[] {
    const rows = this.db.prepare(`
      SELECT id, peer_id AS peerId, peer_name AS peerName, share_id AS shareId, name, size, version, sha256,
        directory, output, status, bytes, error, started_at AS startedAt, completed_at AS completedAt
      FROM incoming_downloads ORDER BY started_at DESC
    `).all();
    return rows.map((row) => ({ ...row, speed: 0 }) as unknown as IncomingDownload);
  }

  saveDownload(download: IncomingDownload): void {
    this.db.prepare(`
      INSERT INTO incoming_downloads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET output=excluded.output, status=excluded.status,
        bytes=excluded.bytes, error=excluded.error, completed_at=excluded.completed_at
    `).run(download.id, download.peerId, download.peerName, download.shareId, download.name,
      download.size, download.version, download.sha256, download.directory, download.output, download.status,
      download.bytes, download.error, download.startedAt, download.completedAt);
  }

  deleteDownload(id: string): void {
    this.db.prepare('DELETE FROM incoming_downloads WHERE id=?').run(id);
  }

  saveShare(share: Share, kind?: import('./shares').ShareEvent): void {
    this.transaction(() => {
      this.writeShare(share);
      if (kind === 'audience') this.db.prepare('UPDATE shares SET legacy_audience=0 WHERE id=?').run(share.id);
      if (kind === 'audience' || kind === undefined) {
        this.db.prepare('DELETE FROM share_recipients WHERE share_id = ?').run(share.id);
        const grant = this.db.prepare('INSERT INTO share_recipients VALUES (?, ?)');
        for (const id of share.recipients) grant.run(share.id, id);
      }
      if (kind === 'version' || kind === 'added' || kind === undefined) this.writeVersions(share);
    });
  }

  removeShare(id: string): void {
    this.db.prepare('DELETE FROM shares WHERE id = ?').run(id);
    this.tokens.delete(id);
  }

  private sealToken(share: Share): Buffer {
    const cached = this.tokens.get(share.id);
    if (cached?.token === share.token) return cached.cipher;
    const cipher = this.protection.encrypt(share.id + ':' + share.token);
    this.tokens.set(share.id, { token: share.token, cipher });
    return cipher;
  }

  private writeShare(share: Share): void {
    this.db.prepare(`
      INSERT INTO shares (id, token, path, version, hash, size, updated_at, paused, recovered, audience, link_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET token=excluded.token, path=excluded.path, version=excluded.version,
        hash=excluded.hash, size=excluded.size, updated_at=excluded.updated_at, paused=excluded.paused,
        recovered=excluded.recovered, audience=excluded.audience, link_enabled=excluded.link_enabled
    `).run(share.id, this.sealToken(share), share.path, share.version, share.hash, share.size, share.updatedAt,
      Number(share.status === 'paused'), Number(share.recovered === true), share.audience, Number(share.linkEnabled));
  }

  private writeVersions(share: Share): void {
    this.db.prepare('DELETE FROM share_versions WHERE share_id = ?').run(share.id);
    const add = this.db.prepare('INSERT OR IGNORE INTO share_versions VALUES (?, ?, ?, ?, ?)');
    for (const v of share.history) add.run(share.id, v.version, v.hash, v.size, v.time);
  }

  pairing(
    legacyFile: string, encrypt: (plain: string) => Promise<Buffer>, decrypt: (cipher: Buffer) => Promise<string>,
  ): PairingStore {
    const cache = new Map<string, { value: string; cipher: Buffer }>();
    const save = async (state: PairingState) => {
      const current = this.db.prepare('SELECT id, cert FROM desktop_identity WHERE singleton = 1').get();
      if (current && (current.id !== state.identity.id || current.cert !== state.identity.cert)) {
        throw new Error('FileHop desktop identity changed.');
      }
      const cipher = current ? null : await encrypt(state.identity.key);
      const protectedRows = new Map<string, { value: string; cipher: Buffer }>();
      for (const d of state.devices) {
        if (!d.remote) continue;
        const value = JSON.stringify({ remote: d.remote, enrollment: d.enrollment });
        const cached = cache.get(d.id);
        protectedRows.set(d.id, cached?.value === value ? cached : { value, cipher: await encrypt(value) });
      }
      this.transaction(() => {
        if (cipher) this.db.prepare('INSERT INTO desktop_identity VALUES (1, ?, ?, ?)').run(state.identity.id, state.identity.cert, cipher);
        const incoming = new Set(state.devices.map((device) => device.id));
        const remove = this.db.prepare('DELETE FROM devices WHERE id = ?');
        for (const { id } of this.db.prepare('SELECT id FROM devices').all()) {
          if (!incoming.has(id as string)) remove.run(id);
        }
        const put = this.db.prepare(`
          INSERT INTO devices (id, name, fingerprint, paired_at, last_seen, platform, remote_cipher) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, fingerprint=excluded.fingerprint,
            paired_at=excluded.paired_at, last_seen=excluded.last_seen, platform=excluded.platform, remote_cipher=excluded.remote_cipher
          WHERE (name, fingerprint, paired_at, last_seen, platform, remote_cipher) IS NOT
            (excluded.name, excluded.fingerprint, excluded.paired_at, excluded.last_seen, excluded.platform, excluded.remote_cipher)
        `);
        for (const d of state.devices) put.run(d.id, d.name, d.fingerprint, d.pairedAt, d.lastSeen, d.platform,
          protectedRows.get(d.id)?.cipher ?? null);
      });
      cache.clear();
      for (const [id, row] of protectedRows) cache.set(id, row);
    };
    return {
      load: async () => {
        const identity = this.db.prepare('SELECT id, cert, key_cipher FROM desktop_identity WHERE singleton = 1').get();
        if (!identity) {
          const previous = read(legacyFile);
          return previous === null ? null : decrypt(Buffer.from(previous, 'base64'));
        }
        const key = await decrypt(Buffer.from(identity.key_cipher as Uint8Array));
        const rows = this.db.prepare('SELECT id, name, fingerprint, paired_at AS pairedAt, last_seen AS lastSeen, platform, remote_cipher FROM devices ORDER BY rowid').all();
        const devices = [];
        for (const { remote_cipher: stored, ...d } of rows) {
          if (stored === null) devices.push(d);
          else {
            try {
              const cipher = Buffer.from(stored as Uint8Array);
              const value = await decrypt(cipher);
              const { remote, enrollment } = JSON.parse(value);
              cache.set(d.id as string, { value, cipher });
              devices.push({ ...d, remote, enrollment });
            } catch {
              console.warn('FileHop could not decrypt a paired computer; pairing storage is unavailable.');
              throw new Error('Unable to unlock paired computer credentials.');
            }
          }
        }
        return JSON.stringify({ schema: 1, identity: { id: identity.id, cert: identity.cert, key }, devices });
      },
      save: (value) => save(JSON.parse(value) as PairingState),
      finishMigration: async (state) => {
        if (!this.db.prepare('SELECT 1 FROM desktop_identity').get()) await save(state);
        this.transaction(() => {
          this.db.exec(`
            INSERT INTO share_recipients SELECT shares.id, devices.id FROM shares CROSS JOIN devices WHERE legacy_audience = 1 AND devices.platform = 'Android';
            UPDATE shares SET legacy_audience = 0, audience = CASE
              WHEN EXISTS (SELECT 1 FROM share_recipients WHERE share_id = shares.id) THEN 'specific' ELSE 'only' END
            WHERE legacy_audience = 1;
          `);
        });
        archiveLegacy([legacyFile, legacyFile + '.tmp', legacyFile + '.bak']);
      },
    };
  }

  private transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = write();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void { this.db.close(); }
}

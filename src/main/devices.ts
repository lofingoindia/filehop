import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import { generate } from 'selfsigned';
import type { DeviceView } from '../shared/types';
import { writeAtomic } from './store';

export const DEVICE_ID = /^[a-f0-9]{32}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const QR_LIFETIME = 120_000;
const MAX_DEVICES = 64;
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const matches = (a: string, b: string) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export interface DesktopIdentity {
  id: string;
  key: string;
  cert: string;
}
interface Device {
  id: string;
  name: string;
  fingerprint: string;
  pairedAt: number;
  lastSeen: number;
}
interface PairingStore {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}

export function encryptedPairingStore(
  file: string, encrypt: (plain: string) => Promise<Buffer>, decrypt: (cipher: Buffer) => Promise<string>,
): PairingStore {
  return {
    async load() {
      let data: Buffer;
      try { data = await fs.readFile(file); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
      return decrypt(Buffer.from(data.toString('ascii'), 'base64'));
    },
    async save(value) {
      await writeAtomic(file, (await encrypt(value)).toString('base64'));
    },
  };
}

export class PairingError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export class Devices extends EventEmitter {
  readonly pin: string;
  readonly name = os.hostname().trim().slice(0, 100) || 'FileHop';
  private invitation: { hash: string; until: number } | null = null;
  private operations: Promise<unknown> = Promise.resolve();
  private lastSaved = 0;
  private recentlyActive = new Map<string, number>();

  private constructor(
    private store: PairingStore,
    readonly identity: DesktopIdentity,
    private devices: Map<string, Device>,
    private now: () => number,
  ) {
    super();
    const cert = new crypto.X509Certificate(identity.cert);
    this.pin = crypto.createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  }

  static async open(store: PairingStore, now = Date.now): Promise<Devices> {
    const value = await store.load();
    if (value !== null) {
      const record = JSON.parse(value);
      if (record.schema !== 1 || !DEVICE_ID.test(record.identity?.id ?? '') ||
        typeof record.identity.key !== 'string' || typeof record.identity.cert !== 'string' ||
        !Array.isArray(record.devices)) throw new Error('Invalid pairing storage');
      const devices = new Map<string, Device>();
      const seen = new Set<string>();
      for (const d of record.devices) {
        if (typeof d?.id !== 'string' || !DEVICE_ID.test(d.id)) continue;
        if (seen.has(d.id)) {
          devices.delete(d.id);
          continue;
        }
        seen.add(d.id);
        if (typeof d.fingerprint !== 'string' || !DIGEST.test(d.fingerprint) ||
          typeof d.name !== 'string' || !d.name.trim() || d.name.length > 100 ||
          /[\u0000-\u001f\u007f]/.test(d.name) ||
          !Number.isSafeInteger(d.pairedAt) || d.pairedAt < 0 ||
          !Number.isSafeInteger(d.lastSeen) || d.lastSeen < 0) continue;
        // An application restart cannot prove a phone is still reachable.
        devices.set(d.id, d);
      }
      if (devices.size > MAX_DEVICES) throw new Error('Pairing storage exceeds the device limit');
      if (devices.size !== record.devices.length) console.warn('FileHop ignored invalid or ambiguous device records.');
      return new Devices(store, record.identity, devices, now);
    }
    const id = crypto.randomBytes(16).toString('hex');
    const name = `filehop-${id}.local`;
    const pem = await generate([{ name: 'commonName', value: name }], {
      keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
      notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: name }] },
      ],
    });
    const registry = new Devices(store, { id, key: pem.private, cert: pem.cert }, new Map(), now);
    await registry.save(registry.devices);
    return registry;
  }

  invite(host: string, port: number): { url: string; expiresAt: number } {
    const code = crypto.randomBytes(32).toString('base64url');
    const until = this.now() + QR_LIFETIME;
    this.invitation = { hash: digest(code), until };
    const q = new URLSearchParams({ host, port: String(port), id: this.identity.id, pin: this.pin, code, until: String(until) });
    return { url: `filehop://pair/v1?${q}`, expiresAt: until };
  }

  cancelInvite(): void { this.invitation = null; }

  disconnect(): void {
    this.cancelInvite();
    this.recentlyActive.clear();
  }

  pair(input: unknown): Promise<void> {
    if (!input || typeof input !== 'object') throw new PairingError(400, 'invalid-pairing');
    const { id, name, code, credential } = input as Partial<Record<string, unknown>>;
    if (typeof id !== 'string' || !DEVICE_ID.test(id) || typeof code !== 'string' || !SECRET.test(code) ||
      typeof credential !== 'string' || !SECRET.test(credential) || typeof name !== 'string' ||
      !name.trim() || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) throw new PairingError(400, 'invalid-pairing');

    return this.serialize(async () => {
      const invite = this.invitation;
      if (!invite || invite.until <= this.now() || !matches(invite.hash, digest(code))) {
        throw new PairingError(410, 'invitation-unavailable');
      }
      if (!this.devices.has(id) && this.devices.size >= MAX_DEVICES) throw new PairingError(409, 'device-limit');
      const previous = this.devices.get(id);
      const at = this.now();
      const next = new Map(this.devices).set(id, { id, name: name.trim(), fingerprint: digest(credential), pairedAt: at, lastSeen: at });
      await this.save(next);
      if (this.invitation === invite) this.invitation = null;
      this.devices = next;
      this.recentlyActive.set(id, at);
      if (previous && previous.fingerprint !== next.get(id)!.fingerprint) this.emit('revoked', id);
      this.emit('change');
    });
  }

  revoke(id: string): Promise<void> {
    return this.serialize(async () => {
      if (!this.devices.has(id)) return;
      const next = new Map(this.devices);
      next.delete(id);
      await this.save(next);
      this.devices = next;
      this.recentlyActive.delete(id);
      this.emit('revoked', id);
      this.emit('change');
    });
  }

  authenticate(id: string | string[] | undefined, header: string | undefined) {
    const device = typeof id === 'string' && DEVICE_ID.test(id) ? this.devices.get(id) : undefined;
    if (!device || !header?.startsWith('Bearer ')) return null;
    const credential = header.slice(7);
    if (!SECRET.test(credential) || !matches(device.fingerprint, digest(credential))) return null;
    const fingerprint = device.fingerprint;
    const deviceId = device.id;
    const current = () => this.devices.get(deviceId)?.fingerprint === fingerprint;
    const at = this.now();
    this.recentlyActive.set(deviceId, at);
    if (at - device.lastSeen >= 10_000) {
      device.lastSeen = at;
      this.emit('change');
    }
    if (at - this.lastSaved >= 300_000) {
      this.lastSaved = at;
      void this.serialize(() => this.save(this.devices)).catch(() => { this.lastSaved = 0; });
    }
    return { id: deviceId, current };
  }

  list(online: boolean): DeviceView[] {
    return [...this.devices.values()].map(({ id, name, pairedAt, lastSeen }) => ({
      id, name, platform: 'Android', pairedAt, lastSeen, reachable: online && this.now() - (this.recentlyActive.get(id) ?? Number.NEGATIVE_INFINITY) < 90_000,
    }));
  }

  flush(): Promise<unknown> { return this.serialize(() => this.save(this.devices)); }

  private save(devices: Map<string, Device>): Promise<void> {
    return this.store.save(JSON.stringify({ schema: 1, identity: this.identity, devices: [...devices.values()] }));
  }

  private serialize(operation: () => Promise<unknown>): Promise<void> {
    const next = this.operations.catch(() => {}).then(operation).then(() => {});
    this.operations = next;
    return next;
  }
}

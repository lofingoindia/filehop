import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { generate } from 'selfsigned';
import type { DeviceView, PeerEndpoint } from '../shared/types';
import type { PairingStore } from './store';

import { Invitations, PairingError } from './invitations';
import { DEVICE_ID, DIGEST, SECRET, peerEndpoint, peerIdentity, type PeerIdentity, type RemotePeer } from './peer-protocol';
import { sameHex } from './spake2';
export { DEVICE_ID, PairingError };

const MAX_DEVICES = 64;
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export interface DesktopIdentity {
  id: string;
  key: string;
  cert: string;
}

export interface Enrollment {
  ticket: string;
  incomingCredential: string;
  expiresAt: number;
}

export interface Device {
  id: string;
  name: string;
  platform: PeerIdentity['platform'];
  fingerprint: string;
  pairedAt: number;
  lastSeen: number;
  remote?: RemotePeer;
  enrollment?: Enrollment;
}

export class Devices extends EventEmitter {
  readonly pin: string;
  readonly name = os.hostname().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100).trim() || 'FileHop';
  readonly invitations: Invitations;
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
    if (!cert.checkPrivateKey(crypto.createPrivateKey(identity.key))) throw new Error('Invalid desktop identity');
    this.pin = crypto.createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    this.invitations = new Invitations(this.card(), (peer, credential, remote) => this.establish(peer, credential, remote),
      () => this.emit('pairing'), this.now);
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
        const platform = d.platform ?? 'Android';
        const remote = d.remote;
        const enrollment = d.enrollment;
        if (platform !== 'Android' && platform !== 'Windows') continue;
        if (platform === 'Windows' && (!peerEndpoint(remote) || !DIGEST.test(remote.pin ?? '') ||
          !SECRET.test(remote.credential ?? ''))) continue;
        if (platform === 'Android' && (remote || enrollment)) continue;
        if (enrollment && (!SECRET.test(enrollment.ticket ?? '') || !SECRET.test(enrollment.incomingCredential ?? '') ||
          !Number.isSafeInteger(enrollment.expiresAt) || digest(enrollment.incomingCredential) !== d.fingerprint)) continue;
        devices.set(d.id, { id: d.id, name: d.name, platform, fingerprint: d.fingerprint,
          pairedAt: d.pairedAt, lastSeen: d.lastSeen, remote, enrollment });
      }
      if (devices.size > MAX_DEVICES) throw new Error('Pairing storage exceeds the device limit');
      if (devices.size !== record.devices.length) console.warn('FileHop ignored invalid or ambiguous device records.');
      const registry = new Devices(store, record.identity, devices, now);
      await store.finishMigration?.({ schema: 1, identity: registry.identity, devices: [...devices.values()] });
      return registry;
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
    await store.finishMigration?.({ schema: 1, identity: registry.identity, devices: [] });
    return registry;
  }

  card(): PeerIdentity { return { id: this.identity.id, name: this.name, platform: 'Windows', pin: this.pin }; }

  invite(host: string, port: number) { return this.invitations.create(host, port); }
  cancelInvite(): void { this.invitations.cancel(); }

  disconnect(): void {
    this.cancelInvite();
    this.recentlyActive.clear();
  }

  pair(input: unknown): Promise<void> {
    if (!input || typeof input !== 'object') throw new PairingError(400, 'invalid-pairing');
    return this.invitations.legacy(input as Record<string, unknown>);
  }

  establish(peer: PeerIdentity, credential: string, remote?: RemotePeer, enrollment?: Enrollment): Promise<void> {
    return this.serialize(async () => {
      if (!peerIdentity(peer) || !SECRET.test(credential) || peer.id === this.identity.id ||
        (peer.platform === 'Windows' ? !remote : !!remote)) throw new PairingError(400, 'invalid-pairing');
      if (this.devices.has(peer.id)) throw new PairingError(409, 'already-paired');
      if (this.devices.size >= MAX_DEVICES) throw new PairingError(409, 'device-limit');
      const at = this.now();
      const next = new Map(this.devices).set(peer.id, {
        id: peer.id, name: peer.name, platform: peer.platform, fingerprint: digest(credential), pairedAt: at, lastSeen: at, remote, enrollment,
      });
      await this.save(next);
      this.devices = next;
      if (!enrollment) this.recentlyActive.set(peer.id, at);
      this.emit('change');
    });
  }

  outbound(id: string): Device | undefined {
    const device = this.devices.get(id);
    return device?.platform === 'Windows' ? device : undefined;
  }

  enrollments(): Device[] { return [...this.devices.values()].filter((d) => d.enrollment); }

  updateEndpoint(id: string, endpoint: PeerEndpoint, credential: string, activate = false): Promise<void> {
    return this.serialize(async () => {
      const device = this.outbound(id);
      if (!device?.remote || device.remote.credential !== credential) throw new Error('This computer is no longer paired.');
      const at = this.now();
      if (activate || endpoint.address !== device.remote.address || endpoint.port !== device.remote.port) {
        const next = new Map(this.devices).set(id, {
          ...device, remote: { ...device.remote, ...endpoint }, enrollment: activate ? undefined : device.enrollment,
          ...(activate ? { pairedAt: at, lastSeen: at } : {}),
        });
        await this.save(next);
        this.devices = next;
      }
      if (activate || !device.enrollment) this.markActive(this.devices.get(id)!);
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
      this.emit('removed', id);
      this.emit('revoked', id);
      this.emit('change');
    });
  }

  authenticate(id: string | string[] | undefined, header: string | undefined) {
    const device = typeof id === 'string' && DEVICE_ID.test(id) ? this.devices.get(id) : undefined;
    if (!device || device.enrollment || !header?.startsWith('Bearer ')) return null;
    const credential = header.slice(7);
    if (!SECRET.test(credential) || !sameHex(device.fingerprint, digest(credential))) return null;
    const fingerprint = device.fingerprint;
    const deviceId = device.id;
    const current = () => this.devices.get(deviceId)?.fingerprint === fingerprint;
    this.markActive(device);
    return { id: deviceId, current };
  }

  private markActive(device: Device): void {
    const at = this.now();
    const wasReachable = at - (this.recentlyActive.get(device.id) ?? Number.NEGATIVE_INFINITY) < 90_000;
    this.recentlyActive.set(device.id, at);
    const changed = at - device.lastSeen >= 10_000;
    if (changed) device.lastSeen = at;
    if (!wasReachable || changed) this.emit('change');
    if (at - this.lastSaved >= 300_000) {
      this.lastSaved = at;
      void this.serialize(() => this.save(this.devices)).catch(() => { this.lastSaved = 0; });
    }
  }

  list(online: boolean): DeviceView[] {
    return [...this.devices.values()].filter((d) => !d.enrollment).map(({ id, name, platform, pairedAt, lastSeen }) => ({
      id, name, platform, pairedAt, lastSeen, reachable: online && this.now() - (this.recentlyActive.get(id) ?? Number.NEGATIVE_INFINITY) < 90_000,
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

import { randomBytes } from 'node:crypto';
import type { Device } from './devices';
import { Devices } from './devices';
import { PeerDiscovery } from './discovery';
import { DEVICE_ID, SECRET, identityBytes, pairingAad, pairingCode, pairingOffer, type PeerIdentity, type RemotePeer } from './peer-protocol';
import { peerJson, PeerError, requestPeer } from './peer-transport';
import { pairingScalar, sameHex, spake2 } from './spake2';
import type { PeerEndpoint } from '../shared/types';

interface VerifiedPairing {
  host: PeerIdentity;
  endpoint: PeerEndpoint;
  ticket: string;
  expiresAt: number;
}

function headers(ownId: string, peer: RemotePeer) {
  return { 'X-FileHop-Device': ownId, Authorization: 'Bearer ' + peer.credential };
}

export async function verifyManualPairing(registry: Devices, endpoint: PeerEndpoint, input: unknown, expected?: string): Promise<VerifiedPairing> {
  const code = pairingCode(input);
  const offered = await peerJson(endpoint, '/v2/pair/offer');
  const offer = pairingOffer(offered.body);
  if (!offer || offer.host.id === registry.identity.id || (expected && offer.host.id !== expected) ||
    offered.pin !== offer.host.pin) throw new PeerError(0, 'identity-verification-failed');
  const identity = registry.card();
  const pake = spake2('joiner', await pairingScalar(code, offer.invitation));
  const begin = await peerJson(endpoint, '/v2/pair/begin', { pin: offered.pin,
    data: { identity, invitation: offer.invitation, point: pake.point },
  });
  if (typeof begin.body.point !== 'string' || typeof begin.body.claim !== 'string' || !DEVICE_ID.test(begin.body.claim)) {
    throw new PeerError(0, 'identity-verification-failed');
  }
  const proof = pake.finish(begin.body.point, identityBytes(identity), identityBytes(offer.host), pairingAad(offer.invitation));
  const verified = await peerJson(endpoint, '/v2/pair/verify', { pin: offered.pin,
    data: { claim: begin.body.claim, confirmation: proof.joiner },
  });
  if (typeof verified.body.confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(verified.body.confirmation) ||
    !sameHex(verified.body.confirmation, proof.host) || typeof verified.body.ticket !== 'string' ||
    !SECRET.test(verified.body.ticket) || verified.body.expiresAt !== offer.expiresAt) {
    throw new PeerError(0, 'identity-verification-failed');
  }
  return { host: offer.host, endpoint, ticket: verified.body.ticket, expiresAt: offer.expiresAt };
}

export class DesktopPeers {
  private discovery = new PeerDiscovery();
  private verified: VerifiedPairing | null = null;
  private pairing: Promise<unknown> | null = null;
  private readonly resolving = new Map<string, Promise<RemotePeer>>();

  constructor(readonly registry: Devices, private readonly local: () => PeerEndpoint | null) {}

  scan() {
    const endpoint = this.local();
    return endpoint ? this.discovery.scan(endpoint.address, this.registry.identity.id) : Promise.resolve([]);
  }

  async begin(endpoint: PeerEndpoint, code: unknown, expected?: string) {
    if (this.pairing || this.verified) throw new Error('Finish or cancel the current pairing first.');
    const operation = verifyManualPairing(this.registry, endpoint, code, expected);
    this.pairing = operation;
    try {
      this.verified = await operation;
      const { host, expiresAt } = this.verified;
      return { id: host.id, name: host.name, platform: host.platform, expiresAt };
    } finally { this.pairing = null; }
  }

  async finish(id: string, manual?: PeerEndpoint): Promise<'waiting' | 'paired'> {
    if (this.pairing) throw new Error('A pairing request is already running.');
    const operation = this.complete(id, manual);
    this.pairing = operation;
    try { return await operation; }
    finally { this.pairing = null; }
  }

  private async complete(id: string, manual?: PeerEndpoint): Promise<'waiting' | 'paired'> {
    const local = this.local();
    if (!local) throw new Error('FileHop is waiting for a local network connection.');
    const verified = this.verified;
    if (verified?.host.id === id) {
      const incomingCredential = randomBytes(32).toString('base64url');
      const remote = { ...verified.endpoint, pin: verified.host.pin, credential: randomBytes(32).toString('base64url') };
      await this.registry.establish(verified.host, incomingCredential, remote,
        { ticket: verified.ticket, incomingCredential, expiresAt: verified.expiresAt });
      this.verified = null;
    }
    const device = this.registry.outbound(id);
    if (!device?.remote || !device.enrollment) throw new Error('There is no pending pairing for this computer.');
    const { remote, enrollment } = device;
    const endpoint = manual ?? remote;
    const authenticated = async (candidate: PeerEndpoint) => {
      const info = await peerJson(candidate, '/v1/session', { pin: remote.pin, headers: headers(this.registry.identity.id, remote) });
      if (info.body.id !== id) throw new PeerError(0, 'identity-verification-failed');
      await this.registry.updateEndpoint(id, candidate, remote.credential, true);
    };
    try {
      const result = await peerJson(endpoint, '/v2/pair/commit', { pin: remote.pin, data: {
        ticket: enrollment.ticket, credential: remote.credential, reverseCredential: enrollment.incomingCredential, endpoint: local,
      } });
      if (result.status === 202) return 'waiting';
      if (result.body.id !== id) throw new PeerError(0, 'identity-verification-failed');
      await this.registry.updateEndpoint(id, endpoint, remote.credential, true);
    } catch (err) {
      // A host may have committed before a response or local activation was interrupted.
      try { await authenticated(endpoint); }
      catch (recovery) {
        if (!manual && !(recovery instanceof PeerError && recovery.status === 401)) {
          for (const candidate of (await this.scan()).filter((peer) => peer.id === id).slice(0, 4)) {
            try { await authenticated(candidate); return 'paired'; } catch { /* verify another candidate */ }
          }
        }
        throw err;
      }
    }
    return 'paired';
  }

  async cancel(id: string): Promise<void> {
    if (this.pairing) throw new Error('Wait for the current request to finish.');
    const verified = this.verified?.host.id === id ? this.verified : null;
    const device = this.registry.outbound(id);
    if (verified) {
      this.verified = null;
      await peerJson(verified.endpoint, '/v2/pair/cancel', { pin: verified.host.pin, data: { ticket: verified.ticket } }).catch(() => {});
    } else if (device?.remote && device.enrollment) {
      const { remote, enrollment } = device;
      try {
        await peerJson(remote, '/v2/pair/cancel', { pin: remote.pin, data: { ticket: enrollment.ticket } });
      } catch (err) {
        if (err instanceof PeerError && err.status === 409) throw err;
        await peerJson(remote, '/v2/session/revoke', { pin: remote.pin, headers: headers(this.registry.identity.id, remote), data: {} }).catch(() => {});
      }
      await this.registry.revoke(id);
    }
  }

  private async locate(device: Device, manual?: PeerEndpoint): Promise<RemotePeer> {
    const remote = device.remote!;
    const check = async (endpoint: PeerEndpoint) => {
      const result = await peerJson(endpoint, '/v1/session', { pin: remote.pin, headers: headers(this.registry.identity.id, remote) });
      if (result.body.id !== device.id) throw new PeerError(0, 'identity-verification-failed');
      await this.registry.updateEndpoint(device.id, endpoint, remote.credential);
      return { ...remote, ...endpoint };
    };
    try { return await check(manual ?? remote); }
    catch (err) {
      if (manual || (err instanceof PeerError && err.status === 401)) throw err;
      for (const candidate of (await this.scan()).filter((peer) => peer.id === device.id).slice(0, 4)) {
        if (candidate.address === remote.address && candidate.port === remote.port) continue;
        try { return await check(candidate); } catch { /* try other advertised endpoints */ }
      }
      throw err;
    }
  }

  async connect(id: string, manual?: PeerEndpoint): Promise<RemotePeer> {
    const device = this.registry.outbound(id);
    if (!device?.remote || device.enrollment) throw new Error('Choose a directly paired computer.');
    const existing = !manual && this.resolving.get(id);
    if (existing) return existing;
    const pending = this.locate(device, manual).finally(() => {
      if (this.resolving.get(id) === pending) this.resolving.delete(id);
    });
    if (!manual) this.resolving.set(id, pending);
    return pending;
  }

  json(peer: RemotePeer, route: string, signal?: AbortSignal) {
    return peerJson(peer, route, { pin: peer.pin, headers: headers(this.registry.identity.id, peer), signal });
  }

  stream(peer: RemotePeer, route: string, extra: Record<string, string>, signal?: AbortSignal) {
    return requestPeer(peer, route, { pin: peer.pin, headers: { ...headers(this.registry.identity.id, peer), ...extra }, signal });
  }
}

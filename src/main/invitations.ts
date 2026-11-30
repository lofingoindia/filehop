import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { PendingPairing } from '../shared/types';
import { CODE_ALPHABET, DEVICE_ID, DIGEST, SECRET, identityBytes, pairingAad, peerEndpoint, peerIdentity, type PairingOffer, type PeerIdentity, type RemotePeer } from './peer-protocol';
import { pairingScalar, sameHex, SPAKE_POINT, spake2 } from './spake2';

const INVITATION_LIFETIME = 120_000;
const MAX_ATTEMPTS = 12;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export class PairingError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

interface Claim {
  identity: PeerIdentity;
  confirmations: { joiner: string; host: string };
}

interface Pending {
  identity: PeerIdentity;
  ticket: string;
  approved: boolean;
  committing: boolean;
  legacy?: { credential: string; resolve: () => void; reject: (err: unknown) => void; result: Promise<void> };
}

interface Invitation {
  id: string;
  until: number;
  qrHash: string;
  short: string;
  tries: number;
  claims: Map<string, Claim>;
  scalar?: Promise<bigint>;
  pending?: Pending;
}

export class Invitations {
  private invitation: Invitation | null = null;
  private expiry: NodeJS.Timeout | null = null;

  constructor(
    private readonly host: PeerIdentity,
    private readonly enroll: (peer: PeerIdentity, credential: string, remote?: RemotePeer) => Promise<void>,
    private readonly changed: () => void,
    private readonly now = Date.now,
  ) {}

  create(host: string, port: number): { url: string; code: string; expiresAt: number } {
    this.cancel();
    const qrSecret = randomBytes(32).toString('base64url');
    const short = Array.from({ length: 7 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
    const until = this.now() + INVITATION_LIFETIME;
    this.invitation = { id: randomBytes(16).toString('hex'), until, qrHash: digest(qrSecret), short, tries: 0, claims: new Map() };
    this.expiry = setTimeout(() => this.cancel(), INVITATION_LIFETIME);
    this.expiry.unref();
    const q = new URLSearchParams({ host, port: String(port), id: this.host.id, pin: this.host.pin, code: qrSecret, until: String(until) });
    this.changed();
    return { url: `filehop://pair/v1?${q}`, code: short, expiresAt: until };
  }

  cancel(): void {
    const invite = this.invitation;
    if (!invite) return;
    this.invitation = null;
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = null;
    if (!invite.pending?.committing) invite.pending?.legacy?.reject(new PairingError(410, 'invitation-unavailable'));
    this.changed();
  }

  offer(): PairingOffer {
    const invite = this.current();
    if (invite.pending) throw new PairingError(410, 'invitation-unavailable');
    return { host: this.host, invitation: invite.id, expiresAt: invite.until };
  }

  pending(): PendingPairing | null {
    const invite = this.invitation;
    const peer = invite?.pending;
    if (!invite || !peer || invite.until <= this.now()) return null;
    const { id, name, platform } = peer.identity;
    return { id, name, platform, approved: peer.approved, approval: invite.id, expiresAt: invite.until };
  }

  async begin(input: Record<string, unknown>) {
    const invite = this.current();
    const identity = peerIdentity(input.identity);
    if (!identity || identity.id === this.host.id || typeof input.point !== 'string' || !SPAKE_POINT.test(input.point)) {
      throw new PairingError(400, 'invalid-pairing');
    }
    if (invite.id !== input.invitation || invite.pending || invite.tries >= MAX_ATTEMPTS) {
      throw new PairingError(410, 'invitation-unavailable');
    }
    invite.tries++;
    const w = await (invite.scalar ??= pairingScalar(invite.short, invite.id));
    if (this.invitation !== invite || invite.pending || invite.until <= this.now()) throw new PairingError(410, 'invitation-unavailable');
    const host = spake2('host', w);
    try {
      const confirmations = host.finish(input.point, identityBytes(identity), identityBytes(this.host), pairingAad(invite.id));
      const claim = randomBytes(16).toString('hex');
      invite.claims.set(claim, { identity, confirmations });
      return { point: host.point, claim };
    } catch {
      throw new PairingError(400, 'invalid-pairing');
    }
  }

  verify(input: Record<string, unknown>) {
    const invite = this.current();
    const claim = typeof input.claim === 'string' && DEVICE_ID.test(input.claim) ? invite.claims.get(input.claim) : undefined;
    if (invite.pending || !claim) throw new PairingError(410, 'invitation-unavailable');
    invite.claims.delete(input.claim as string);
    if (typeof input.confirmation !== 'string' || !DIGEST.test(input.confirmation) ||
      !sameHex(claim.confirmations.joiner, input.confirmation)) {
      throw new PairingError(403, 'pairing-verification-failed');
    }
    const ticket = this.reserve(invite, claim.identity);
    return { ticket, confirmation: claim.confirmations.host, expiresAt: invite.until };
  }

  qr(input: Record<string, unknown>) {
    const invite = this.current();
    const identity = peerIdentity(input.identity);
    if (!identity || identity.platform !== 'Android' || identity.id === this.host.id) throw new PairingError(400, 'invalid-pairing');
    this.checkQr(invite, input.code);
    return { ticket: this.reserve(invite, identity), host: this.host, expiresAt: invite.until };
  }

  async legacy(input: Record<string, unknown>): Promise<void> {
    const { id, name, code, credential } = input;
    const remote = peerIdentity({ id, name: typeof name === 'string' ? name.trim() : name, platform: 'Android', pin: '' });
    if (!remote || typeof credential !== 'string' || !SECRET.test(credential)) throw new PairingError(400, 'invalid-pairing');
    const invite = this.current();
    this.checkQr(invite, code, true);
    let pending = invite.pending;
    if (pending) {
      if (pending.identity.id !== remote.id || pending.legacy?.credential !== credential) throw new PairingError(410, 'invitation-unavailable');
    } else {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      pending = {
        identity: remote, ticket: '', approved: false, committing: false,
        legacy: { credential, resolve, reject, result: promise },
      };
      invite.pending = pending;
      invite.claims.clear();
      this.changed();
    }
    const { promise, reject } = Promise.withResolvers<void>();
    const timeout = setTimeout(() => reject(new PairingError(409, 'pairing-approval-pending')), 25_000);
    try { await Promise.race([pending.legacy!.result, promise]); }
    finally { clearTimeout(timeout); }
  }

  async approve(approval?: string): Promise<void> {
    const invite = this.current();
    if (approval && invite.id !== approval) throw new PairingError(410, 'invitation-unavailable');
    const pending = invite.pending;
    if (!pending || pending.approved) return;
    pending.approved = true;
    this.changed();
    if (!pending.legacy) return;
    pending.committing = true;
    try {
      await this.enroll(pending.identity, pending.legacy.credential);
      pending.legacy.resolve();
      if (this.invitation === invite) this.cancel();
    } catch (err) {
      pending.legacy.reject(err);
      if (this.invitation === invite) {
        invite.pending = undefined;
        this.changed();
      }
      throw err;
    }
  }

  async commit(input: Record<string, unknown>): Promise<boolean> {
    const { invite, pending } = this.ticket(input.ticket);
    const { credential, reverseCredential, endpoint } = input;
    if (typeof credential !== 'string' || !SECRET.test(credential)) throw new PairingError(400, 'invalid-pairing');
    const address = pending.identity.platform === 'Windows' ? peerEndpoint(endpoint) : null;
    if (pending.identity.platform === 'Windows' && (!address || typeof reverseCredential !== 'string' ||
      !SECRET.test(reverseCredential) || reverseCredential === credential)) throw new PairingError(400, 'invalid-pairing');
    if (!pending.approved || pending.committing) return false;
    const remote = address ? { ...address, pin: pending.identity.pin, credential: reverseCredential as string } : undefined;
    pending.committing = true;
    try {
      await this.enroll(pending.identity, credential, remote);
      if (this.invitation === invite) this.cancel();
      return true;
    } finally {
      pending.committing = false;
    }
  }

  withdraw(input: Record<string, unknown>): void {
    const { pending } = this.ticket(input.ticket);
    if (pending.committing) throw new PairingError(409, 'pairing-commit-in-progress');
    this.cancel();
  }

  private reserve(invite: Invitation, identity: PeerIdentity): string {
    if (invite.pending) throw new PairingError(410, 'invitation-unavailable');
    const ticket = randomBytes(32).toString('base64url');
    invite.pending = { identity, ticket: digest(ticket), approved: false, committing: false };
    invite.claims.clear();
    this.changed();
    return ticket;
  }

  private ticket(ticket: unknown) {
    const invite = this.current();
    const pending = invite.pending;
    if (!pending || pending.legacy || typeof ticket !== 'string' || !SECRET.test(ticket) || !sameHex(digest(ticket), pending.ticket)) {
      throw new PairingError(410, 'invitation-unavailable');
    }
    return { invite, pending };
  }

  private checkQr(invite: Invitation, code: unknown, legacy = false): void {
    if ((!legacy && invite.pending) || typeof code !== 'string' || !SECRET.test(code) || !sameHex(invite.qrHash, digest(code))) {
      throw new PairingError(410, 'invitation-unavailable');
    }
  }

  private current(): Invitation {
    const invite = this.invitation;
    if (!invite || invite.until <= this.now()) throw new PairingError(410, 'invitation-unavailable');
    return invite;
  }
}

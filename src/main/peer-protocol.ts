import { isIPv4 } from 'node:net';
import type { DevicePlatform, PeerEndpoint } from '../shared/types';

export const DEVICE_ID = /^[a-f0-9]{32}$/;
export const SECRET = /^[A-Za-z0-9_-]{43}$/;
export const DIGEST = /^[a-f0-9]{64}$/;
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE = new RegExp(`^[${CODE_ALPHABET}]{7}$`);

export interface PeerIdentity {
  id: string;
  name: string;
  platform: DevicePlatform;
  pin: string;
}

export interface PairingOffer {
  host: PeerIdentity;
  invitation: string;
  expiresAt: number;
}

export interface RemotePeer extends PeerEndpoint {
  pin: string;
  credential: string;
}

function fields(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? input as Record<string, unknown> : {};
}

export function peerIdentity(input: unknown): PeerIdentity | null {
  const { id, name, platform, pin } = fields(input);
  if (typeof id !== 'string' || !DEVICE_ID.test(id) || typeof name !== 'string' || name !== name.trim() ||
    !name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name) || typeof pin !== 'string' ||
    (platform !== 'Windows' && platform !== 'Android') ||
    (platform === 'Windows' ? !DIGEST.test(pin) : pin !== '')) return null;
  return { id, name, platform, pin };
}

export function pairingOffer(input: unknown): PairingOffer | null {
  const { host, invitation, expiresAt } = fields(input);
  const identity = peerIdentity(host);
  if (identity?.platform !== 'Windows' || typeof invitation !== 'string' || !DEVICE_ID.test(invitation) ||
    typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null;
  return { host: identity, invitation, expiresAt };
}

export function pairingCode(input: unknown): string {
  const code = typeof input === 'string' && /^[a-zA-Z0-9 -]{1,16}$/.test(input.trim()) ? input.trim().toUpperCase().replace(/[ -]/g, '') : '';
  if (!PAIRING_CODE.test(code)) throw new Error('Enter the seven-character FileHop pairing code.');
  return code;
}

export function identityBytes(identity: PeerIdentity): Buffer {
  return Buffer.from([identity.id, identity.platform, identity.pin, identity.name].join('\n'));
}

export function pairingAad(invitation: string): Buffer {
  return Buffer.from('FileHop pairing v2\n' + invitation);
}

export function isLanAddress(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
}

export function peerEndpoint(input: unknown): PeerEndpoint | null {
  const { address, port } = fields(input);
  if (typeof address !== 'string' || !isLanAddress(address) || typeof port !== 'number' ||
    !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { address, port };
}

export function parsePeerAddress(input: unknown): PeerEndpoint {
  const match = typeof input === 'string' ? /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(input.trim()) : null;
  const endpoint = match && peerEndpoint({ address: match[1], port: Number(match[2]) });
  if (!endpoint) throw new Error('Enter the computer’s local IP address and port, for example 192.168.1.10:8766.');
  return endpoint;
}

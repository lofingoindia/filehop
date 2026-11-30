import { createHash, createHmac, hkdfSync, scrypt, timingSafeEqual } from 'node:crypto';
import { p256 } from '@noble/curves/p256';

// RFC 9382, P-256/SHA-256/HKDF/HMAC ciphersuite. Curve arithmetic comes from noble-curves.
const { Point } = p256;
const M = Point.fromHex('02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f');
const N = Point.fromHex('03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49');
const order = Point.Fn.ORDER;
export const SPAKE_POINT = /^04[a-f0-9]{128}$/;

export function pairingScalar(code: string, invitation: string): Promise<bigint> {
  return new Promise((resolve, reject) => {
    scrypt(code, 'FileHop pairing v2\n' + invitation, 40, (err, bytes) => {
      if (err) reject(err);
      else resolve(BigInt('0x' + bytes.toString('hex')) % (order - 1n) + 1n);
    });
  });
}

function element(bytes: Uint8Array): Buffer {
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([size, bytes]);
}

export function spake2(role: 'joiner' | 'host', w: bigint, nonce = Point.Fn.fromBytes(p256.utils.randomSecretKey())) {
  const joiner = role === 'joiner';
  const local = Point.BASE.multiply(nonce).add((joiner ? M : N).multiply(w));
  const point = Buffer.from(local.toBytes(false)).toString('hex');
  return {
    point,
    finish(peerPoint: string, a: Buffer, b: Buffer, aad: Buffer) {
      if (!SPAKE_POINT.test(peerPoint)) throw new Error('Invalid SPAKE2 point.');
      const peer = Point.fromHex(peerPoint);
      const shared = peer.subtract((joiner ? N : M).multiply(w)).multiply(nonce);
      const transcript = Buffer.concat([
        element(a), element(b),
        element(joiner ? local.toBytes(false) : peer.toBytes(false)),
        element(joiner ? peer.toBytes(false) : local.toBytes(false)),
        element(shared.toBytes(false)), element(Point.Fn.toBytes(w)),
      ]);
      const key = createHash('sha256').update(transcript).digest().subarray(16);
      const confirmation = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0),
        Buffer.concat([Buffer.from('ConfirmationKeys'), aad]), 32));
      return {
        joiner: createHmac('sha256', confirmation.subarray(0, 16)).update(transcript).digest('hex'),
        host: createHmac('sha256', confirmation.subarray(16)).update(transcript).digest('hex'),
      };
    },
  };
}

export function sameHex(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

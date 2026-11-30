import { createHash, X509Certificate } from 'node:crypto';
import HTTPS from 'node:https';
import TLS from 'node:tls';
import type { IncomingMessage } from 'node:http';
import type { PeerEndpoint } from '../shared/types';
import { sameHex } from './spake2';

interface RequestOptions {
  pin?: string;
  data?: object;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export class PeerError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function connect(endpoint: PeerEndpoint, { pin, signal }: RequestOptions) {
  signal?.throwIfAborted();
  const socket = TLS.connect({
    host: endpoint.address, port: endpoint.port, rejectUnauthorized: false, minVersion: 'TLSv1.2',
  });
  const abort = () => socket.destroy(new PeerError(0, 'cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => socket.destroy(new PeerError(0, 'network-timeout')), 5500);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', resolve).once('error', reject);
    });
    const cert = new X509Certificate(socket.getPeerCertificate().raw);
    const now = Date.now();
    if (now < cert.validFromDate.getTime() || now > cert.validToDate.getTime()) throw new PeerError(0, 'identity-verification-failed');
    const actual = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    if (pin && !sameHex(pin, actual)) throw new PeerError(0, 'identity-verification-failed');
    return { socket, pin: actual };
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function requestPeer(endpoint: PeerEndpoint, route: string, options: RequestOptions = {}) {
  if (!options.pin && (options.headers || options.data)) throw new Error('An authenticated TLS key is required before sending data.');
  const data = options.data ? JSON.stringify(options.data) : undefined;
  const { socket, pin } = await connect(endpoint, options);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = HTTPS.request({
      host: endpoint.address, port: endpoint.port, path: route, method: data ? 'POST' : 'GET',
      createConnection: () => socket, signal: options.signal,
      headers: { 'Connection': 'close', 'User-Agent': 'FileHop Windows',
        ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
        ...options.headers,
      },
    }, (response) => {
      // The caller may attach its reader after a cancellation has already closed the socket.
      response.on('error', () => {});
      resolve(response);
    });
    req.once('error', reject);
    req.setTimeout(25_000, () => req.destroy(new PeerError(0, 'network-timeout')));
    req.end(data);
  }).catch((err: unknown) => { socket.destroy(); throw err; });
  return { response, pin };
}

export async function peerJson(endpoint: PeerEndpoint, route: string, options: RequestOptions = {}) {
  const { response, pin } = await requestPeer(endpoint, route, options);
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 256 * 1024) throw new PeerError(0, 'invalid-response');
      chunks.push(chunk);
    }
  } finally {
    if (!response.complete) response.destroy();
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new PeerError(response.statusCode ?? 0, 'invalid-response'); }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new PeerError(0, 'invalid-response');
  const body = value as Record<string, unknown>;
  const status = response.statusCode ?? 0;
  if (status !== 200 && status !== 202) throw new PeerError(status, typeof body.error === 'string' ? body.error : 'desktop-error');
  return { body, status, pin };
}

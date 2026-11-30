import type { IncomingMessage } from 'node:http';
import type { PeerEndpoint, RemoteFile, RemotePreview } from '../shared/types';
import { DIGEST } from './peer-protocol';
import { DesktopPeers } from './peers';
import { PeerError } from './peer-transport';

export const SHARE_ID = /^[A-Za-z0-9_-]{12}$/;
const IMAGE = /^image\/(?:jpeg|png|gif|webp|avif|bmp)$/;
const INTEGER = (value: unknown, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

export function remoteFile(value: unknown): RemoteFile {
  if (!value || typeof value !== 'object') throw new Error('The remote file details are invalid.');
  const { id, name, mime, size, version, sha256, updatedAt, status, preview } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !SHARE_ID.test(id) || typeof name !== 'string' || !name || name.length > 1024 ||
    typeof mime !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime) || !INTEGER(size) ||
    !INTEGER(version, 1) || typeof sha256 !== 'string' || (!(sha256 === '' && status !== 'available') && !DIGEST.test(sha256)) ||
    !INTEGER(updatedAt) || (status !== 'available' && status !== 'paused' && status !== 'missing')) {
    throw new Error('The remote file details are invalid.');
  }
  return { id, name, mime, size, version, sha256, updatedAt, status,
    preview: preview === 'text' && mime !== 'text/html' ? 'text' : preview === 'image' && IMAGE.test(mime) ? 'image' : null };
}

export function fileVersion(input: unknown): { id: string; version: number; sha256: string } {
  if (input && typeof input === 'object') {
    const { id, version, sha256 } = input as Record<string, unknown>;
    if (typeof id === 'string' && SHARE_ID.test(id) && INTEGER(version, 1) &&
      typeof sha256 === 'string' && DIGEST.test(sha256)) return { id, version, sha256 };
  }
  throw new Error('Select a verified file version.');
}

export function expectVersion(file: RemoteFile, expected: ReturnType<typeof fileVersion>): void {
  if (file.id !== expected.id || file.version !== expected.version || file.sha256 !== expected.sha256) {
    throw new Error('The computer has a different file version. Refresh its library.');
  }
  if (file.status !== 'available') throw new Error('The computer is currently unavailable or has paused this file.');
}

export function streamError(response: IncomingMessage): Error {
  const status = response.statusCode ?? 0;
  response.destroy();
  return new PeerError(status, status === 401 ? 'device-not-authorized' : status === 404 ? 'share-unavailable' :
    status === 412 || status === 416 ? 'version-changed' : status === 403 ? 'sharing-paused' :
      status === 503 ? 'source-unavailable' : 'unexpected-transfer-response');
}

export class RemoteFiles {
  constructor(private readonly peers: DesktopPeers) {}

  async library(peerId: string, manual?: PeerEndpoint): Promise<RemoteFile[]> {
    const peer = await this.peers.connect(peerId, manual);
    const files = new Map<string, RemoteFile>();
    for (let page = 0; page <= 100; page++) {
      const { body } = await this.peers.json(peer, `/v1/shares?page=${page}`);
      if (!Array.isArray(body.files) || body.files.length > 100) throw new Error('The computer returned an invalid library.');
      for (const value of body.files) {
        const file = remoteFile(value);
        files.set(file.id, file);
      }
      if (body.next === null) return [...files.values()];
      if (body.next !== page + 1) throw new Error('The computer returned an invalid library page.');
    }
    throw new Error('This library exceeds the supported page limit.');
  }

  async detail(peerId: string, shareId: string): Promise<RemoteFile> {
    if (!SHARE_ID.test(shareId)) throw new Error('Unknown shared file.');
    const peer = await this.peers.connect(peerId);
    const { body } = await this.peers.json(peer, `/v1/shares/${shareId}`);
    const file = remoteFile(body);
    if (file.id !== shareId) throw new Error('The file returned by the computer did not match the selection.');
    return file;
  }

  async preview(peerId: string, input: unknown): Promise<RemotePreview> {
    const version = fileVersion(input);
    const peer = await this.peers.connect(peerId);
    const detail = remoteFile((await this.peers.json(peer, `/v1/shares/${version.id}`)).body);
    expectVersion(detail, version);
    const limit = detail.preview === 'text' ? 64 * 1024 : 12 * 1024 * 1024;
    if (!detail.preview || (detail.preview === 'image' && detail.size > limit)) {
      throw new Error('This file cannot be previewed in FileHop.');
    }
    const partial = detail.size > limit;
    const { response } = await this.peers.stream(peer, `/v1/shares/${detail.id}/file?v=${detail.version}`, {
      'If-Match': `"${detail.sha256}"`, 'Accept-Encoding': 'identity',
      ...(partial ? { Range: `bytes=0-${limit - 1}` } : {}),
    }, AbortSignal.timeout(30_000));
    if (response.statusCode !== (partial ? 206 : 200)) throw streamError(response);
    if (response.headers.etag !== `"${detail.sha256}"` ||
      (partial && response.headers['content-range'] !== `bytes 0-${limit - 1}/${detail.size}`)) {
      response.destroy();
      throw new Error('The preview did not match the selected version.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw new Error('The preview exceeded its size limit.');
      chunks.push(chunk);
    }
    if (!response.complete || size !== Math.min(limit, detail.size)) throw new Error('The preview was interrupted.');
    return { mime: detail.preview === 'text' ? 'text/plain' : detail.mime, bytes: new Uint8Array(Buffer.concat(chunks)), truncated: partial };
  }
}

export function explainPeerError(error: unknown): string {
  if (error instanceof PeerError) {
    switch (error.code) {
      case 'device-not-authorized': return 'This computer has revoked the pairing.';
      case 'share-unavailable': return 'The file is no longer shared with this computer.';
      case 'sharing-paused': return 'The source computer has paused sharing.';
      case 'version-changed': return 'The source has changed. Choose its latest version.';
      case 'source-unavailable': return 'The source computer is preparing the file or the file is unavailable.';
      case 'identity-verification-failed': return 'The remote computer’s identity could not be verified.';
      case 'network-timeout': return 'The other computer stopped responding. Check the network and retry.';
      default: return 'The computer returned an unexpected response.';
    }
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (['ECONNREFUSED', 'ENETDOWN', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code ?? '')) {
    return 'The network connection ended. Check Wi-Fi and resume.';
  }
  return (error as Error).message || 'The operation could not be completed.';
}

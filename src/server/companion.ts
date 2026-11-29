import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { getResponder } from '@homebridge/ciao';
import { Devices, PairingError } from '../main/devices';
import { canReadShare, type ShareManager } from '../main/shares';
import type { FileHopServer } from './server';

const PAGE_SIZE = 100;

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const size = Number(req.headers['content-length']);
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' || !Number.isInteger(size) || size < 1 || size > 2048) {
    throw new PairingError(400, 'invalid-body');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value as Record<string, unknown>;
  }
  catch { throw new PairingError(400, 'invalid-body'); }
}

export class CompanionServer {
  private readonly tls: https.Server;
  private readonly sockets = new Set<Duplex>();
  private readonly reads = new Map<ServerResponse, string>();
  private responder: ReturnType<typeof getResponder> | null = null;
  private service: ReturnType<ReturnType<typeof getResponder>['createService']> | null = null;

  constructor(
    readonly registry: Devices,
    private manager: ShareManager,
    private shares: FileHopServer,
    private logFailure: (error: unknown) => void,
  ) {
    this.tls = https.createServer({
      key: registry.identity.key, cert: registry.identity.cert, minVersion: 'TLSv1.2',
      headersTimeout: 5000, requestTimeout: 10_000, keepAliveTimeout: 3000, maxHeaderSize: 8192,
    }, (req, res) => void this.request(req, res).catch((err: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (!(err instanceof PairingError)) this.logFailure(err);
      json(res, err instanceof PairingError ? err.status : 500,
        { error: err instanceof PairingError ? err.code : 'desktop-error' });
    }));
    this.tls.maxConnections = 64;
    this.tls.setTimeout(30_000, (socket) => socket.destroy());
    this.tls.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    registry.on('revoked', (id: string) => {
      for (const [res, device] of this.reads) if (device === id) res.destroy();
    });
  }

  async listen(address: string, preferred: number, discovery = true): Promise<number> {
    const first = preferred > 65535 ? 8766 : preferred;
    for (let port = first; port <= Math.min(first + 19, 65535); port++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const failed = (error: Error) => { this.tls.off('listening', ready); reject(error); };
          const ready = () => { this.tls.off('error', failed); resolve(); };
          this.tls.once('error', failed).once('listening', ready).listen(port, address);
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && first !== 0) continue;
        throw err;
      }
      const actual = (this.tls.address() as { port: number }).port;
      if (discovery) this.advertise(address, actual);
      return actual;
    }
    throw new Error('No available companion port.');
  }

  async stop(): Promise<void> {
    this.registry.disconnect();
    const responder = this.responder;
    const service = this.service;
    this.responder = null;
    this.service = null;
    if (service) await service.destroy().catch(this.logFailure);
    if (responder) await responder.shutdown().catch(this.logFailure);
    const stopped = new Promise<void>((resolve) => this.tls.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    await stopped;
  }

  private advertise(address: string, port: number): void {
    try {
      this.responder = getResponder();
      const id = this.registry.identity.id;
      const service = this.responder.createService({
        name: `FileHop-${id}`, hostname: `filehop-${id}`, type: 'filehop', port,
        txt: { id, v: '2', name: this.registry.name }, restrictedAddresses: [address], disabledIpv6: true,
      });
      this.service = service;
      const responder = this.responder;
      void service.advertise().catch((error) => {
        if (this.responder === responder) this.logFailure(error);
      });
    } catch (err) { this.logFailure(err); }
  }

  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://filehop.invalid');
    if (req.method === 'POST' && url.pathname === '/v1/pair') {
      await this.registry.pair(await body(req));
      return json(res, 200, this.info());
    }
    const invitations = this.registry.invitations;
    if (req.method === 'GET' && url.pathname === '/v2/pair/offer') return json(res, 200, invitations.offer());
    if (req.method === 'POST') {
      switch (url.pathname) {
        case '/v2/pair/begin': return json(res, 200, await invitations.begin(await body(req)));
        case '/v2/pair/verify': return json(res, 200, invitations.verify(await body(req)));
        case '/v2/pair/qr': return json(res, 200, invitations.qr(await body(req)));
        case '/v2/pair/commit': {
          const committed = await invitations.commit(await body(req));
          return json(res, committed ? 200 : 202, committed ? this.info() : { state: 'waiting' });
        }
        case '/v2/pair/cancel':
          invitations.withdraw(await body(req));
          return json(res, 200, {});
      }
    }
    const device = this.registry.authenticate(req.headers['x-filehop-device'], req.headers.authorization);
    if (!device) return json(res, 401, { error: 'device-not-authorized' });
    if (req.method === 'POST' && url.pathname === '/v2/session/revoke') {
      await this.registry.revoke(device.id);
      return json(res, 200, {});
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method-not-allowed' });
    if (url.pathname === '/v1/session') return json(res, 200, this.info());
    if (url.pathname === '/v1/shares') {
      const page = Number(url.searchParams.get('page') ?? '0');
      if (!Number.isSafeInteger(page) || page < 0 || page > 10000) return json(res, 400, { error: 'invalid-page' });
      const start = page * PAGE_SIZE;
      const all = this.manager.list().filter((share) => canReadShare(share, device.id));
      return json(res, 200, {
        files: all.slice(start, start + PAGE_SIZE).map((s) => this.shares.describe(s)),
        next: start + PAGE_SIZE < all.length ? page + 1 : null,
      });
    }
    const id = /^\/v1\/shares\/([A-Za-z0-9_-]{12})(\/file)?$/.exec(url.pathname);
    const share = id ? this.manager.get(id[1]) : undefined;
    if (!share || !canReadShare(share, device.id)) return json(res, 404, { error: 'share-unavailable' });
    if (!id![2]) return json(res, 200, this.shares.describe(share));
    if (!url.searchParams.has('v') && !req.headers['if-match']) return json(res, 428, { error: 'version-required' });
    this.reads.set(res, device.id);
    try { await this.shares.file(req, res, share, url.searchParams, () => device.current() && canReadShare(share, device.id), '', device.id); }
    finally { this.reads.delete(res); }
  }

  private info() { return { id: this.registry.identity.id, name: this.registry.name }; }
}

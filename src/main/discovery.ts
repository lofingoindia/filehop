import mdns from 'multicast-dns';
import { DEVICE_ID, peerEndpoint } from './peer-protocol';
import type { NearbyDevice } from '../shared/types';

// Browse the same DNS-SD service advertised by Ciao and resolved by Android NSD.
const SERVICE = '_filehop._tcp.local';
type Record = mdns.ResponsePacket['answers'][number];

export class PeerDiscovery {
  private running: { address: string; result: Promise<NearbyDevice[]> } | null = null;

  scan(address: string, ownId: string): Promise<NearbyDevice[]> {
    if (this.running?.address === address) return this.running.result;
    const result = this.browse(address, ownId).finally(() => {
      if (this.running?.result === result) this.running = null;
    });
    this.running = { address, result };
    return result;
  }

  private browse(address: string, ownId: string): Promise<NearbyDevice[]> {
    return new Promise((resolve) => {
      const multicast = mdns({ interface: address, bind: '0.0.0.0', reuseAddr: true });
      const records = new Map<string, Record>();
      const endpoints = new Map<string, NearbyDevice>();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(query);
        multicast.destroy();
        resolve([...endpoints.values()]);
      };
      const ask = () => multicast.query(SERVICE, 'PTR', (err) => { if (err) finish(); });
      const timer = setTimeout(finish, 2500);
      const query = setInterval(ask, 700);
      multicast.once('ready', ask).on('error', finish).on('response', (packet) => {
        for (const record of [...packet.answers, ...packet.additionals]) {
          if (record.type === 'OPT' || !record.ttl || typeof record.name !== 'string' ||
            !((record.type === 'PTR' && dnsName(record.name) === SERVICE) ||
              ((record.type === 'SRV' || record.type === 'TXT') && dnsName(record.name).endsWith('.' + SERVICE)) ||
              (record.type === 'A' && dnsName(record.name).startsWith('filehop-')))) continue;
          const key = record.type + ':' + dnsName(record.name) +
            (record.type === 'PTR' || record.type === 'A' ? ':' + record.data : '');
          if (records.has(key) || records.size < 256) records.set(key, record);
        }
        const values = [...records.values()];
        for (const ptr of values) {
          if (ptr.type !== 'PTR') continue;
          const service = dnsName(ptr.data);
          const srv = records.get('SRV:' + service);
          const txt = records.get('TXT:' + service);
          if (srv?.type !== 'SRV' || txt?.type !== 'TXT') continue;
          const parts = Array.isArray(txt.data) ? txt.data : [txt.data];
          const valuesByName = new Map<string, string>(parts.map((part) => {
            const text = Buffer.isBuffer(part) ? part.toString('utf8') : part;
            const split = text.indexOf('=');
            return [text.slice(0, split), text.slice(split + 1)];
          }));
          const id = valuesByName.get('id');
          if (valuesByName.get('v') !== '2' || !id || !DEVICE_ID.test(id) || id === ownId ||
            !service.startsWith('filehop-' + id)) continue;
          for (const a of values) {
            if (a.type !== 'A' || dnsName(a.name) !== dnsName(srv.data.target)) continue;
            const endpoint = peerEndpoint({ address: a.data, port: srv.data.port });
            if (!endpoint || endpoints.size >= 64) continue;
            const name = valuesByName.get('name')?.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100).trim() || 'FileHop';
            endpoints.set(`${id}:${a.data}:${srv.data.port}`, { ...endpoint, id, name });
          }
        }
      });
    });
  }
}

const dnsName = (name: string) => name.toLowerCase().replace(/\.$/, '');

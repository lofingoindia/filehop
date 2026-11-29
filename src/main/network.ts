import os from 'node:os';
import type { NetInterface } from '../shared/types';

// Adapters a phone on the home Wi-Fi can't reach: containers, VMs, VPNs, tunnels.
const VIRTUAL_NAME =
  /vEthernet|WSL|Hyper-V|Default Switch|docker|br-|veth|virbr|VirtualBox|vboxnet|VMware|VMnet|Npcap|Loopback|tailscale|zerotier|wireguard|wg\d|tun|tap|utun|ppp|ipsec|vpn|Radmin|Hamachi|Bluetooth|awdl|llw|bridge\d/i;
// OUI prefixes of virtual NICs: VMware, VirtualBox, Hyper-V, Parallels, Docker.
const VIRTUAL_MAC = /^(00:50:56|00:0c:29|00:05:69|00:1c:14|08:00:27|0a:00:27|00:15:5d|00:1c:42|02:42:)/i;
const LIKELY_LAN = /wi-?fi|wlan|wireless|ethernet|^en\d|^eth\d|^wl/i;

function isPrivate(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Private, non-loopback, non-link-local IPv4 addresses, best candidate first. */
export function listInterfaces(): NetInterface[] {
  const found: (NetInterface & { score: number })[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      const v4 = a.family === 'IPv4' || (a.family as unknown) === 4;
      if (!v4 || a.internal || a.address.startsWith('169.254.') || !isPrivate(a.address)) continue;
      const virtual = VIRTUAL_NAME.test(name) || VIRTUAL_MAC.test(a.mac);
      let score = virtual ? 0 : 10;
      if (LIKELY_LAN.test(name)) score += 5;
      if (/wi-?fi|wlan|wireless|^wl/i.test(name)) score += 1; // phones are on Wi-Fi
      if (a.address.startsWith('192.168.')) score += 2; // typical home router
      else if (a.address.startsWith('10.')) score += 1; // 172.16/12 is often Docker/WSL
      found.push({ name, address: a.address, virtual, score });
    }
  }
  return found.sort((x, y) => y.score - x.score).map(({ score: _s, ...i }) => i);
}

/** The user's chosen interface if it is still up, otherwise the best candidate. */
export function pickInterface(list: NetInterface[], preferred: string | null): NetInterface | null {
  return (preferred && list.find((i) => i.name === preferred)) || list.find((i) => !i.virtual) || null;
}

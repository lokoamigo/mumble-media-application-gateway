// Which hosts the server may contact for users. Every connection, redirects and the segments
// ffmpeg loads included, goes through resolveTarget and is then made to the address it returned,
// so a name cannot resolve to something else in between.
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { MediaError } from '../errors.ts';

const blocked = new net.BlockList();
for (const [range, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) blocked.addSubnet(range, bits, 'ipv4');
// Outside 2000::/3 nothing is public; inside it these ranges embed or stand for other networks
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [range, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(range, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return !blocked.check(address, 'ipv4');
  if (kind === 6) return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

export interface Target { address: string; family: number }

export class NetGuard {
  private readonly allowHosts: Set<string>;
  private readonly ownIps: string[];
  /** ownIps: public addresses of this machine that it does not know itself, as behind NAT */
  constructor(allowHosts: string[], ownIps: string[] = []) { this.allowHosts = new Set(allowHosts); this.ownIps = ownIps; }

  /** What this machine offers on its public address may be closed to the outside by a firewall, but not to itself. */
  private isOwn(address: string): boolean {
    return this.ownIps.includes(address) || Object.values(os.networkInterfaces()).some(list => list?.some(i => i.address === address));
  }

  /** An http(s) address a user gave, or that a server redirected to. */
  parse(raw: string, base?: string, max = 2048): URL {
    let url: URL;
    try { url = new URL(raw, base); } catch { throw new MediaError('bad-url'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new MediaError('bad-url', 'Only http and https are allowed');
    if (url.username || url.password) throw new MediaError('bad-url', 'Addresses with a password are not allowed');
    if (url.href.length > max) throw new MediaError('bad-url', 'The address is too long');
    url.hash = '';
    return url;
  }

  async resolve(hostname: string): Promise<Target> {
    const host = hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase().replace(/\.$/, '');
    const allowed = this.allowHosts.has(host);
    let found: Target[];
    if (net.isIP(host)) found = [{ address: host, family: net.isIP(host) }];
    else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        found = await Promise.race([
          lookup(host, { all: true }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS timeout')), 8000); })
        ]);
      } catch { throw new MediaError('unreachable', `${host} did not resolve`); }
      finally { clearTimeout(timer); }
    }
    if (!found.length) throw new MediaError('unreachable');
    // One private address among them is enough to refuse: which one is used must not be luck
    if (!allowed && found.some(t => !isPublicAddress(t.address) || this.isOwn(t.address))) throw new MediaError('blocked-address', `${host} is not a public address`);
    return found.find(t => t.family === 4) ?? found[0];
  }
}

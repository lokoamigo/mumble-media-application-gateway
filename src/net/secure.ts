// How ffmpeg reaches https without being allowed to open connections of its own. It would need the
// protocols tls and httpproxy for that, and a playlist can use those to connect to any address, past the
// guard. So it only gets plain http, always through the proxy, and https addresses are given to it as
// http://<host>.https.invalid:<port>/. The proxy turns them back and does TLS itself.
import net from 'node:net';
import { MediaError } from '../errors.ts';

const MARK = '.https.invalid';

/** The address of an http(s) resource as ffmpeg gets it. Nothing else is let through. */
export function forFfmpeg(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new MediaError('bad-url'); }
  if (url.protocol === 'http:') return url.href;
  if (url.protocol !== 'https:') throw new MediaError('bad-url', 'Only http and https are allowed');
  const host = url.hostname.startsWith('[') ? `v6-${url.hostname.slice(1, -1).replaceAll(':', '-')}` : url.hostname.replace(/\.$/, '');
  return new URL(`http://${host}${MARK}:${url.port || 443}${url.pathname}${url.search}`).href;
}

/** The real address behind one that ffmpeg asks for. */
export function fromFfmpeg(url: URL): URL {
  if (!url.hostname.endsWith(MARK)) return url;
  const name = url.hostname.slice(0, -MARK.length);
  const v6 = name.startsWith('v6-') ? name.slice(3).replaceAll('-', ':') : '';
  return new URL(`https://${net.isIPv6(v6) ? `[${v6}]` : name}:${url.port || 80}${url.pathname}${url.search}`);
}

/** Marks the https addresses in an HLS playlist; relative ones follow the address of the playlist. */
export const markPlaylist = (text: string, secure: boolean): string =>
  text.replace(/(^[ \t]*|URI=")(https:)?\/\/([^/?#\s"]+)/gim, (all, before: string, scheme: string | undefined, host: string) => {
    if (!scheme && !secure) return all;
    try { return `${before}http://${new URL(forFfmpeg(`https://${host}`)).host}`; } catch { return all; }
  });

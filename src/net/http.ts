// A small HTTP/1 GET over the guard. Node's own client refuses SHOUTcast's "ICY 200 OK" answers,
// and radio needs the body as an endless stream with the ICY metadata taken out.
import net from 'node:net';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { MediaError } from '../errors.ts';
import type { NetGuard } from './guard.ts';

export const USER_AGENT = 'mumble-media-application-gateway';
const MAX_HEAD = 32 * 1024;
const MAX_REDIRECTS = 5;

export interface Response { url: URL; status: number; headers: Map<string, string>; body: Readable; close(): void }

export function parseHead(text: string): { status: number; headers: Map<string, string> } | null {
  const [first, ...lines] = text.split(/\r?\n/);
  const m = /^(?:HTTP\/1\.[01]|ICY) (\d{3})/.exec(first);
  if (!m) return null;
  const headers = new Map<string, string>();
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { status: Number(m[1]), headers };
}

/** Takes chunked transfer coding off a body. */
export async function* dechunk(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let held: Buffer = Buffer.alloc(0);
  let left = -1; // bytes left of the current chunk; -1: a size line comes next
  for await (const data of source) {
    held = held.length ? Buffer.concat([held, data]) : data;
    for (;;) {
      if (left < 0) {
        const end = held.indexOf('\r\n');
        if (end < 0) { if (held.length > 1024) throw new MediaError('unreachable', 'Bad chunk'); break; }
        const line = held.subarray(0, end).toString('latin1').split(';')[0].trim();
        if (!/^[0-9a-f]{1,8}$/i.test(line)) throw new MediaError('unreachable', 'Bad chunk');
        held = held.subarray(end + 2);
        left = parseInt(line, 16);
        if (left === 0) return;
        left += 2; // the line break behind the chunk
      }
      if (!held.length) break;
      const take = held.subarray(0, left);
      const rest = left - take.length; // 0 to 2 may be the line break
      const payload = rest >= 2 ? take : take.subarray(0, Math.max(0, take.length - (2 - rest)));
      if (payload.length) yield payload;
      held = held.subarray(take.length);
      left = rest || -1;
    }
  }
}

function request(url: URL, address: string, headers: Record<string, string>, timeout: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const port = Number(url.port) || (secure ? 443 : 80);
    const name = url.hostname.replace(/^\[(.*)\]$/, '$1');
    const socket = secure
      ? tls.connect({ host: address, port, servername: net.isIP(name) ? undefined : name, checkServerIdentity: (_h, cert) => tls.checkServerIdentity(name, cert) })
      : net.connect({ host: address, port });
    let head: Buffer = Buffer.alloc(0);
    const fail = (e?: Error) => { clearTimeout(timer); socket.destroy(); reject(e instanceof MediaError ? e : new MediaError('unreachable', e?.message)); };
    const timer = setTimeout(() => fail(new Error('Timed out')), timeout);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = Object.entries({ Host: url.host, 'User-Agent': USER_AGENT, Accept: '*/*', Connection: 'close', ...headers });
      socket.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\n${lines.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    });
    socket.once('error', fail);
    socket.once('close', () => fail(new Error('Closed early')));
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      let end = head.indexOf('\r\n\r\n'), skip = 4;
      if (end < 0) { end = head.indexOf('\n\n'); skip = 2; }
      if (end < 0) { if (head.length > MAX_HEAD) fail(new Error('Too many headers')); return; }
      const parsed = parseHead(head.subarray(0, end).toString('latin1'));
      if (!parsed) return fail(new Error('Not an HTTP answer'));
      clearTimeout(timer);
      socket.off('data', onData);
      socket.removeAllListeners('close');
      socket.off('error', fail);
      socket.on('error', () => {}); // reported to the reader of the body
      socket.pause();
      const rest = head.subarray(end + skip);
      if (rest.length) socket.unshift(rest);
      const chunked = /chunked/i.test(parsed.headers.get('transfer-encoding') ?? '');
      const body = chunked ? Readable.from(dechunk(socket), { objectMode: false }) : socket;
      body.on('error', () => {});
      resolve({ url, ...parsed, body, close: () => { body.destroy(); socket.destroy(); } });
    };
    socket.on('data', onData);
  });
}

export async function get(guard: NetGuard, from: string, headers: Record<string, string> = {}, timeout = 10000): Promise<Response> {
  let url = guard.parse(from);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { address } = await guard.resolve(url.hostname);
    const answer = await request(url, address, headers, timeout);
    const location = answer.headers.get('location');
    if (answer.status >= 300 && answer.status < 400 && location) {
      answer.close();
      url = guard.parse(location, url.href);
      continue;
    }
    if (answer.status !== 200 && answer.status !== 206) {
      answer.close();
      throw new MediaError('unreachable', `${url.hostname} answered ${answer.status}`);
    }
    return answer;
  }
  throw new MediaError('unreachable', 'Too many redirects');
}

/** The first bytes of a body, at most `max`, within `timeout`. The rest stays unread. */
export async function peek(answer: Response, max: number, timeout = 8000): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => answer.body.destroy(), timeout);
  try {
    for await (const chunk of answer.body) {
      parts.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size >= max) break;
    }
  } catch { /* what arrived is enough to look at */ }
  finally { clearTimeout(timer); answer.close(); }
  return Buffer.concat(parts).subarray(0, max);
}

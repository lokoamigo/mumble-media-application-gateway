// The only way out for ffmpeg: a forward proxy on loopback that applies the guard to every
// connection, so redirects and playlist entries cannot reach private addresses either. It asks
// for a password so that other programs on the machine cannot use it. There is no CONNECT: https
// is done here, see secure.ts.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream/promises';
import type { NetGuard } from './guard.ts';
import { errorText } from '../errors.ts';
import { logger } from '../log.ts';
import { forFfmpeg, fromFfmpeg, markPlaylist } from './secure.ts';

const log = logger('proxy');
const IDLE = 30000;
const MAX_URL = 8192; // segments often carry long signatures
const MAX_PLAYLIST = 8 * 1024 * 1024;
const HLS = '#EXTM3U';

export interface GuardProxy { url: string; close(): void }

/** Hands an answer on to ffmpeg, with the addresses in it changed to ones it can use. */
async function relay(answer: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  let status = answer.statusCode ?? 0;
  if (status < 200 || status > 599) throw new Error(`Bad status ${status}`);
  const headers: http.OutgoingHttpHeaders = { ...answer.headers };
  const { location } = answer.headers;
  if (location) headers.location = forFfmpeg(new URL(location, url).href);
  if (url.protocol === 'https:' && answer.headers['set-cookie']) {
    headers['set-cookie'] = answer.headers['set-cookie'].map(c => c.replace(/(;\s*domain=)([^;\s]+)/i, '$1$2.https.invalid'));
  }

  const body = answer[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let start: Buffer = Buffer.alloc(0), ended = false;
  const more = async () => {
    const next = await body.next();
    if (next.done) ended = true; else start = start.length ? Buffer.concat([start, next.value]) : next.value;
  };
  while (!ended && start.length < HLS.length && HLS.startsWith(start.toString('latin1'))) await more();

  if (start.toString('latin1', 0, HLS.length) === HLS) {
    const parts = [start];
    let size = start.length;
    for (let next = ended ? null : await body.next(); next && !next.done; next = await body.next()) {
      parts.push(next.value);
      size += next.value.length;
      if (size > MAX_PLAYLIST) throw new Error('The playlist is too long');
    }
    const text = Buffer.from(markPlaylist(Buffer.concat(parts).toString('latin1'), url.protocol === 'https:'), 'latin1');
    for (const name of ['transfer-encoding', 'content-range', 'accept-ranges']) delete headers[name];
    if (status === 206) status = 200;
    res.writeHead(status, { ...headers, 'content-length': text.length }).end(text);
    return;
  }
  res.writeHead(status, headers);
  await pipeline(async function* () {
    if (start.length) yield start;
    for (let next = ended ? null : await body.next(); next && !next.done; next = await body.next()) yield next.value;
  }, res);
}

export async function startProxy(guard: NetGuard): Promise<GuardProxy> {
  const password = randomBytes(18).toString('hex');
  const expected = Buffer.from(`Basic ${Buffer.from(`media:${password}`).toString('base64')}`);
  const allowed = (req: http.IncomingMessage) => {
    const given = Buffer.from(String(req.headers['proxy-authorization'] ?? ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const server = http.createServer((req, res) => {
    if (!allowed(req)) { res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="media"', 'Content-Length': 0 }).end(); return; }
    void (async () => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(400).end(); return; }
      const url = fromFfmpeg(guard.parse(req.url ?? '', undefined, MAX_URL));
      const { address, family } = await guard.resolve(url.hostname);
      if (res.destroyed) return;
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const name = url.hostname.replace(/^\[(.*)\]$/, '$1'), secure = url.protocol === 'https:';
      const options = { host: address, family, port: Number(url.port) || (secure ? 443 : 80), method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false as const, timeout: IDLE };
      const out = secure ? https.request({ ...options, servername: net.isIP(name) ? '' : name }) : http.request(options);
      const fail = (e: unknown) => {
        log.debug(`${url.hostname}: ${errorText(e)}`);
        out.destroy();
        if (res.headersSent) res.destroy(); else res.writeHead(502).end();
      };
      out.on('response', answer => { answer.on('error', () => {}); relay(answer, res, url).catch(fail); });
      out.on('timeout', () => out.destroy(new Error('Timed out')));
      out.on('error', fail);
      res.on('close', () => out.destroy());
      out.end();
    })().catch(e => { log.warn(`refused ${req.url}: ${errorText(e)}`); if (!res.headersSent) res.writeHead(403).end(); });
  });

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://media:${password}@127.0.0.1:${port}`, close: () => { server.close(); server.closeAllConnections(); } };
}

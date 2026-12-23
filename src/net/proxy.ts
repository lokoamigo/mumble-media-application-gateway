// The only way out for ffmpeg: a forward proxy on loopback that applies the guard to every
// connection, so redirects and playlist entries cannot reach private addresses either. It asks
// for a password so that other programs on the machine cannot use it.
import http from 'node:http';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { NetGuard } from './guard.ts';
import { logger } from '../log.ts';

const log = logger('proxy');
const IDLE = 30000;

export interface GuardProxy { url: string; close(): void }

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
      const url = guard.parse(req.url ?? '');
      if (url.protocol !== 'http:' || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(400).end(); return; }
      const { address, family } = await guard.resolve(url.hostname);
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const out = http.request({ host: address, family, port: Number(url.port) || 80, method: req.method, path: `${url.pathname}${url.search}`, headers, agent: false, timeout: IDLE });
      out.on('response', answer => { res.writeHead(answer.statusCode ?? 502, answer.headers); answer.pipe(res); answer.on('error', () => res.destroy()); });
      out.on('timeout', () => out.destroy());
      out.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
      res.on('close', () => out.destroy());
      out.end();
    })().catch(e => { log.warn(`refused ${req.url}: ${(e as Error).message}`); if (!res.headersSent) res.writeHead(403).end(); });
  });

  server.on('connect', (req, client: net.Socket, head: Buffer) => {
    client.on('error', () => {});
    if (!allowed(req)) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="media"\r\nContent-Length: 0\r\n\r\n'); return; }
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? '');
    if (!m) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    guard.resolve(m[1]).then(({ address }) => {
      const out = net.connect({ host: address, port: Number(m[2]) }, () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (head.length) out.write(head);
        out.pipe(client);
        client.pipe(out);
      });
      const end = () => { out.destroy(); client.destroy(); };
      out.setTimeout(IDLE, end);
      out.on('error', end).on('close', end);
      client.on('close', end);
    }, e => { log.warn(`refused ${req.url}: ${(e as Error).message}`); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  });

  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://media:${password}@127.0.0.1:${port}`, close: () => { server.close(); server.closeAllConnections(); } };
}

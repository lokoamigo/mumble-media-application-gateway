// HTTP and WebSocket. Paths are matched from /v1/ on, so a reverse proxy may put the service
// under any path.
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import type { Config } from './config.ts';
import { errorText, MediaError } from './errors.ts';
import { logger } from './log.ts';
import type { Service } from './service.ts';
import { newId, type Store } from './store.ts';

const log = logger('http');
const MAX_SOCKETS = 2000;
const MAX_UPLOADS = 4;

const STATUS: Record<string, number> = { denied: 403, disabled: 403, 'files-off': 403, 'not-in-channel': 403, 'too-large': 413, 'storage-full': 507, 'library-full': 507, unsupported: 415, 'too-fast': 429 };

export function createServer(config: Config, service: Service, store: Store): http.Server {
  let uploads = 0;

  const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  };

  async function upload(req: http.IncomingMessage, res: http.ServerResponse, channel: number, name: string): Promise<void> {
    const client = service.byToken(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!client) return reply(res, 401, { error: 'denied' });
    const size = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(size) || size <= 0) return reply(res, 411, { error: 'bad-request' });
    if (uploads >= MAX_UPLOADS) throw new MediaError('too-fast');
    uploads++;
    const id = newId();
    const incoming = store.incomingPath(id);
    try {
      await service.mayUpload(client, channel, size);
      let seen = 0;
      const limit = new Transform({ transform(chunk, _e, done) { seen += chunk.length; done(seen > size ? new MediaError('too-large') : null, chunk); } });
      await pipeline(req, limit, createWriteStream(incoming, { mode: 0o600, flags: 'wx' }));
      if (seen !== size) throw new MediaError('bad-request');
      // Others may have filled the storage meanwhile
      await service.mayUpload(client, channel, size);
      await rename(incoming, store.filePath(id));
      try { reply(res, 201, await service.uploaded(client, channel, id, name)); }
      catch (e) { await rm(store.filePath(id), { force: true }); throw e; }
    } finally {
      uploads--;
      await rm(incoming, { force: true });
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Pages of any mumh5 site and the desktop app (file:) may call; what matters needs a token
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, PUT', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' }).end();
      return;
    }
    const path = /\/(v1\/.*|health)$/.exec(url.pathname)?.[1] ?? '';
    if (req.method === 'GET') {
      if (path === 'v1/capabilities') return reply(res, 200, service.capabilities());
      if (path === 'health') { const ok = service.capabilities().ready; return reply(res, ok ? 200 : 503, { ok }); }
      const art = /^v1\/art\/([A-Za-z0-9_-]{12})$/.exec(path)?.[1];
      if (art) {
        const file = store.artPath(art);
        const info = await stat(file).catch(() => null);
        if (!info) return reply(res, 404, { error: 'gone' });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': info.size, 'Cache-Control': 'private, max-age=31536000, immutable' });
        await pipeline(createReadStream(file), res);
        return;
      }
    }
    const channel = /^v1\/channels\/(\d{1,10})\/files$/.exec(path)?.[1];
    if (channel && req.method === 'PUT') return upload(req, res, Number(channel), (url.searchParams.get('name') ?? '').slice(0, 200) || 'file');
    reply(res, 404, { error: 'unknown-request' });
  }

  const listener: http.RequestListener = (req, res) => {
    handle(req, res).catch(e => {
      const code = e instanceof MediaError ? e.code : 'failed';
      if (code === 'failed' && !req.destroyed) log.warn(`${req.method} failed: ${errorText(e)}`);
      reply(res, STATUS[code] ?? (code === 'failed' ? 500 : 400), { error: code });
      req.resume();
    });
  };
  // Uploads of large files take longer than Node's default of five minutes
  const options = { requestTimeout: 6 * 3600e3, headersTimeout: 15000 };
  const server = config.tls
    ? https.createServer({ ...options, cert: readFileSync(config.tls.cert), key: readFileSync(config.tls.key) }, listener)
    : http.createServer(options, listener);

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req: http.IncomingMessage, socket, head) => {
    socket.on('error', () => {});
    // Not through URL, which throws on some addresses: nothing would catch that here
    if (!/\/v1\/ws$/.test((req.url ?? '').split('?')[0]) || sockets.clients.size >= MAX_SOCKETS) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
    sockets.handleUpgrade(req, socket, head, ws => service.connected(ws));
  });
  // Proxies close quiet connections, and a client that vanished must not count as a listener
  const waiting = new WeakSet<object>();
  const beat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (waiting.has(ws)) { ws.terminate(); continue; }
      waiting.add(ws);
      ws.once('pong', () => waiting.delete(ws));
      ws.ping();
    }
  }, 20000);
  beat.unref();
  return server as http.Server;
}

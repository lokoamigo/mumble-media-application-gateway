// Input that once ended or blocked the service, or got past the guard.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.ts';
import { ClockRun } from '../src/media/clock.ts';
import { inputArgs } from '../src/media/ffmpeg.ts';
import { isPublicAddress, NetGuard } from '../src/net/guard.ts';
import { startProxy } from '../src/net/proxy.ts';
import { forFfmpeg, fromFfmpeg, markPlaylist } from '../src/net/secure.ts';
import { TICKET_PREFIX } from '../src/protocol.ts';
import { createServer } from '../src/server.ts';
import { Service } from '../src/service.ts';
import { firstVariant, isOneStation, parsePlaylist } from '../src/sources/playlist.ts';
import { Prober } from '../src/sources/probe.ts';
import { Store } from '../src/store.ts';

const listen = (s: net.Server, host = '127.0.0.1') => new Promise<number>(r => s.listen(0, host, () => r((s.address() as AddressInfo).port)));
const noFfmpeg = spawnSync('ffprobe', ['-version']).error ? 'no ffprobe here' : false;

async function proxied(t: TestContext, guard: NetGuard, target: string, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const proxy = await startProxy(guard);
  t.after(() => proxy.close());
  const { port, username, password } = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method, path: target, agent: false, headers: { 'Proxy-Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` } }, res => {
      let body = '';
      res.on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body })).on('error', reject);
    }).on('error', reject).end();
  });
}

test('malformed requests are refused and the service goes on', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mmag-sec-'));
  const config = loadConfig({ MUMBLE_ICE_SECRET: 's', MEDIA_DATA_DIR: dir });
  let give: (ticket: string) => void;
  const ticket = new Promise<string>(r => { give = r; });
  const user = { session: 1, userid: -1, name: 'guest', channel: 0, identity: `mumh5-media:1:${'a'.repeat(32)}`, address: new Uint8Array() };
  const snapshot = { users: new Map([[1, user]]), channels: new Map([[0, { id: 0, name: 'Root', parent: -1 }]]) };
  const mumble = {
    snapshot, channel: async (id: number) => snapshot.channels.get(id), access: async () => ({ channelId: 0, permissions: 0, groups: new Map() }), certHash: async () => '',
    message: async (_: number, text: string) => give(JSON.parse(Buffer.from(text.slice(TICKET_PREFIX.length), 'base64url').toString()).ticket)
  };
  const store = new Store(dir), service = new Service(config, mumble, null, store, { proxy: '', prober: {} as Prober });
  const server = createServer(config, service, store), port = await listen(server);
  t.after(() => { service.shutdown(); server.close(); server.closeAllConnections(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const answer = await new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
    s.on('data', d => { resolve(String(d)); s.destroy(); }).on('error', reject);
  });
  assert.match(answer, /^HTTP\/1\.1 404/);

  service.onSnapshot(snapshot);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/any/path/v1/ws?x=1`), hello = JSON.stringify({ t: 'hello', v: 1, ticket: await ticket });
  const errors: string[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject).on('close', () => reject(new Error('closed'))).on('open', () => ws.send(hello));
    ws.on('message', d => {
      const m = JSON.parse(String(d));
      if (m.t === 'ready') for (const type of ['{"toString":null,"valueOf":null}', '[{"toString":null}]', 'null', '"nonsense"']) ws.send(`{"n":1,"channel":0,"t":${type}}`);
      if (m.t === 're' && errors.push(m.error) === 4) resolve();
    });
  });
  assert.deepEqual(errors, Array(4).fill('denied'));
});

test('long lines and lists do not block', () => {
  const start = performance.now();
  assert.equal(firstVariant(`#EXTM3U\n${'#EXT-X-STREAM-INF\n'.repeat(58000)}`), null);
  parsePlaylist(`#EXTM3U\n#EXTINF:${'1'.repeat(1e6)}\n`, 'http://x.example/');
  isOneStation(parsePlaylist(`#EXTM3U\n#EXTINF:-1,${'(#1'.repeat(3e5)}\nhttp://a.example/\n`, 'http://x.example/')!);
  assert.ok(performance.now() - start < 2000);
  assert.equal(firstVariant('#EXTM3U\nx.ts\n#EXT-X-STREAM-INF:BANDWIDTH=1\r\n# note\r\n\r\n low.m3u8\r\nhigh.m3u8'), 'low.m3u8');
});

test('answers no server should give do not end the proxy', async t => {
  const odd = net.createServer(c => { c.on('error', () => {}); c.once('data', () => c.end('HTTP/1.1 000 x\r\nContent-Length: 0\r\n\r\n')); });
  const port = await listen(odd);
  t.after(() => odd.close());
  const guard = new NetGuard(['127.0.0.1']);
  assert.equal((await proxied(t, guard, `http://127.0.0.1:${port}/`)).status, 502);
  assert.equal((await proxied(t, guard, 'http://127.0.0.1:99999/')).status, 403);
  assert.equal((await proxied(t, guard, 'http://127.0.0.2.https.invalid:443/')).status, 403, 'the guard sees the real host');
});

test('https addresses survive the way through ffmpeg', () => {
  for (const url of ['https://a.example/x?y=1', 'https://a.example:8443/', 'https://a.example:80/', 'https://[2606:4700::1111]/x', 'http://a.example/x', 'http://a.example:443/']) {
    const given = forFfmpeg(url);
    assert.ok(given.startsWith('http://'), given);
    assert.equal(fromFfmpeg(new URL(given)).href, url);
  }
  for (const bad of ['tcp://10.0.0.1:22', 'httpproxy://10.0.0.1:80/x', 'tls://a', 'file:///etc/passwd', 'x']) {
    assert.throws(() => forFfmpeg(bad), { code: 'bad-url' }, bad);
    assert.throws(() => inputArgs({ type: 'net', url: bad }), { code: 'bad-url' }, bad);
  }
  const args = inputArgs({ type: 'net', url: 'https://a.example/' });
  assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'http,tcp,crypto');
  const list = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://k.example/key"\nhttps://s.example/1.ts?u=https://z.example/\n//s.example/2.ts\n3.ts\n';
  assert.equal(markPlaylist(list, true), '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://k.example.https.invalid:443/key"\nhttp://s.example.https.invalid:443/1.ts?u=https://z.example/\nhttp://s.example.https.invalid:443/2.ts\n3.ts\n');
  assert.ok(markPlaylist(list, false).includes('\n//s.example/2.ts'));
});

test('the proxy changes playlists and redirects, and nothing else', async t => {
  const web = http.createServer((req, res) => {
    if (req.url === '/to') res.writeHead(302, { Location: 'https://b.example/x' }).end();
    else if (req.url === '/list') { res.writeHead(206, { 'Content-Range': 'bytes 0-1/2' }); res.write('#EXT'); setTimeout(() => res.end('M3U\nhttps://b.example/1.ts\n'), 20); }
    else res.end('# not a list\nhttps://b.example/');
  });
  const port = await listen(web), guard = new NetGuard(['127.0.0.1']);
  t.after(() => { web.close(); web.closeAllConnections(); });
  assert.equal((await proxied(t, guard, `http://127.0.0.1:${port}/to`)).headers.location, 'http://b.example.https.invalid:443/x');
  const list = await proxied(t, guard, `http://127.0.0.1:${port}/list`);
  assert.deepEqual([list.status, list.headers['content-range'], list.body], [200, undefined, '#EXTM3U\nhttp://b.example.https.invalid:443/1.ts\n']);
  assert.equal((await proxied(t, guard, `http://127.0.0.1:${port}/`)).body, '# not a list\nhttps://b.example/');
});

test('ffmpeg cannot be led past the guard by a playlist', { skip: noFfmpeg }, async t => {
  let reached = 0;
  const inside = net.createServer(c => { reached++; c.on('error', () => {}); c.destroy(); }), secret = await listen(inside, '127.0.0.1');
  let segment = '';
  const web = http.createServer((_q, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(`#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n${segment}\n#EXT-X-ENDLIST\n`));
  const port = await listen(web);
  // The name is allowed, the bare address is not
  const guard = new NetGuard(['localhost']), proxy = await startProxy(guard);
  t.after(() => { inside.close(); web.close(); web.closeAllConnections(); proxy.close(); });
  const prober = new Prober(loadConfig({ MUMBLE_ICE_SECRET: 's', MEDIA_FILES: 'on' }), guard, proxy.url);
  for (const scheme of ['http', 'https', 'tcp', 'tls', 'httpproxy', 'crypto+httpproxy', 'crypto:tcp']) {
    segment = `${scheme}://127.0.0.1:${secret}/x.ts`;
    await assert.rejects(prober.streams({ type: 'net', url: `http://localhost:${port}/l.m3u8` }), scheme);
  }
  await assert.rejects(prober.cover({ type: 'net', url: `tcp://127.0.0.1:${secret}` }), { code: 'bad-url' });
  assert.equal(reached, 0);
});

test('the public addresses of this machine are refused', async () => {
  await assert.rejects(new NetGuard([], ['1.1.1.1']).resolve('1.1.1.1'), { code: 'blocked-address' });
  assert.equal((await new NetGuard(['1.1.1.1'], ['1.1.1.1']).resolve('1.1.1.1')).address, '1.1.1.1');
  for (const i of Object.values(networkInterfaces()).flat()) if (i && isPublicAddress(i.address)) await assert.rejects(new NetGuard([]).resolve(i.address), { code: 'blocked-address' });
});

test('only a few covers are looked up at a time', async () => {
  const prober = new Prober(loadConfig({ MUMBLE_ICE_SECRET: 's' }), new NetGuard([]), '');
  let now = 0, most = 0, runs = 0;
  prober.streams = async () => { runs++; most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 1)); now--; throw new Error('no'); };
  await Promise.allSettled(Array.from({ length: 300 }, () => prober.cover({ type: 'file', path: '/x' })));
  assert.deepEqual([most, runs, now], [2, 102, 0]);
});

test('one listener cannot end a title or make it endless', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = (duration: number | null) => new ClockRun('x', duration, false, 5, () => 0, { started() {}, ended() {} });
  const known = clock(300), unknown = clock(null);
  assert.equal(known.report(1, { ready: true, duration: 1 }, 5), null);
  assert.equal(known.agreeLive(1, 5), false);
  known.report(2, { duration: 200 }, 5);
  assert.equal(known.report(3, { duration: 200 }, 5), 200);
  assert.equal(unknown.report(1, { duration: 1 }, 5), 1);
  assert.equal(unknown.report(2, { duration: 200 }, 5), 200);
  known.stop(); unknown.stop();

  // Coming back under a new session does not make one person several
  const again = clock(300);
  for (let session = 1; session <= 5; session++) {
    assert.equal(again.report(session, { ready: true, duration: 1 }, 5), null);
    assert.equal(again.agreeLive(session, 5), false);
    again.forget(session);
  }
  again.stop();
  const learned = clock(null);
  assert.equal(learned.report(1, { ready: true, duration: 200 }, 5), 200);
  learned.forget(1);
  assert.equal(learned.report(2, { duration: 1 }, 5), null, 'the length stays when the one who reported it left');
  learned.stop();
  let ended = false;
  const failing = new ClockRun('x', 300, false, 5, () => 0, { started() {}, ended() { ended = true; } });
  for (let session = 1; session <= 5; session++) { failing.report(session, { failed: true }, 5); failing.forget(session); }
  assert.equal(ended, false);
  failing.stop();
});

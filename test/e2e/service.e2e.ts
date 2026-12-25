// The whole service against a real Mumble server and, when given, a real mumpeer.
//   MUMBLE_TEST_HOST=127.0.0.1:64760 MUMBLE_SUPERUSER_PASSWORD=... MUMBLE_ICE=127.0.0.1:6503 MUMBLE_ICE_SECRET=... \
//   [MUMPEER_API=http://127.0.0.1:7481 MUMPEER_API_SECRET=...] npm run test:e2e
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RTCPeerConnection, useOPUS, useVP8 } from 'werift';
import { WebSocket } from 'ws';
import { hostPorts, withCandidates } from '../../src/media/peer.ts';
import { IDENTITY_PREFIX, TICKET_PREFIX, type ChannelView } from '../../src/protocol.ts';
import { RelayLink } from '../../src/relay/link.ts';
import { TestUser } from './mumble-client.ts';
import { makeMedia, serve } from './sources.ts';

const { MUMBLE_TEST_HOST, MUMBLE_SUPERUSER_PASSWORD, MUMBLE_ICE, MUMBLE_ICE_SECRET, MUMPEER_API, MUMPEER_API_SECRET } = process.env;
if (!MUMBLE_TEST_HOST || !MUMBLE_SUPERUSER_PASSWORD || !MUMBLE_ICE || !MUMBLE_ICE_SECRET) {
  console.log('Set MUMBLE_TEST_HOST, MUMBLE_SUPERUSER_PASSWORD, MUMBLE_ICE and MUMBLE_ICE_SECRET to run this test.');
  process.exit(0);
}
const [host, port] = MUMBLE_TEST_HOST.split(':');
const root = path.resolve(import.meta.dirname, '../..');
const dir = mkdtempSync(path.join(tmpdir(), 'mumble-media-e2e-'));
const LISTEN = 18470 + Math.floor(Math.random() * 1000);
const tag = Date.now() % 1e6;

async function until<T>(fn: () => T | Promise<T>, what: string, ms = 12000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) assert.fail(`Timed out: ${what}`);
    await delay(50);
  }
}
let at = Date.now();
const step = (name: string) => { console.log(`ok  ${name} (${Date.now() - at} ms)`); at = Date.now(); };

let service: ChildProcess | null = null;
async function startService(files = 'on'): Promise<void> {
  service = spawn(process.execPath, ['src/main.ts'], {
    cwd: root, stdio: ['ignore', process.env.VERBOSE ? 'inherit' : 'ignore', 'inherit'],
    env: {
      PATH: process.env.PATH, MEDIA_LOG: process.env.VERBOSE ? 'debug' : 'error', MEDIA_LISTEN: `127.0.0.1:${LISTEN}`, MEDIA_PUBLIC_URL: `http://127.0.0.1:${LISTEN}/media`, MEDIA_DATA_DIR: path.join(dir, 'data'),
      MEDIA_ALLOW_HOSTS: '127.0.0.1', MEDIA_FILES: files, MEDIA_DIRECT: 'on', MEDIA_MAX_CHANNELS: '2', MEDIA_MAX_UPLOAD_MB: '5',
      MUMBLE_ICE, MUMBLE_ICE_SECRET, ...(MUMPEER_API ? { MUMPEER_API, MUMPEER_API_SECRET } : {})
    }
  });
  await until(() => fetch(`http://127.0.0.1:${LISTEN}/health`).then(r => r.ok, () => false), 'the service to be ready');
}
async function stopService(): Promise<void> {
  const s = service!;
  service = null;
  const gone = new Promise(r => s.once('exit', r));
  s.kill('SIGTERM');
  assert.equal(await gone, 0);
}

class MediaClient {
  readonly user: TestUser;
  states = new Map<number, ChannelView>();
  ended: string[] = [];
  welcome: any;
  token = '';
  closed = 0;
  private ws!: WebSocket;
  private n = 0;
  private waiting = new Map<number, (m: any) => void>();
  constructor(user: TestUser) { this.user = user; }

  async connect(): Promise<this> {
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    this.user.pluginIdentity(IDENTITY_PREFIX + nonce);
    const message = await until(() => this.user.texts.map(t => t.from === null && t.text.startsWith(TICKET_PREFIX) ? JSON.parse(Buffer.from(t.text.slice(TICKET_PREFIX.length), 'base64url').toString()) : null).find(t => t?.n === nonce), 'a ticket');
    this.token = message.ticket;
    this.ws = new WebSocket(`${message.url.replace('http', 'ws')}/v1/ws`);
    this.ws.on('message', d => {
      const m = JSON.parse(String(d));
      if (m.t === 're') { this.waiting.get(m.n)?.(m); this.waiting.delete(m.n); }
      else if (m.t === 'welcome') this.welcome = m;
      else if (m.t === 'channel') this.states.set(m.state.id, m.state);
      else if (m.t === 'gone') this.states.delete(m.channel);
      else if (m.t === 'ended') this.ended.push(m.reason);
    });
    this.ws.on('close', code => { this.closed = code; });
    await new Promise((r, f) => this.ws.once('open', r).once('error', f));
    this.ws.send(JSON.stringify({ t: 'hello', v: 1, ticket: message.ticket }));
    await until(() => this.welcome, 'the welcome');
    return this;
  }
  async ask(t: string, m: object = {}): Promise<any> {
    const n = ++this.n;
    const answer = new Promise<any>(r => this.waiting.set(n, r));
    this.ws.send(JSON.stringify({ t, n, ...m }));
    const a = await Promise.race([answer, delay(30000).then(() => assert.fail(`no answer to ${t}`))]);
    if (!a.ok) throw Object.assign(new Error(a.error), { code: a.error });
    return a.result;
  }
  /** A control that depends on the state, made for the latest state. */
  control(channel: number, t: string, m: object = {}) { return this.ask(t, { channel, rev: this.states.get(channel)?.playRev, ...m }); }

  async listen(channel: number, route: 'direct' | 'relay') {
    const j = await this.ask('join', { channel, routes: [route] });
    assert.equal(j.route, route);
    let link: RelayLink | null = null;
    if (route === 'relay') {
      assert.ok(!j.sdp.includes('127.0.0.1') && j.sdp.includes('192.0.2.2'), 'only the made-up address');
      link = new RelayLink(j.relay, '', j.relay.token, this.user.identity, () => {});
      await link.open();
      await link.ready;
    }
    const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false, ...(link ? { iceInterfaceAddresses: { udp4: '127.0.0.1' } } : {}), codecs: { audio: [useOPUS()], video: [useVP8()] } });
    const got = { audio: 0, video: 0, bytes: 0, lost: 0, back: 0 };
    pc.onTrack.subscribe(track => {
      let seq = -1, ts = 0;
      track.onReceiveRtp.subscribe(p => {
        got[track.kind as 'audio' | 'video']++;
        got.bytes += p.payload.length;
        if (seq >= 0 && p.header.sequenceNumber !== ((seq + 1) & 0xffff)) got.lost++;
        if (seq >= 0 && ((p.header.timestamp - ts) | 0) < 0) got.back++;
        seq = p.header.sequenceNumber; ts = p.header.timestamp;
      });
    });
    await pc.setRemoteDescription({ type: 'offer', sdp: link ? withCandidates(j.sdp, [{ ip: '127.0.0.1', port: link.port }]) : j.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    const sdp = pc.localDescription!.sdp;
    if (link) link.connect(hostPorts(sdp)[0]);
    await this.ask('answer', { id: j.id, sdp });
    await until(() => pc.connectionState === 'connected', `${route} to connect`);
    return { got, close: async () => { await pc.close(); link?.close(); } };
  }
  close(): void { this.ws.close(); }
}

const users: TestUser[] = [];
const mumble = async (name: string, password = '') => { const u = await TestUser.join(host, Number(port), name, password); users.push(u); return u; };
let origin: Awaited<ReturnType<typeof serve>> | null = null;

try {
  makeMedia(dir);
  origin = await serve(dir);
  const admin = await mumble('SuperUser', MUMBLE_SUPERUSER_PASSWORD);
  const names = [`media-a-${tag}`, `media-b-${tag}`];
  for (const n of names) admin.createChannel(n);
  const [a, b] = await until(() => { const ids = names.map(n => admin.channels.get(n)); return ids.every(Boolean) ? ids as number[] : null; }, 'the channels');
  const [u1, u2, plain] = await Promise.all([mumble(`one-${tag}`), mumble(`two-${tag}`), mumble(`plain-${tag}`)]);
  await startService();
  step('service started');

  const capabilities = await (await fetch(`http://127.0.0.1:${LISTEN}/any/prefix/v1/capabilities`)).json() as any;
  assert.deepEqual([capabilities.service, capabilities.api], ['mumble-media-application-gateway', [1]]);
  const boss = await new MediaClient(admin).connect();
  const one = await new MediaClient(u1).connect();
  const two = await new MediaClient(u2).connect();
  assert.equal(boss.states.size, 0, 'the player is off by default');
  assert.equal(admin.users.size, 4, 'the service is no user on the server');
  assert.deepEqual(plain.texts, [], 'other clients get no messages');
  // A used ticket is worthless
  const again = new WebSocket(`ws://127.0.0.1:${LISTEN}/v1/ws`);
  again.on('open', () => again.send(JSON.stringify({ t: 'hello', v: 1, ticket: one.token })));
  assert.equal(await new Promise(r => again.on('close', r)), 4001);
  step('clients are recognized through Mumble');

  await assert.rejects(one.ask('settings.get', { channel: a }), { code: 'denied' });
  await assert.rejects(one.ask('settings.set', { channel: a, settings: { enabled: true } }), { code: 'denied' });
  assert.equal((await boss.ask('settings.get', { channel: a })).enabled, false);
  await boss.ask('settings.set', { channel: a, settings: { enabled: true, defaultVolume: 60 } });
  await until(() => one.states.has(a) && boss.states.has(a), 'the player to appear');
  assert.equal(one.states.has(b), false, 'only in that channel');
  assert.deepEqual(one.states.get(a)!.rights, { listen: true, control: false, queue: false, source: false, manage: false });
  await assert.rejects(boss.ask('settings.set', { channel: a, settings: { rules: { control: ['~all'] } } }), { code: 'bad-rule' });
  step('the player is switched on per channel');

  for (const u of [admin, u1, u2]) u.move(a);
  await delay(1300);
  const film = `${origin.url}/film.mp4`;
  await assert.rejects(one.ask('queue.add', { channel: a, url: film }), { code: 'denied' });
  for (const [url, code] of [['http://localhost:1/x', 'blocked-address'], [`${origin.url}/redirect-inside`, 'blocked-address'], ['http://169.254.169.254/latest', 'blocked-address'],
    ['file:///etc/passwd', 'bad-url'], [`${origin.url}/page`, 'unsupported'], [`${origin.url}/missing`, 'unreachable']]) {
    await assert.rejects(boss.ask('library.add', { channel: a, url }), { code }, url);
  }
  await assert.rejects(boss.ask('library.add', { channel: a, url: `${origin.url}/evil.m3u8` }), 'a playlist that points inside');
  step('unsafe sources are refused');

  await boss.ask('queue.add', { channel: a, url: film, play: true });
  await until(() => one.states.get(a)?.status === 'playing', 'the film to play');
  const s = one.states.get(a)!;
  assert.deepEqual([s.item?.title, s.item?.kind, s.item?.live, Math.round(s.item!.duration!), s.seekable, s.volume], ['Test film', 'video', false, 40, true, 60]);
  assert.equal(s.item?.url, undefined, 'addresses only for those who may add them');
  const l1 = await one.listen(a, 'direct');
  const l2 = await two.listen(a, MUMPEER_API ? 'relay' : 'direct');
  await until(() => [l1, l2].every(l => l.got.audio > 100 && l.got.video > 100), 'sound and picture on both routes');
  await until(() => one.states.get(a)?.listeners === 2 && one.states.get(a)?.viewers === 2, 'both to be counted');
  assert.deepEqual([l1.got.back, l2.got.back], [0, 0]);
  step(`two people watch, one over ${MUMPEER_API ? 'mumpeer' : 'the direct route'}`);
  await until(() => one.states.get(a)?.item?.art, 'a preview picture');
  const art = await fetch(`http://127.0.0.1:${LISTEN}/v1/art/${one.states.get(a)!.item!.art}`);
  assert.equal(art.headers.get('content-type'), 'image/jpeg');

  await two.ask('view', { video: false });
  await until(() => one.states.get(a)?.viewers === 1, 'one viewer');
  await delay(300);
  const seen = l2.got.video, heard = l2.got.audio;
  await delay(1000);
  assert.ok(l2.got.video === seen && l2.got.audio > heard + 30, 'sound alone goes on');
  await two.ask('view', { video: true });
  step('the picture can be left out');

  await assert.rejects(one.control(a, 'pause'), { code: 'denied' });
  const rev = boss.states.get(a)!.playRev;
  await boss.control(a, 'seek', { position: 25 });
  await assert.rejects(boss.ask('pause', { channel: a, rev }), { code: 'stale' });
  await until(() => one.states.get(a)?.status === 'playing' && one.states.get(a)!.position >= 25, 'the seek');
  await boss.control(a, 'pause');
  await until(() => one.states.get(a)?.status === 'paused', 'the pause');
  const paused = one.states.get(a)!.position;
  await delay(400);
  const still = l1.got.audio;
  await delay(700);
  assert.equal(l1.got.audio, still, 'silence while paused');
  await boss.control(a, 'play');
  await until(() => l1.got.audio > still + 20, 'it to go on');
  assert.ok(one.states.get(a)!.position >= paused && one.states.get(a)!.position < paused + 5);
  assert.equal(l1.got.back, 0, 'timestamps never jump back');
  step('pause, seek and stale commands');

  // The person who started it leaves the server
  boss.close();
  admin.move(0);
  await delay(1500);
  const before = l1.got.video;
  await delay(1000);
  assert.ok(l1.got.video > before + 10, 'goes on without them');
  assert.equal(one.states.get(a)?.status, 'playing');
  admin.move(a);
  const boss2 = await new MediaClient(admin).connect();
  await until(() => boss2.states.has(a), 'the state after coming back');
  step('goes on while others are there');

  await boss2.ask('queue.add', { channel: a, url: `${origin.icyUrl}/`, play: true });
  await until(() => one.states.get(a)?.item?.addon && one.states.get(a)?.status === 'buffering', 'the station to wait for a player');
  const r = one.states.get(a)!;
  assert.deepEqual([r.item?.title, r.item?.kind, r.item?.live, r.item?.duration, r.seekable, r.item?.addon], ['Test station', 'audio', true, null, false, { id: 'radio', name: 'Internet radio', key: `${origin.icyUrl}/` }]);
  await one.ask('report', { item: r.item!.id, ready: true });
  await until(() => one.states.get(a)?.status === 'playing', 'the clock');
  await until(() => origin!.radio.size === 0, 'the service to leave the station alone');
  await assert.rejects(boss2.ask('queue.add', { channel: a, addon: { id: 'radio', name: 'x' }, titles: [{ key: 'http://10.0.0.1/', title: 'x' }] }), { code: 'bad-request' });
  await assert.rejects(boss2.control(a, 'seek', { position: 3 }), { code: 'not-seekable' });
  step('a radio station plays in the clients');

  const add = (file: string) => boss2.ask('library.add', { channel: a, url: `${origin!.url}/${file}` });
  for (const f of ['song.mp3', 'tone.m4a', 'tone.aac', 'tone.ogg', 'tone.opus', 'tone.flac', 'tone.wav', 'clip.webm', 'hls/index.m3u8', 'redirect', 'station.pls']) assert.equal((await add(f)).added, 1, f);
  assert.equal((await add('list.m3u')).added, 2);
  const lib = await boss2.ask('library.get', { channel: a });
  assert.deepEqual([lib.items[0].title, lib.items[0].artist], ['Short song', 'The Testers']);
  assert.equal(lib.items.find((i: any) => i.url?.includes('hls')).live, false);
  assert.equal(lib.items.find((i: any) => i.title === 'Station').live, true);
  step('formats, HLS and playlists are recognized');

  await boss2.ask('queue.clear', { channel: a });
  const id = (title: string) => lib.items.find((i: any) => i.title === title || i.url?.endsWith(title)).id;
  for (const x of ['Short song', 'hls/index.m3u8', 'clip.webm']) await boss2.ask('queue.add', { channel: a, media: id(x) });
  await boss2.control(a, 'play');
  await until(() => one.states.get(a)?.item?.title === 'Short song' && one.states.get(a)?.status === 'playing', 'the song');
  await until(() => one.states.get(a)?.item?.title !== 'Short song' && one.states.get(a)?.status === 'playing', 'the next title by itself', 15000);
  await boss2.control(a, 'next');
  await until(() => one.states.get(a)?.status === 'playing' && one.states.get(a)!.item!.duration! < 9, 'the clip');
  await boss2.control(a, 'previous');
  await until(() => one.states.get(a)?.status === 'playing' && one.states.get(a)!.item!.duration! > 15, 'the HLS video again');
  const q = await boss2.ask('queue.get', { channel: a });
  await boss2.ask('queue.move', { channel: a, item: q.items[2].id, to: 0, rev: q.rev });
  await assert.rejects(boss2.ask('queue.move', { channel: a, item: q.items[2].id, to: 1, rev: q.rev }), { code: 'stale' });
  const { id: list } = await boss2.ask('playlist.create', { channel: a, name: 'Evening', fromQueue: true });
  step('queue, next and previous');

  const file = readFileSync(path.join(dir, 'song.mp3'));
  const put = (token: string, body: Buffer, name: string) => fetch(`http://127.0.0.1:${LISTEN}/media/v1/channels/${a}/files?name=${name}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: new Uint8Array(body) });
  assert.equal((await put('wrong', file, 'x.mp3')).status, 401);
  assert.equal((await put(one.welcome.token, file, 'x.mp3')).status, 403);
  assert.equal((await put(boss2.welcome.token, Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n'), 'x.mp3')).status, 415);
  assert.equal((await put(boss2.welcome.token, Buffer.alloc(6 * 1024 * 1024), 'x.mp3')).status, 413);
  const up = await put(boss2.welcome.token, file, 'song.mp3');
  assert.equal(up.status, 201);
  const uploaded = await up.json() as any;
  assert.equal(uploaded.file, true);
  assert.equal(readdirSync(path.join(dir, 'data/files')).length, 1, 'refused files are not kept');
  await boss2.ask('queue.add', { channel: a, media: uploaded.id, play: true });
  await until(() => one.states.get(a)?.status === 'playing' && one.states.get(a)!.item!.file, 'the uploaded file');
  await boss2.ask('library.remove', { channel: a, item: uploaded.id });
  await until(() => readdirSync(path.join(dir, 'data/files')).length === 0, 'the file to be deleted');
  step('uploads');

  // A title for an add-on: named by whoever adds it, played by the clients, here by the test
  const titles = [{ key: 'clip/1?x=y', title: 'From an add-on', artist: 'Someone' }], addon = { id: 'example', name: 'Example player' };
  assert.deepEqual(await boss2.ask('queue.add', { channel: a, addon, titles, play: true }), { added: 1 });
  await until(() => one.states.get(a)?.item?.addon && one.states.get(a)!.status === 'buffering', 'the title to wait for a player');
  const item = one.states.get(a)!.item!;
  assert.deepEqual([item.title, item.artist, item.duration, item.addon], ['From an add-on', 'Someone', null, { ...addon, key: 'clip/1?x=y' }]);
  await two.ask('report', { item: item.id, ready: true, duration: 201.6 });
  await until(() => one.states.get(a)?.status === 'playing' && one.states.get(a)!.item!.duration === 201.6, 'the clock and the length');
  await assert.rejects(boss2.ask('queue.add', { channel: a, addon: { id: '../x', name: 'x' }, titles }), { code: 'bad-request' });
  await assert.rejects(two.ask('queue.add', { channel: a, addon, titles }), { code: 'denied' });
  await boss2.ask('settings.set', { channel: a, settings: { addons: false } });
  await assert.rejects(boss2.ask('queue.add', { channel: a, addon, titles }), { code: 'addons-off' });
  await boss2.ask('settings.set', { channel: a, settings: { addons: true } });
  // Nothing comes from the server for it, and the steps below want sound
  await boss2.ask('queue.remove', { channel: a, item: item.id });
  await boss2.control(a, 'stop');
  step('a title for an add-on');

  // Leaving the channel ends listening and control, and the relay token with it
  u2.move(b);
  await until(() => two.ended.includes('left-channel'), 'listening to end');
  await assert.rejects(two.ask('join', { channel: a, routes: ['direct'] }), { code: 'not-in-channel' });
  // Someone who may control by a rule for their certificate
  await boss2.ask('settings.set', { channel: a, settings: { rules: { control: [`$${u1.identity.hash}`] }, maxVolume: 50 } });
  await until(() => one.states.get(a)?.rights.control, 'the new right');
  assert.equal(one.states.get(a)?.volume, 50);
  await one.ask('volume', { channel: a, value: 99 });
  await until(() => one.states.get(a)?.volume === 50, 'the limit');
  await one.control(a, 'pause');
  step('rights follow the channel and its rules');

  await l2.close();
  await stopService();
  await until(() => one.closed, 'the connection to end');
  await startService();
  const later = await new MediaClient(admin).connect();
  await until(() => later.states.has(a), 'the player after a restart');
  assert.equal(later.states.get(a)!.maxVolume, 50);
  assert.equal((await later.ask('library.get', { channel: a })).playlists[0].id, list);
  step('settings and lists survive a restart');

  // Without files the service only keeps the time: stations play in the clients, and what it once took stays put
  assert.equal((await put(later.welcome.token, file, 'kept.mp3')).status, 201);
  const all = (await later.ask('library.get', { channel: a })).items.length;
  await delay(1300);
  await stopService();
  await startService('off');
  const timer = await new MediaClient(admin).connect(), ear = await new MediaClient(u1).connect();
  await until(() => timer.states.has(a) && ear.states.has(a), 'the player without files');
  assert.deepEqual([timer.welcome.features.includes('files'), timer.welcome.routes, timer.welcome.uploadMb], [false, [], 0]);
  assert.deepEqual((await timer.ask('library.get', { channel: a })).items.map((i: any) => i.addon?.id ?? i.title), ['radio', 'First', 'Second'], 'the station, and entries of a list that nobody looked at');
  assert.equal((await put(timer.welcome.token, file, 'x.mp3')).status, 403);
  for (const f of ['song.mp3', 'film.mp4', 'hls/index.m3u8']) await assert.rejects(timer.ask('library.add', { channel: a, url: `${origin.url}/${f}` }), { code: 'files-off' }, f);
  await timer.ask('queue.clear', { channel: a });
  assert.equal((await ear.ask('join', { channel: a, routes: [] })).route, null);
  await until(() => timer.states.get(a)?.listeners === 1, 'the listener to be counted');
  // An entry of a list is looked at only when its turn comes: a file is passed over, a station plays
  await timer.ask('queue.add', { channel: a, url: `${origin.url}/mixed.m3u`, play: true });
  await until(() => ear.states.get(a)?.item?.addon?.key === `${origin!.url}/live/index.m3u8`, 'the station behind the file');
  await ear.ask('report', { item: ear.states.get(a)!.item!.id, ready: true });
  await until(() => ear.states.get(a)?.status === 'playing', 'the clock');
  // One person who comes back again and again does not become most of the listeners
  await timer.ask('queue.add', { channel: a, addon, titles, play: true });
  const long = (await until(() => { const i = ear.states.get(a)?.item; return i?.addon?.id === addon.id ? i : null; }, 'the title for an add-on')).id;
  await timer.ask('join', { channel: a, routes: [] });
  await ear.ask('report', { item: long, ready: true, duration: 200 });
  for (let i = 0; i < 3; i++) {
    const again = await mumble(`again-${tag}`);
    again.move(a);
    const guest = await new MediaClient(again).connect();
    await until(() => guest.states.get(a)?.listeners === 2 && guest.states.get(a)?.item?.id === long, 'the guest to be in the channel');
    await guest.ask('join', { channel: a, routes: [] });
    await guest.ask('report', { item: long, ready: true, duration: 1 });
    again.leave();
    await until(() => guest.closed && ear.states.get(a)?.listeners === 2, 'the guest to be gone');
  }
  assert.deepEqual([ear.states.get(a)?.item?.id, ear.states.get(a)?.item?.duration], [long, 200]);
  await timer.control(a, 'stop');
  await stopService();
  await startService();
  const full = await new MediaClient(admin).connect();
  await until(() => full.states.has(a), 'the player with files');
  const kept = (await full.ask('library.get', { channel: a })).items;
  assert.equal(kept.length, all);
  await full.ask('queue.clear', { channel: a });
  await full.ask('queue.add', { channel: a, media: kept.find((i: any) => i.file).id, play: true });
  await until(() => full.states.get(a)?.status === 'playing', 'the kept file');
  await full.control(a, 'stop');
  await full.ask('library.remove', { channel: a, item: kept.find((i: any) => i.file).id });
  await full.ask('queue.add', { channel: a, media: kept.find((i: any) => i.url?.includes('hls')).id });
  step('without files, and with them again');

  const back = await new MediaClient(u1).connect();
  await until(() => back.states.has(a), 'the player');
  // Nobody listens in this step: being in the channel is what counts
  await full.ask('repeat', { channel: a, mode: 'one' });
  await full.control(a, 'play');
  await until(() => full.states.get(a)?.status === 'playing', 'it to play');
  admin.move(0); u1.move(0);
  await delay(4000);
  u1.move(a);
  await delay(12000);
  assert.equal(full.states.get(a)?.status, 'playing', 'one person is there, and was away only for a moment');
  u1.move(0);
  await delay(7000);
  assert.equal(full.states.get(a)?.status, 'playing', 'time to come back');
  await until(() => full.states.get(a)?.status === 'paused', 'the pause in the empty channel');
  admin.move(a); u1.move(a);
  await delay(2500);
  assert.equal(full.states.get(a)?.status, 'paused', 'nothing starts by itself');
  step('plays until the channel is empty');

  await full.control(a, 'play');
  const l3 = await back.listen(a, 'direct');
  await until(() => l3.got.audio > 20, 'sound');
  await full.ask('settings.set', { channel: a, settings: { enabled: false } });
  await until(() => !back.states.has(a) && back.ended.includes('disabled'), 'the player to vanish');
  await delay(300);
  const quiet = l3.got.audio;
  await delay(500);
  assert.equal(l3.got.audio, quiet);
  await assert.rejects(back.ask('join', { channel: a, routes: ['direct'] }), { code: 'disabled' });
  step('switching off ends everything');

  admin.removeChannel(a);
  await until(() => !admin.channels.has(names[0]), 'the channel to go');
  await delay(1500);
  await assert.rejects(full.ask('settings.get', { channel: a }), { code: 'denied' });
  assert.equal(readdirSync(path.join(dir, 'data/art')).length, 0, 'covers are gone with the channel');
  admin.removeChannel(b);
  // Whoever leaves Mumble loses the connection to the service
  u1.leave();
  await until(() => back.closed === 4001, 'the end with the Mumble session');
  step('nothing is left of a removed channel');
  await l1.close(); await l3.close();
  await stopService();
  console.log('All steps passed');
} finally {
  (service as ChildProcess | null)?.kill('SIGKILL');
  origin?.close();
  for (const u of users) u.leave();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);

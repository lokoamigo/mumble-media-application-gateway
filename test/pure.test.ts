import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rightsOf, validRule, type ChannelAccess } from '../src/access.ts';
import { nonceOf, Tickets } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { encodeArgs } from '../src/media/ffmpeg.ts';
import { withCandidates } from '../src/media/peer.ts';
import { rtpInfo, RtpJoiner } from '../src/media/rtp.ts';
import { defaultSettings, emptyDoc } from '../src/model.ts';
import { isPublicAddress, NetGuard } from '../src/net/guard.ts';
import { dechunk, parseHead } from '../src/net/http.ts';
import { TICKET_PREFIX } from '../src/protocol.ts';
import { linkIdentity } from '../src/relay/cert.ts';
import { isHls, isOneStation, parsePlaylist } from '../src/sources/playlist.ts';
import { nameFromUrl, pickStreams } from '../src/sources/probe.ts';
import { Store, tidy } from '../src/store.ts';
import { addonTitles } from '../src/validate.ts';

test('only public addresses count as public', () => {
  for (const a of ['1.1.1.1', '93.184.216.34', '2606:4700::1111']) assert.ok(isPublicAddress(a), a);
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) assert.ok(!isPublicAddress(a), a);
});

test('addresses users give are checked', async () => {
  const guard = new NetGuard(['radio.lan', '127.0.0.5']);
  for (const bad of ['file:///etc/passwd', 'ftp://a/b', 'gopher://a', 'nonsense', 'http://user:pw@a.example/', `http://a.example/${'x'.repeat(2100)}`]) assert.throws(() => guard.parse(bad), { code: 'bad-url' }, bad);
  assert.equal(guard.parse('/x', 'https://a.example/b').href, 'https://a.example/x');
  // Spellings of loopback that URL turns into 127.0.0.1
  for (const host of ['127.0.0.1', '[::1]', '2130706433', '0x7f.1', 'localhost']) await assert.rejects(guard.resolve(guard.parse(`http://${host}/`).hostname), { code: 'blocked-address' }, host);
  assert.equal((await guard.resolve('127.0.0.5')).address, '127.0.0.5');
});

test('chunked bodies come out whole, however they are cut', async () => {
  const wire = Buffer.from('5\r\nhello\r\n1;x=y\r\n \r\n6\r\nworld!\r\n0\r\n\r\n');
  for (const size of [1, 2, 3, 7, 100]) {
    const parts = async function* () { for (let i = 0; i < wire.length; i += size) yield wire.subarray(i, i + size); };
    const out: Buffer[] = [];
    for await (const d of dechunk(parts())) out.push(d);
    assert.equal(Buffer.concat(out).toString(), 'hello world!', `cut every ${size}`);
  }
});

test('SHOUTcast answers are understood', () => {
  const head = parseHead('ICY 200 OK\r\nicy-name: My: Radio\r\nIcy-MetaInt:16')!;
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('icy-name'), 'My: Radio');
  assert.equal(head.headers.get('icy-metaint'), '16');
  assert.equal(parseHead('SSH-2.0-OpenSSH'), null);
});

test('playlists', () => {
  const m3u = parsePlaylist('#EXTM3U\n#EXTINF:123,Artist - Song\nsong.mp3\n#EXTINF:-1 tvg-id="x",Radio\nhttp://r.example/live\n', 'https://a.example/lists/x.m3u')!;
  assert.deepEqual(m3u, [{ url: 'https://a.example/lists/song.mp3', title: 'Artist - Song', duration: 123 }, { url: 'http://r.example/live', title: 'Radio', duration: null }]);
  assert.equal(isOneStation(m3u), false);
  const pls = parsePlaylist('[playlist]\nNumberOfEntries=2\nFile1=http://a.example/1\nTitle1=(#1 - 3/100) Station\nLength1=-1\nFile2=http://b.example/2\nTitle2=(#2 - 5/100) Station\n', 'http://x.example/')!;
  assert.deepEqual(pls.map(e => e.url), ['http://a.example/1', 'http://b.example/2']);
  assert.equal(isOneStation(pls), true);
  assert.ok(isHls('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\na.ts'));
  assert.ok(!isHls('#EXTM3U\n#EXTINF:4,x\na.mp3'));
  assert.equal(parsePlaylist('just some text', 'http://x.example/'), null);
});

test('the streams to play', () => {
  const s = pickStreams({
    format: { duration: '12.5', tags: { TITLE: 'T' } },
    programs: [{ streams: [{ index: 0 }, { index: 1 }] }, { streams: [{ index: 2 }, { index: 3 }] }],
    streams: [{ index: 0, codec_type: 'video', height: 1080 }, { index: 1, codec_type: 'audio' }, { index: 2, codec_type: 'video', height: 720 }, { index: 3, codec_type: 'audio' }]
  }, 720);
  assert.deepEqual([s.video, s.audio, s.duration, s.title], [2, 3, 12.5, 'T']);
  const cover = pickStreams({ streams: [{ index: 0, codec_type: 'audio' }, { index: 1, codec_type: 'video', height: 500, disposition: { attached_pic: 1 } }] }, 720);
  assert.deepEqual([cover.video, cover.cover, cover.audio], [null, 1, 0]);
  assert.equal(nameFromUrl('https://a.example/x/My_Song.mp3?k=1'), 'My Song');
});

test('rights from groups and permissions', () => {
  const access = (permissions: number): ChannelAccess => ({ channelId: 3, permissions, groups: new Map([['dj', new Set([7])]]) });
  const rules = { ...defaultSettings().rules, control: ['dj'], listen: ['auth'], source: ['$' + 'ab'.repeat(20)] };
  const who = (userId: number, hash = '', channelId = 3) => ({ userId, hash, channelId });
  assert.deepEqual(rightsOf(rules, who(7), access(0)), { listen: true, control: true, queue: false, source: false, manage: false });
  assert.deepEqual(rightsOf(rules, who(-1), access(0)), { listen: false, control: false, queue: false, source: false, manage: false });
  assert.equal(rightsOf(rules, who(-1, 'ab'.repeat(20)), access(0)).source, true);
  assert.equal(rightsOf(rules, who(-1), access(0x10)).queue, true);
  for (const r of [rightsOf(rules, who(-1), access(1)), rightsOf(rules, who(0), access(0))]) assert.ok(Object.values(r).every(Boolean));
  // An unregistered person has the id -1, which must never match a group's members
  assert.equal(rightsOf({ ...rules, control: ['x'] }, who(-1), { ...access(0), groups: new Map([['x', new Set([-1])]]) }).control, false);
  for (const ok of ['all', 'dj', 'perm:Enter', '$' + 'a'.repeat(40), 'Größe 1']) assert.ok(validRule(ok), ok);
  for (const bad of ['', '~in', '!dj', '#token', 'perm:Nope', 'perm:toString', '$12', 3, null]) assert.ok(!validRule(bad), String(bad));
});

test('a ticket belongs to one session and works once', async () => {
  const sent: [number, string][] = [];
  let now = 1000;
  const tickets = new Tickets('https://m.example', async (s, t) => { sent.push([s, t]); }, () => now);
  const user = (session: number, identity: string) => [session, { session, userid: 1, name: 'x', channel: 0, address: new Uint8Array(), identity }] as const;
  const nonce = 'a'.repeat(32);
  tickets.scan(new Map([user(1, `mumh5-media:1:${nonce}`), user(2, 'some game'), user(3, 'mumh5-media:1:short')]));
  tickets.scan(new Map([user(1, `mumh5-media:1:${nonce}`)]));
  assert.equal(sent.length, 1);
  const read = (i: number) => JSON.parse(Buffer.from(sent[i][1].slice(TICKET_PREFIX.length), 'base64url').toString());
  assert.equal(read(0).n, nonce);
  assert.deepEqual(tickets.redeem(read(0).ticket), { session: 1, nonce });
  assert.equal(tickets.redeem(read(0).ticket), null);
  tickets.scan(new Map([user(1, `mumh5-media:1:${'b'.repeat(32)}`)]));
  now += 61000;
  assert.equal(tickets.redeem(read(1).ticket), null, 'too old');
  assert.equal(tickets.redeem(undefined), null);
  // Asking over and over does not make the server flood the session
  sent.length = 0;
  for (let i = 0; i < 30; i++) tickets.scan(new Map([user(1, `mumh5-media:1:${i.toString(16).padStart(32, '0')}`)]));
  assert.ok(sent.length <= 8);
  assert.equal(nonceOf({ identity: `mumh5-media:1:${nonce}x` }), null);
});

test('runs follow one another without a jump back', () => {
  const packet = (seq: number, ts: number) => { const b = Buffer.alloc(20); b[0] = 0x80; b[1] = 111; b.writeUInt16BE(seq, 2); b.writeUInt32BE(ts >>> 0, 4); b.writeUInt32BE(5, 8); return b; };
  const j = new RtpJoiner(48000);
  const send = (seq: number, ts: number) => { const b = packet(seq, ts); j.apply(b, rtpInfo(b)!); return rtpInfo(b)!; };
  j.begin(1000);
  const a = send(65535, 0xffffffff), b = send(0, 959);
  assert.equal(a.ts, 48000);
  assert.equal(b.ts, 48960);
  assert.equal(b.seq, (a.seq + 1) & 0xffff);
  j.begin(1005); // sooner than the last run's end
  const c = send(400, 77);
  assert.equal(c.seq, b.seq + 1);
  assert.ok(c.ts > b.ts);
  assert.equal(rtpInfo(Buffer.from([0x80, 200, ...new Array(30).fill(0)])), null, 'RTCP');
});

test('candidates are replaced in every section', () => {
  const sdp = 'v=0\r\nm=audio 9 X 111\r\nc=IN IP4 0.0.0.0\r\na=candidate:1 1 udp 1 10.0.0.5 4000 typ host\r\na=mid:0\r\na=end-of-candidates\r\nm=video 9 X 96\r\nc=IN IP4 0.0.0.0\r\na=mid:1\r\n';
  const out = withCandidates(sdp, [{ ip: '192.0.2.2', port: 40000 }]);
  assert.ok(!out.includes('10.0.0.5'));
  assert.equal(out.match(/192\.0\.2\.2 40000 typ host/g)?.length, 2);
});

test('link certificates are valid and all different', () => {
  const a = linkIdentity(), b = linkIdentity();
  const cert = new X509Certificate(a.cert);
  assert.ok(cert.verify(cert.publicKey));
  assert.equal(createHash('sha1').update(cert.raw).digest('hex'), a.hash);
  assert.notEqual(a.hash, b.hash);
  assert.ok(new Date(cert.validFrom) < new Date() && new Date(cert.validTo) > new Date());
});

test('configuration', () => {
  const base: Record<string, string> = { MEDIA_FILES: 'on', MUMBLE_ICE_SECRET: 's' };
  const c = loadConfig(base);
  assert.equal(c.direct, true);
  assert.equal(loadConfig({ ...base, MEDIA_PUBLIC_URL: 'https://a.example/media/' }).publicUrl, 'https://a.example/media');
  assert.equal(loadConfig({ ...base, MUMPEER_API: 'http://127.0.0.1:7480', MUMPEER_API_SECRET: 'x' }).direct, false, 'the relay alone unless asked');
  for (const bad of [{}, { ...base, MEDIA_PUBLIC_URL: 'http://a.example' }, { ...base, MEDIA_DIRECT: 'off' }, { ...base, MUMPEER_API: 'http://10.0.0.1:7480', MUMPEER_API_SECRET: 'x' },
    { ...base, MUMPEER_API: 'https://10.0.0.1:7480', MUMPEER_API_SECRET: 'x' }, { ...base, MEDIA_UDP_PORTS: '5-1' }, { ...base, MEDIA_MAX_CHANNELS: 'many' }]) assert.throws(() => loadConfig(bad));
});

test('without files there is no way for media, and none is asked for', () => {
  const c = loadConfig({ MUMBLE_ICE_SECRET: 's', MUMPEER_API: 'http://127.0.0.1:7480', MUMPEER_API_SECRET: 'x', MEDIA_DIRECT: 'on' });
  assert.deepEqual([c.files, c.direct, c.relay], [false, false, null]);
});

test('ffmpeg only gets the protocols its input needs', () => {
  const args = (input: Parameters<typeof encodeArgs>[1]['input']) => encodeArgs(loadConfig({ MUMBLE_ICE_SECRET: 's' }), { input, seek: 0, audio: { index: 0, port: 1, ssrc: 1 }, video: null });
  const file = args({ type: 'file', path: '/x' });
  assert.equal(file[file.indexOf('-protocol_whitelist') + 1], 'file');
  const net = args({ type: 'net', url: 'http://a' });
  assert.ok(!net[net.indexOf('-protocol_whitelist') + 1].split(',').includes('file'));
});

test('titles for an add-on are checked', () => {
  const addon = { id: 'example', name: 'Example' }, titles = [{ key: 'a:1', title: ' One\n', duration: 12.5 }, { key: 'b', title: 'Two', live: true, duration: 5, kind: 'audio' }];
  const [one, two] = addonTitles({ addon, titles });
  assert.deepEqual(one, { source: { type: 'addon', addon: 'example', name: 'Example', key: 'a:1' }, title: 'One', artist: '', kind: 'video', live: false, duration: 12.5, art: null, probed: true });
  assert.deepEqual([two.live, two.duration, two.kind], [true, null, 'audio']);
  for (const bad of [{ titles }, { addon }, { addon, titles: [] }, { addon, titles: Array(201).fill(titles[0]) }, { addon: { id: 'A', name: 'x' }, titles }, { addon: { id: 'a' }, titles }, { addon, titles: [null] },
    { addon, titles: [{ key: 'a b', title: 'x' }] }, { addon, titles: [{ key: 'a' }] }, { addon, titles: [{ key: 'a', title: 'x', duration: -1 }] }]) assert.throws(() => addonTitles(bad as any), { code: 'bad-request' });
});

test('saved titles of an unknown kind are left out', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mmag-store-'));
  try {
    const store = new Store(dir), item = (id: string, source: object) => ({ id, source, title: id, artist: '', kind: 'video', live: false, duration: null, art: null, probed: true, by: 'x' });
    const old = item('old', { type: 'other', video: 'x' }), url = item('url', { type: 'url', url: 'http://x/' });
    store.save({ id: 1, name: 'a', parent: 0, doc: { ...emptyDoc(), queue: [old, url], library: [old], playlists: [{ id: 'p', name: 'p', items: [old, url] }], current: 'old', position: 9 } as any });
    const { doc } = store.load(true)[0];
    assert.deepEqual([doc.queue.map(i => i.id), doc.library, doc.playlists[0].items.map(i => i.id), doc.current, doc.position], [['url'], [], ['url'], null, 0]);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the volume for everyone that older builds saved is dropped', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mmag-store-'));
  try {
    const store = new Store(dir), base = emptyDoc();
    store.save({ id: 1, name: 'a', parent: 0, doc: { ...base, volume: 20, settings: { ...base.settings, enabled: true, defaultVolume: 60, maxVolume: 50 } } as any });
    assert.deepEqual(store.load(true)[0].doc, { ...base, settings: { ...base.settings, enabled: true } });
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without files what needs them is put aside, and comes back', () => {
  const m = (id: string, source: object, over = {}) => ({ id, source, title: id, artist: '', kind: 'audio', live: false, duration: null, art: null, probed: true, by: 'x', ...over });
  const file = m('file', { type: 'file', file: 'f' }), url = m('url', { type: 'url', url: 'http://x/a.mp3' }), entry = m('entry', { type: 'url', url: 'http://x/b' }, { probed: false });
  const station = m('station', { type: 'url', url: 'http://x/live' }, { live: true });
  const doc = { ...emptyDoc(), queue: [file, station, entry], library: [url, station], playlists: [{ id: 'p', name: 'p', items: [file, entry] }], current: 'file', position: 5 } as any;
  const off = tidy(doc, false);
  assert.deepEqual([off.queue.map(i => i.id), off.library.map(i => i.id), off.playlists[0].items.map(i => i.id), off.current], [['station', 'entry'], ['station'], ['entry'], null]);
  assert.deepEqual(off.queue[0].source, { type: 'addon', addon: 'radio', name: 'Internet radio', key: 'http://x/live' });
  assert.deepEqual(tidy(structuredClone(off), false), off, 'a second start changes nothing');
  const on = tidy(off, true);
  assert.deepEqual([on.queue.map(i => i.id), on.library.map(i => i.id), on.playlists[0].items.map(i => i.id), on.withheld], [['station', 'entry', 'file'], ['station', 'url'], ['entry', 'file'], undefined]);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClockRun } from '../src/media/clock.ts';
import { MediaError } from '../src/errors.ts';
import type { NetGuard } from '../src/net/guard.ts';
import { parseApiPage, parseFeed, parseYouTube, YouTube } from '../src/sources/youtube.ts';

const id = 'J7p4bzqLvCw', list = 'PLMC9KNkIncKtPzgY-5rmhvj7fax8fdxoj';
const code = (c: string) => (e: unknown) => e instanceof MediaError && e.code === c;

test('addresses of YouTube and YouTube Music', () => {
  for (const url of [`https://music.youtube.com/watch?v=${id}&si=x`, `https://www.youtube.com/watch?v=${id}&list=${list}`, `https://youtu.be/${id}?t=3`, `https://m.youtube.com/shorts/${id}`, `https://www.youtube-nocookie.com/embed/${id}`, `https://music.youtube.com/watch?v=${id}&list=RDAMVM${id}`])
    assert.deepEqual(parseYouTube(url), { video: id }, url);
  assert.deepEqual(parseYouTube(`https://music.youtube.com/playlist?list=${list}`), { list });
  for (const url of ['https://example.com/watch?v=' + id, 'https://notyoutube.com/watch?v=' + id, 'https://youtube.com.evil.example/watch?v=' + id, 'nothing', 'ftp://youtube.com/watch?v=' + id]) assert.equal(parseYouTube(url), null, url);
  for (const url of ['https://www.youtube.com/', 'https://www.youtube.com/watch?v=short', 'https://music.youtube.com/playlist?list=LM', 'https://www.youtube.com/playlist?list=RDCLAK5uy_abcdefgh']) assert.throws(() => parseYouTube(url), code('unsupported'), url);
});

test('names from oEmbed, and titles that may not be embedded', async () => {
  const asked: string[] = [];
  const yt = new YouTube(null as unknown as NetGuard, '', async url => { asked.push(url); return JSON.stringify({ title: 'Blinding Lights', author_name: 'The Weeknd - Topic' }); });
  const { media: [m], partial } = await yt.find({ video: id });
  assert.deepEqual([m.title, m.artist, m.duration, m.source, partial], ['Blinding Lights', 'The Weeknd', null, { type: 'youtube', video: id }, false]);
  assert.match(asked[0], /^https:\/\/www\.youtube\.com\/oembed\?/);
  const refused = (status: number) => new YouTube(null as unknown as NetGuard, '', async () => { throw new MediaError('unreachable', `www.youtube.com answered ${status}`); }).find({ video: id });
  await assert.rejects(refused(401), code('not-embeddable'));
  await assert.rejects(refused(404), code('unreachable'));
});

test('a playlist from the feed is marked when it may be longer', async () => {
  const entry = (n: number) => `<entry><yt:videoId>abcdefghi${String(n).padStart(2, '0')}</yt:videoId><title>A &amp; B ${n}</title><author><name>SomeoneVEVO</name></author></entry>`;
  const feed = (n: number) => `<feed><title>List</title>${Array.from({ length: n }, (_, i) => entry(i)).join('')}</feed>`;
  assert.deepEqual(parseFeed(feed(2)).map(m => [m.title, m.artist]), [['A & B 0', 'Someone'], ['A & B 1', 'Someone']]);
  const find = (n: number) => new YouTube(null as unknown as NetGuard, '', async () => feed(n)).find({ list });
  assert.equal((await find(3)).partial, false);
  assert.equal((await find(15)).partial, true);
  await assert.rejects(find(0), code('unreachable'));
});

test('a playlist through the API, page by page, without the key in errors', async () => {
  const item = (video: string, owner?: string) => ({ snippet: { title: 'T', videoOwnerChannelTitle: owner, resourceId: { videoId: video } } });
  assert.equal(parseApiPage({ items: [item(id, 'X'), item(id)] }).items.length, 1, 'deleted entries are left out');
  const yt = new YouTube(null as unknown as NetGuard, 'SECRET', async url => JSON.stringify({ items: [item(id, 'X - Topic')], ...(url.includes('pageToken') ? {} : { nextPageToken: 'n' }) }));
  const { media, partial } = await yt.find({ list });
  assert.deepEqual([media.length, partial, media[0].artist], [2, false, 'X']);
  await assert.rejects(new YouTube(null as unknown as NetGuard, 'SECRET', async url => { throw new Error(url); }).find({ list }), (e: Error) => !e.message.includes('SECRET'));
});

function clock(duration: number | null, audience: number) {
  const log: string[] = [], h = { at: 0 };
  const run = new ClockRun('x', duration, audience, () => h.at, { started: () => log.push('started'), ended: (ok, _r, c) => log.push(ok ? 'end' : `failed ${c}`) });
  return { run, log, h };
}

test('the clock waits for the first player and ends with the title', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, log, h } = clock(null, 2);
  t.mock.timers.tick(1000);
  assert.deepEqual(log, []);
  assert.equal(run.report(1, { ready: true, duration: 60 }, 2), 60);
  assert.deepEqual(log, ['started']);
  h.at = 50;
  // One wrong report among several does not cut the title short
  run.report(2, { ready: true, duration: 60.2 }, 3);
  assert.equal(run.report(3, { ready: true, duration: 1 }, 3), null);
  t.mock.timers.tick(9000);
  assert.deepEqual(log, ['started']);
  t.mock.timers.tick(60000);
  assert.deepEqual(log, ['started', 'end']);
});

test('the clock does not wait for ever, nor for nobody', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const alone = clock(10, 0), slow = clock(10, 1);
  t.mock.timers.tick(1);
  assert.deepEqual([alone.log, slow.log], [['started'], []]);
  t.mock.timers.tick(5000);
  assert.deepEqual(slow.log, ['started']);
  slow.run.stop();
  t.mock.timers.tick(60000);
  assert.deepEqual([alone.log, slow.log], [['started', 'end'], ['started']]);
});

test('a title is given up when most cannot play it, not for one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, log } = clock(null, 3);
  run.report(1, { failed: true }, 3);
  assert.deepEqual(log, []);
  run.report(2, { failed: true }, 3);
  assert.deepEqual(log, ['failed not-embeddable']);
  const other = clock(null, 2);
  other.run.report(1, { ready: true }, 2); other.run.report(2, { failed: true }, 2);
  assert.deepEqual(other.log, ['started']);
  other.run.stop();
});

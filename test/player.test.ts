import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunHandlers } from '../src/media/pipeline.ts';
import { emptyDoc, type QueueItem } from '../src/model.ts';
import { MediaError } from '../src/errors.ts';
import { Player } from '../src/player.ts';

function setup(n = 3, over: Partial<QueueItem> = {}) {
  const doc = emptyDoc();
  for (let i = 0; i < n; i++) doc.queue.push({ id: `i${i}`, by: 'x', source: { type: 'url', url: `http://a/${i}` }, title: `t${i}`, artist: '', kind: 'audio', live: false, duration: 100, art: null, probed: true, ...over });
  const runs: { id: string; seek: number; on: RunHandlers; stopped: boolean }[] = [];
  const h = { now: 0, broken: new Set<string>() };
  const player = new Player(doc, {
    now: () => h.now, begin() {}, packet() {}, changed() {},
    resolve: async item => { if (h.broken.has(item.id)) throw new MediaError('unsupported'); return { input: 'net', url: '', live: item.live, streams: { audio: 0, video: null, cover: null, duration: 100, title: '', artist: '' } }; },
    run: (item, _r, seek, on) => { const r = { id: item.id, seek, on, stopped: false }; runs.push(r); return { stop() { r.stopped = true; } }; }
  });
  const started = async () => { await delay(1); runs.at(-1)!.on.started(); };
  return { doc, player, runs, h, started };
}

test('plays, pauses, goes on and seeks', async () => {
  const { player, runs, h, started } = setup();
  player.play();
  assert.equal(player.status, 'buffering');
  await started();
  h.now = 10000;
  assert.equal(player.position(), 10);
  player.pause();
  assert.equal(runs[0].stopped, true);
  h.now = 50000;
  assert.equal(player.position(), 10);
  player.play();
  await started();
  assert.equal(runs[1].seek, 10);
  player.seek(42);
  assert.equal(player.position(), 42);
  await started();
  assert.equal(runs[2].seek, 42);
  h.now += 1e6;
  assert.equal(player.position(), 100, 'never past the end');
});

test('a finished run of an earlier item changes nothing', async () => {
  const { player, runs, started } = setup();
  player.play(); await started();
  player.next(); await started();
  runs[0].on.ended(true, 'end');
  assert.equal(player.current?.id, 'i1');
  assert.equal(player.status, 'playing');
});

test('goes through the queue and stops at its end', async () => {
  const { player, runs, h, started } = setup(2);
  player.play(); await started();
  h.now = 100000; runs[0].on.ended(true, 'end');
  assert.equal(player.current?.id, 'i1');
  await started();
  h.now = 200000; runs[1].on.ended(true, 'end');
  assert.equal(player.status, 'stopped');
  player.setRepeat('all');
  player.play(); await started();
  h.now = 300000; runs[2].on.ended(true, 'end');
  assert.equal(player.current?.id, 'i0', 'repeat all starts over');
  player.setRepeat('one');
  await started();
  h.now = 400000; runs[3].on.ended(true, 'end');
  assert.equal(player.current?.id, 'i0', 'repeat one stays');
});

test('commands made for an earlier state are refused', async () => {
  const { player, started } = setup();
  const seen = player.playRev;
  player.play(); await started();
  assert.throws(() => player.check(seen), { code: 'stale' });
  player.check(player.playRev);
  const now = player.playRev;
  player.setVolume(10);
  player.check(now); // the volume does not make a Next obsolete
});

test('shuffle plays everything once and goes back the way it came', async () => {
  const { player, runs, h, started } = setup(6);
  player.setShuffle(true);
  player.play(); await started();
  const order = [player.current!.id];
  for (let i = 1; i < 6; i++) { h.now += 100000; runs.at(-1)!.on.ended(true, 'end'); order.push(player.current!.id); await started(); }
  assert.equal(new Set(order).size, 6);
  player.previous();
  assert.equal(player.current!.id, order[4]);
  await started();
  h.now += 100000;
});

test('an early end is a broken connection, and is taken up where it broke', async t => {
  const { player, runs, h, started } = setup();
  player.play(); await started();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.now = 40000;
  runs[0].on.ended(true, 'end');
  assert.equal(player.status, 'buffering');
  assert.equal(player.current?.id, 'i0');
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  await started();
  assert.equal(runs[1].seek, 40);
});

test('entries that cannot play are skipped, but not forever', async () => {
  const { player, h } = setup(3);
  for (const id of ['i0', 'i1', 'i2']) h.broken.add(id);
  player.setRepeat('all');
  player.play();
  await delay(20);
  assert.equal(player.status, 'stopped');
  assert.equal(player.error, 'unsupported');
});

test('live streams cannot be paused in the middle or seeked', async () => {
  const { player, started } = setup(1, { live: true, duration: null });
  player.play(); await started();
  assert.throws(() => player.seek(3), { code: 'not-seekable' });
  player.pause();
  assert.equal(player.status, 'stopped');
});

test('a live stream is tried again a limited number of times', async t => {
  const { player, runs, started } = setup(1, { live: true, duration: null });
  player.play(); await started();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 10; i++) {
    runs.at(-1)!.on.ended(false, 'gone');
    if (player.status === 'stopped') break;
    t.mock.timers.tick(15000);
    for (let k = 0; k < 5; k++) await Promise.resolve();
  }
  assert.equal(player.status, 'stopped');
  assert.equal(runs.length, 7);
});

test('titles added to play now go in behind the current one, and the rest still follows', async () => {
  const { player, doc, runs, h, started } = setup(3);
  const ids = () => doc.queue.map(i => i.id).join(' ');
  const more = (...names: string[]) => names.map(id => ({ ...doc.queue[0], id }));
  player.play(); await started();
  player.add(more('last'), false);
  assert.equal(ids(), 'i0 i1 i2 last');
  player.add(more('a', 'b'), true);
  assert.equal(ids(), 'i0 a b i1 i2 last');
  assert.equal(player.current?.id, 'a');
  const order = ['a'];
  for (let i = 0; i < 4; i++) { await started(); h.now += 100000; runs.at(-1)!.on.ended(true, 'end'); order.push(player.current!.id); }
  assert.equal(order.join(' '), 'a b i1 i2 last');
});

test('played now in a queue that never started, they come before it', () => {
  const { player, doc } = setup(2);
  player.add([{ ...doc.queue[0], id: 'a' }], true);
  assert.equal(doc.queue.map(i => i.id).join(' '), 'a i0 i1');
  assert.equal(player.current?.id, 'a');
});

test('removing the current item goes on with the next', async () => {
  const { player, doc, started } = setup();
  player.play(); await started();
  player.remove(i => i.id === 'i0');
  assert.equal(player.current?.id, 'i1');
  assert.ok(player.active);
  player.remove(() => true);
  assert.equal(player.status, 'stopped');
  assert.equal(doc.current, null);
  assert.throws(() => player.play(), { code: 'empty' });
});

test('the volume stays under the limit', () => {
  const { player, doc } = setup();
  doc.settings.maxVolume = 50;
  player.setVolume(90);
  assert.equal(doc.volume, 50);
});

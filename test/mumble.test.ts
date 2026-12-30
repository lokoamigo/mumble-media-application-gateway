import assert from 'node:assert/strict';
import test from 'node:test';
import type { IceChannel, IceUser, ServerPrx } from '../src/ice/index.ts';
import { Mumble } from '../src/mumble.ts';

test('the list of channels is read every ten seconds, and at once when it no longer fits', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const channels = new Map<number, IceChannel>();
  const add = (id: number) => channels.set(id, { id, name: `channel ${id}`, parent: 0 });
  add(0); add(1);
  const user = { session: 1, channel: 0 } as IceUser;
  let reads = 0;
  const server = {
    getUsers: async () => new Map([[1, user]]),
    getChannels: async () => { reads++; return new Map(channels); },
    getACL: async (id: number) => { if (!channels.has(id)) throw new Error('InvalidChannelException'); return [[], [], true]; }
  } as unknown as ServerPrx;
  const mumble = new Mumble({ host: '', port: 0, secret: '', serverId: 1 });
  Object.assign(mumble, { server });
  t.after(() => mumble.close());
  mumble.watched = () => [1];
  const settled = () => new Promise(r => setImmediate(r));
  const readsIn = async (seconds: number) => {
    const before = reads;
    for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await settled(); }
    return reads - before;
  };

  mumble.start();
  await settled();
  assert.equal(reads, 1);
  assert.equal(await readsIn(9), 0);
  assert.equal(await readsIn(1), 1, 'after ten seconds');

  add(2);
  user.channel = 2;
  assert.equal(await readsIn(1), 1, 'someone is in a new channel');
  assert.ok(mumble.snapshot!.channels.has(2));

  channels.delete(1);
  assert.equal(await readsIn(1), 1, 'a watched channel is gone');
  assert.ok(!mumble.snapshot!.channels.has(1));
  mumble.watched = () => [];

  add(3);
  assert.equal(await readsIn(2), 0);
  assert.equal((await mumble.channel(3))?.id, 3, 'a new channel someone asks about');
  assert.deepEqual(await Promise.all([mumble.channel(8), mumble.channel(9)]), [undefined, undefined]);
  assert.equal(await readsIn(1), 0, 'asking reads the list once a second at most');
  assert.ok(mumble.snapshot!.channels.has(3));
});

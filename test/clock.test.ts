import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClockRun } from '../src/media/clock.ts';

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
  assert.deepEqual(log, ['failed not-playable']);
  const other = clock(null, 2);
  other.run.report(1, { ready: true }, 2); other.run.report(2, { failed: true }, 2);
  assert.deepEqual(other.log, ['started']);
  other.run.stop();
});

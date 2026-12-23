// The shared playback of one channel: what plays, where it is, and what comes next. This is the
// authority; clients only show it and ask for changes. No I/O here: runs and lookups are given.
import { randomInt } from 'node:crypto';
import { MediaError, errorText } from './errors.ts';
import { logger } from './log.ts';
import type { RtpInfo } from './media/rtp.ts';
import type { MediaKind, Run, RunHandlers } from './media/pipeline.ts';
import type { ChannelDoc, QueueItem, Status } from './model.ts';
import type { Resolved } from './sources/probe.ts';

const log = logger('player');
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000, 15000];
const HEALTHY = 30000; // playing this long makes earlier failures forgotten

export interface PlayerHooks {
  resolve(item: QueueItem, attempt: number): Promise<Resolved>;
  run(item: QueueItem, resolved: Resolved, seek: number, on: RunHandlers): Run;
  packet(kind: MediaKind, data: Buffer, info: RtpInfo): void;
  /** A run begins or the stream is cut: packets from before are obsolete. */
  begin(): void;
  /** Something others see changed. */
  changed(): void;
  now(): number;
}

export class Player {
  status: Status = 'stopped';
  error: string | null = null;
  /** What a radio station says it plays */
  nowPlaying: string | null = null;
  rev = 1;
  playRev = 1;
  queueRev = 1;
  readonly doc: ChannelDoc;
  private readonly hooks: PlayerHooks;
  private run: Run | null = null;
  private generation = 0;
  private startedAt = 0;
  private base = 0;
  private attempt = 0;
  private broken = 0; // entries in a row that did not play
  private wanted = false; // playing or trying to
  private retry: ReturnType<typeof setTimeout> | undefined;
  private history: string[] = [];
  private bag: string[] = [];

  constructor(doc: ChannelDoc, hooks: PlayerHooks) {
    this.doc = doc;
    this.hooks = hooks;
    this.base = doc.position;
    // Where it was before a restart; it goes on when someone presses play
    if (this.current) this.status = this.current.live ? 'stopped' : 'paused';
  }

  get current(): QueueItem | null { return this.doc.queue.find(i => i.id === this.doc.current) ?? null; }
  get active(): boolean { return this.wanted; }

  position(): number {
    const item = this.current;
    if (!item) return 0;
    const at = this.status === 'playing' ? this.base + (this.hooks.now() - this.startedAt) / 1000 : this.base;
    return Math.max(0, item.duration != null ? Math.min(at, item.duration) : at);
  }

  private touch(transport = false): void {
    this.rev++;
    if (transport) this.playRev++;
    this.doc.position = this.current?.live ? 0 : this.position();
    this.hooks.changed();
  }

  private halt(): void {
    this.generation++;
    clearTimeout(this.retry);
    this.run?.stop();
    this.run = null;
  }

  /** Starts or restarts the current item at a position. */
  private launch(position: number): void {
    this.halt();
    const item = this.current;
    if (!item) return;
    const generation = this.generation;
    const live = () => generation === this.generation;
    this.base = item.live ? 0 : Math.max(0, position);
    this.status = 'buffering';
    this.wanted = true;
    this.hooks.resolve(item, this.attempt).then(resolved => {
      if (!live()) return;
      if (!item.live && item.duration == null && resolved.streams.duration) item.duration = resolved.streams.duration;
      this.run = this.hooks.run(item, resolved, this.base, {
        packet: (kind, data, info) => { if (live()) this.hooks.packet(kind, data, info); },
        started: () => {
          if (!live()) return;
          this.hooks.begin();
          this.startedAt = this.hooks.now();
          this.status = 'playing';
          this.error = null;
          this.broken = 0;
          this.touch();
        },
        title: text => { if (live() && text !== this.nowPlaying) { this.nowPlaying = text.slice(0, 200) || null; this.touch(); } },
        ended: (ok, reason, code) => { if (live()) this.ended(item, ok, reason, code); }
      });
    }).catch(e => { if (live()) this.ended(item, false, errorText(e), e instanceof MediaError ? e.code : undefined); });
  }

  private ended(item: QueueItem, ok: boolean, reason: string, code?: string): void {
    const at = this.position();
    const played = this.status === 'playing' ? this.hooks.now() - this.startedAt : 0;
    this.run = null;
    this.base = at;
    // A connection that broke also looks like the end; the known length tells them apart
    const early = item.source.type === 'url' && item.duration != null && at < item.duration - Math.max(5, item.duration * 0.02);
    if (ok && !item.live && !early) { this.attempt = 0; this.advance(); return; }
    if (played > HEALTHY) this.attempt = 0;
    log.warn(`${item.title}: ${reason}`);
    // Refused for good: another try gives the same answer
    const final = code === 'blocked-address' || code === 'bad-url' || code === 'unsupported' || code === 'not-allowed' || code === 'not-embeddable';
    const limit = item.live ? RETRY_DELAYS.length : 2;
    if (final || this.attempt >= limit) {
      this.attempt = 0;
      this.error = code ?? 'source-failed';
      // A broken entry does not hold up the ones behind it
      const next = this.doc.repeat === 'one' ? null : this.following(false);
      if (next && next !== item.id && !item.live && ++this.broken < this.doc.queue.length) { this.select(next); this.touch(true); return; }
      this.halt();
      this.wanted = false;
      this.broken = 0;
      this.status = 'stopped';
      this.touch(true);
      return;
    }
    const delay = RETRY_DELAYS[this.attempt++];
    this.status = 'buffering';
    this.touch();
    const generation = this.generation;
    this.retry = setTimeout(() => { if (generation === this.generation) this.launch(at); }, delay);
  }

  /** The item after the current one, or null at the end. manual: someone pressed Next. */
  private following(manual: boolean): string | null {
    const { queue, current, repeat, shuffle } = this.doc;
    if (!queue.length) return null;
    if (repeat === 'one' && !manual) return current;
    if (shuffle) {
      this.bag = this.bag.filter(id => id !== current && queue.some(i => i.id === id));
      if (!this.bag.length) {
        if (repeat !== 'all' && this.history.length) return null;
        this.fillBag();
      }
      return this.bag[0] ?? (repeat === 'all' ? current : null);
    }
    const at = queue.findIndex(i => i.id === current);
    if (at + 1 < queue.length) return queue[at + 1].id;
    return repeat === 'all' ? queue[0].id : null;
  }

  private fillBag(): void {
    const ids = this.doc.queue.map(i => i.id).filter(id => id !== this.doc.current);
    for (let i = ids.length - 1; i > 0; i--) { const j = randomInt(i + 1); [ids[i], ids[j]] = [ids[j], ids[i]]; }
    this.bag = ids;
  }

  private select(id: string, remember = true): void {
    if (remember && this.doc.current && this.doc.current !== id) this.history = [...this.history.slice(-99), this.doc.current];
    this.bag = this.bag.filter(x => x !== id);
    this.doc.current = id;
    this.nowPlaying = null;
    this.launch(0);
  }

  private advance(): void {
    const next = this.following(false);
    if (next) this.select(next);
    else this.finish();
    this.touch(true);
  }

  private finish(): void {
    this.halt();
    this.wanted = false;
    this.status = 'stopped';
    this.base = 0;
    this.nowPlaying = null;
    this.history = [];
    this.bag = [];
  }

  // What people with the right to control may do. `rev` is the playRev they saw.

  check(rev: unknown): void { if (rev !== this.playRev) throw new MediaError('stale'); }

  play(): void {
    if (this.wanted) return;
    if (!this.current) {
      const first = this.doc.queue[0];
      if (!first) throw new MediaError('empty');
      this.doc.current = first.id;
      this.base = 0;
    }
    this.error = null;
    this.attempt = 0;
    const item = this.current!;
    this.launch(item.duration != null && this.base >= item.duration - 0.5 ? 0 : this.base);
    this.touch(true);
  }

  pause(): void {
    if (!this.wanted) return;
    const at = this.position();
    const live = !!this.current?.live;
    this.halt();
    this.wanted = false;
    this.base = live ? 0 : at;
    // There is nothing to go back to in a live stream: it goes on where the station is
    this.status = live ? 'stopped' : 'paused';
    this.touch(true);
  }

  stop(): void {
    if (this.status === 'stopped' && !this.error) return;
    this.finish();
    this.error = null;
    this.doc.volume = Math.min(this.doc.settings.defaultVolume, this.doc.settings.maxVolume);
    this.touch(true);
  }

  seek(position: number): void {
    const item = this.current;
    if (!item) throw new MediaError('empty');
    if (item.live || item.duration == null) throw new MediaError('not-seekable');
    const at = Math.min(Math.max(0, position), Math.max(0, item.duration - 0.5));
    if (this.wanted) { this.attempt = 0; this.launch(at); }
    else { this.base = at; this.status = 'paused'; }
    this.touch(true);
  }

  next(): void {
    const id = this.following(true);
    if (!id) throw new MediaError('no-next');
    this.jump(id);
  }

  previous(): void {
    const { queue, current, repeat, shuffle } = this.doc;
    let id: string | undefined;
    if (shuffle) {
      while (this.history.length && !id) { const last = this.history.pop()!; if (queue.some(i => i.id === last)) id = last; }
    } else {
      const at = queue.findIndex(i => i.id === current);
      id = at > 0 ? queue[at - 1].id : repeat === 'all' ? queue.at(-1)?.id : undefined;
    }
    if (!id) throw new MediaError('no-previous');
    this.jump(id, !shuffle);
  }

  jump(id: string, remember = true): void {
    if (!this.doc.queue.some(i => i.id === id)) throw new MediaError('gone');
    this.error = null;
    this.attempt = 0;
    this.select(id, remember);
    this.touch(true);
  }

  setVolume(value: number): void { this.doc.volume = Math.round(Math.min(Math.max(0, value), this.doc.settings.maxVolume)); this.touch(); }
  setRepeat(mode: ChannelDoc['repeat']): void { this.doc.repeat = mode; this.touch(); }
  setShuffle(on: boolean): void { this.doc.shuffle = on; this.bag = []; this.history = []; this.touch(); }

  // The queue

  private queueChanged(): void { this.queueRev++; this.touch(); }

  add(items: QueueItem[], play: boolean): void {
    this.doc.queue.push(...items);
    this.queueRev++;
    if (play && items[0]) this.jump(items[0].id);
    else this.touch();
  }

  remove(match: (item: QueueItem) => boolean): boolean {
    const gone = this.doc.queue.filter(match);
    if (!gone.length) return false;
    const current = this.current;
    if (current && gone.includes(current)) {
      // On to the next one that stays
      const at = this.doc.queue.indexOf(current);
      const next = this.doc.queue.slice(at + 1).find(i => !gone.includes(i));
      const playing = this.wanted;
      this.doc.queue = this.doc.queue.filter(i => !gone.includes(i));
      if (next && playing) this.select(next.id, false);
      else { this.finish(); this.doc.current = next?.id ?? null; }
      this.queueRev++;
      this.touch(true);
      return true;
    }
    this.doc.queue = this.doc.queue.filter(i => !gone.includes(i));
    this.queueChanged();
    return true;
  }

  move(id: string, to: number): void {
    const from = this.doc.queue.findIndex(i => i.id === id);
    if (from < 0) throw new MediaError('gone');
    const [item] = this.doc.queue.splice(from, 1);
    this.doc.queue.splice(Math.min(Math.max(0, to), this.doc.queue.length), 0, item);
    this.queueChanged();
  }

  /** For changes made to the document from outside (names, art, settings). */
  refresh(): void { this.touch(); }

  dispose(): void {
    this.doc.position = this.current?.live ? 0 : this.position();
    this.halt();
    this.wanted = false;
  }
}

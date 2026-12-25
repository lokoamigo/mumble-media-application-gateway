// The run of a title that the clients play themselves: nothing but time. The clock starts when the
// first of them plays, ends with the title's length, and learns both from what they report.
import type { Run, RunHandlers } from './pipeline.ts';

const PATIENCE = 5000; // for the first client to load the title
const UNKNOWN = 60000; // a title without a length that nobody plays would never end
const TAIL = 400;      // players differ by a little at the end

export interface Report { ready?: boolean; duration?: number; live?: boolean; failed?: boolean }

export class ClockRun implements Run {
  readonly item: string;
  private readonly on: Pick<RunHandlers, 'started' | 'ended'>;
  private readonly position: () => number;
  private duration: number | null;
  private live: boolean;
  private started = false;
  private done = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Whether the length was there before anyone reported one */
  private readonly known: boolean;
  private readonly lives = new Set<number>();
  private readonly durations = new Map<number, number>();
  private readonly ready = new Set<number>();
  private readonly failed = new Set<number>();

  /** audience: how many listen right now; without any there is nothing to wait for. */
  constructor(item: string, duration: number | null, live: boolean, audience: number, position: () => number, on: Pick<RunHandlers, 'started' | 'ended'>) {
    this.item = item;
    this.duration = duration;
    this.known = duration != null;
    this.live = live;
    this.position = position;
    this.on = on;
    this.timer = setTimeout(() => this.start(), audience ? PATIENCE : 0);
  }

  private start(): void {
    if (this.started || this.done) return;
    this.started = true;
    this.on.started();
    this.schedule();
  }

  private schedule(): void {
    if (!this.started || this.done) return;
    clearTimeout(this.timer);
    if (this.duration == null) {
      if (!this.live && !this.ready.size) this.timer = setTimeout(() => this.end(false, 'of unknown length, and nobody plays it', 'not-playable'), UNKNOWN);
      return;
    }
    const left = Math.max(0, this.duration - this.position()) * 1000 + TAIL;
    // Timers hold about 24 days at most
    this.timer = setTimeout(() => this.end(true, 'end'), Math.min(left, 2e9));
  }

  private end(ok: boolean, reason: string, code?: string): void {
    if (this.done) return;
    this.stop();
    this.on.ended(ok, reason, code);
  }

  /** What a listener's player says. Returns the length when it is news. */
  report(session: number, r: Report, audience: number): number | null {
    if (this.done) return null;
    if (r.failed && !this.ready.has(session)) {
      this.failed.add(session);
      // Blocked for one person can be their country; for most of them it is the title
      if (!this.ready.size && this.failed.size * 2 > audience) this.end(false, 'no listener can play it', 'not-playable');
      return null;
    }
    if (r.ready) { this.ready.add(session); this.failed.delete(session); if (this.started) this.schedule(); else this.start(); }
    if (r.duration == null) return null;
    this.durations.set(session, r.duration);
    // The middle one, once most have answered, so that a single wrong report does not end the title
    // for everyone. Until then a known length stays, and of unknown ones the longest counts.
    const sorted = [...this.durations.values()].sort((a, b) => a - b);
    const most = sorted.length * 2 > audience;
    if (!most && this.known) return null;
    const middle = most ? sorted[sorted.length >> 1] : Math.max(sorted.at(-1)!, this.duration ?? 0);
    if (this.duration != null && Math.abs(this.duration - middle) < 1) return null;
    this.duration = middle;
    this.schedule();
    return middle;
  }

  /** Whether a report of a live stream counts: a known length is only given up when most say so. */
  agreeLive(session: number, audience: number): boolean {
    this.lives.add(session);
    return this.duration == null || this.lives.size * 2 > audience;
  }

  /** Who left no longer counts, or one person who comes back again and again would make up most of the listeners. */
  forget(session: number): void { for (const said of [this.durations, this.lives, this.failed]) said.delete(session); }

  /** A live stream has no length. */
  endless(): void { this.duration = null; this.live = true; if (this.started) this.schedule(); else this.start(); }

  stop(): void { this.done = true; clearTimeout(this.timer); }
}

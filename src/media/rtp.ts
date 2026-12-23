// Turns the RTP of one ffmpeg run after another into one endless stream, and evens out bursts.

export interface RtpInfo { ssrc: number; seq: number; ts: number; pt: number }

/** null: not RTP (ffmpeg's RTCP arrives on the same port). */
export function rtpInfo(data: Buffer): RtpInfo | null {
  if (data.length < 13 || data[0] >> 6 !== 2 || (data[1] >= 192 && data[1] <= 223)) return null;
  return { pt: data[1] & 0x7f, seq: data.readUInt16BE(2), ts: data.readUInt32BE(4), ssrc: data.readUInt32BE(8) };
}

export class RtpJoiner {
  private seqBase = 0;
  private tsBase = 0;
  private first: RtpInfo | null = null;
  private lastSeq = 0;
  private lastTs = 0;
  private started = false;
  private readonly clock: number;

  constructor(clock: number) { this.clock = clock; }

  /** A new run begins; its packets follow the last ones, `now` milliseconds into the session. */
  begin(now: number): void {
    this.first = null;
    const wall = Math.floor((now / 1000) * this.clock) >>> 0;
    // Never backwards, also when the last run was a little ahead of the clock
    const ahead = (wall - this.lastTs) | 0;
    this.tsBase = !this.started || ahead > 0 ? wall : (this.lastTs + this.clock / 50) >>> 0;
    this.seqBase = (this.lastSeq + 1) & 0xffff;
  }

  /** Rewrites the packet in place. */
  apply(data: Buffer, info: RtpInfo): void {
    this.first ??= info;
    const seq = (this.seqBase + ((info.seq - this.first.seq) & 0xffff)) & 0xffff;
    const ts = (this.tsBase + ((info.ts - this.first.ts) >>> 0)) >>> 0;
    data.writeUInt16BE(seq, 2);
    data.writeUInt32BE(ts, 4);
    this.lastSeq = seq;
    this.lastTs = ts;
    this.started = true;
  }
}

/** Sends at most `kbps`, a few packets every few milliseconds; a key frame is one burst otherwise. */
export class Pacer {
  private queue: Buffer[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private budget = 0;
  private last = 0;
  private readonly bytesPerMs: number;
  private readonly send: (data: Buffer) => void;

  constructor(kbps: number, send: (data: Buffer) => void) { this.bytesPerMs = kbps / 8; this.send = send; }

  push(data: Buffer): void {
    this.queue.push(data);
    if (this.timer) return;
    this.last = performance.now() - 5;
    this.timer = setInterval(() => this.tick(), 5);
    this.tick();
  }
  private tick(): void {
    const now = performance.now();
    this.budget = Math.min(this.budget + (now - this.last) * this.bytesPerMs, this.bytesPerMs * 50);
    this.last = now;
    while (this.queue.length && this.budget > 0) {
      const data = this.queue.shift()!;
      this.budget -= data.length;
      this.send(data);
    }
    if (!this.queue.length) this.clear();
  }
  clear(): void {
    this.queue = [];
    this.budget = 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

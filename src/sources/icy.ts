// Takes the ICY metadata out of a radio stream (every `interval` bytes: a length byte, then
// 16 times that many bytes of text) and reports the titles in it.
import { Transform, type TransformCallback } from 'node:stream';

export function decodeText(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return bytes.toString('latin1'); }
}

export function parseStreamTitle(text: string): string | null {
  // The title may itself contain quotes, so it ends at the quote before the next field or the end
  const m = /StreamTitle='(.*?)';(?=\s*(?:[A-Za-z]+=|\0|$))/s.exec(text);
  return m ? m[1].trim() : null;
}

export class IcyFilter extends Transform {
  private left: number;
  private meta: Buffer[] = [];
  private metaLeft = -1; // -1: audio; 0: the length byte is next; above: bytes of text left
  private last = '';
  private readonly interval: number;
  private readonly onTitle: (title: string) => void;

  constructor(interval: number, onTitle: (title: string) => void) {
    super();
    this.interval = this.left = interval;
    this.onTitle = onTitle;
  }

  override _transform(data: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    let at = 0;
    while (at < data.length) {
      if (this.metaLeft < 0) {
        const part = data.subarray(at, at + this.left);
        this.push(part);
        at += part.length;
        this.left -= part.length;
        if (!this.left) this.metaLeft = 0;
      } else if (this.metaLeft === 0) {
        this.metaLeft = data[at++] * 16;
        if (!this.metaLeft) this.resume_();
      } else {
        const part = data.subarray(at, at + this.metaLeft);
        this.meta.push(part);
        at += part.length;
        this.metaLeft -= part.length;
        if (!this.metaLeft) {
          const title = parseStreamTitle(decodeText(Buffer.concat(this.meta)));
          if (title != null && title !== this.last) { this.last = title; this.onTitle(title); }
          this.resume_();
        }
      }
    }
    done();
  }

  private resume_(): void { this.meta = []; this.metaLeft = -1; this.left = this.interval; }
}

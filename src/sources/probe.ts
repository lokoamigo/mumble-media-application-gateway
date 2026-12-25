// Looks at an address or a file before it is played: what it is, its names and its length.
import path from 'node:path';
import type { Config } from '../config.ts';
import { MediaError } from '../errors.ts';
import { childEnv, inputArgs, run, type Input } from '../media/ffmpeg.ts';
import { radioSource, type Media } from '../model.ts';
import type { NetGuard } from '../net/guard.ts';
import { get, peek } from '../net/http.ts';
import { firstVariant, isHls, isOneStation, parsePlaylist, type Entry } from './playlist.ts';

export interface Streams { audio: number | null; video: number | null; cover: number | null; duration: number | null; title: string; artist: string }

/** How to play something right now. `clock`: the clients play it, this service only keeps the time. */
export interface Resolved { input: 'net' | 'file' | 'clock'; url: string; live: boolean; streams: Streams }

const MAX_COVERS = 2;
const MAX_WAITING = 100;
const PEEK = 64 * 1024;
const LIST = 1024 * 1024; // a station that can be rewound for hours has a long list
function decodeText(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return bytes.toString('latin1'); }
}
const short = (s: unknown) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : '');

export function pickStreams(info: any, maxHeight: number): Streams {
  const streams: any[] = Array.isArray(info?.streams) ? info.streams : [];
  const cover = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic === 1);
  const videos = streams.filter(s => s.codec_type === 'video' && s !== cover && !s.disposition?.attached_pic && s.height > 0);
  // The smallest picture that fills the output, else the largest there is
  videos.sort((a, b) => a.height - b.height);
  const video = videos.find(s => s.height >= maxHeight) ?? videos.at(-1);
  const program = video && (info.programs ?? []).find((p: any) => p.streams?.some((s: any) => s.index === video.index));
  const inProgram = (s: any) => !program || program.streams.some((x: any) => x.index === s.index);
  const audios = streams.filter(s => s.codec_type === 'audio');
  const audio = audios.find(s => inProgram(s) && s.disposition?.default) ?? audios.find(inProgram) ?? audios[0];
  const tags = Object.fromEntries(Object.entries({ ...audio?.tags, ...info?.format?.tags }).map(([k, v]) => [k.toLowerCase(), v]));
  const duration = Number(info?.format?.duration);
  return {
    audio: audio?.index ?? null, video: video?.index ?? null, cover: cover?.index ?? null,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    title: short(tags.title), artist: short(tags.artist ?? tags.album_artist)
  };
}

export function nameFromUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '');
    return short(last.replace(/\.[a-z0-9]{2,5}$/i, '').replaceAll('_', ' ')) || url.hostname;
  } catch { return short(raw); }
}

export class Prober {
  private readonly config: Config;
  private readonly guard: NetGuard;
  private readonly proxy: string;
  private covers = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(config: Config, guard: NetGuard, proxy: string) { this.config = config; this.guard = guard; this.proxy = proxy; }

  async streams(input: Input): Promise<Streams> {
    const out = await run(this.config.ffprobe, ['-v', 'error', '-max_pixels', '36000000', ...inputArgs(input), '-print_format', 'json', '-show_format', '-show_streams', '-show_programs'],
      { env: childEnv(this.proxy), timeout: 25000 });
    let info: unknown;
    try { info = JSON.parse(out.toString()); } catch { throw new MediaError('unsupported'); }
    const streams = pickStreams(info, this.config.video.height);
    if (streams.audio == null && streams.video == null) throw new MediaError('unsupported', 'No audio or video in it');
    return streams;
  }

  async file(file: string, name: string): Promise<Omit<Media, 'source'>> {
    const s = await this.streams({ type: 'file', path: file });
    return { title: s.title || short(path.parse(name).name) || 'file', artist: s.artist, kind: s.video != null ? 'video' : 'audio', live: false, duration: s.duration, art: null, probed: true };
  }

  /** What to add for an address: one medium, or the entries of a list. */
  async url(raw: string, depth = 0): Promise<Media[]> {
    const { resolved, name, list } = await this.inspect(raw);
    if (list) {
      if (depth > 1 || !list.length) throw new MediaError('unsupported', 'An empty or nested playlist');
      if (list.length > 1 && !isOneStation(list)) return list.map(e => entryMedia(e));
      let failure: unknown;
      for (const entry of list) {
        try {
          const [first] = await this.url(entry.url, depth + 1);
          const mirrors = list.map(e => e.url).filter(u => u !== entry.url);
          if (first.source.type === 'url' && mirrors.length) first.source.mirrors = mirrors.slice(0, 7);
          if (entry.title && (!first.title || first.live)) first.title = short(entry.title);
          return [first];
        } catch (e) { failure = e; }
      }
      throw failure;
    }
    const s = resolved!.streams;
    return [{
      source: resolved!.input === 'clock' ? radioSource(this.guard.parse(raw).href) : { type: 'url', url: this.guard.parse(raw).href },
      title: s.title || name || nameFromUrl(raw), artist: s.artist,
      kind: s.video != null ? 'video' : 'audio', live: resolved!.live, duration: resolved!.live ? null : s.duration, art: null, probed: true
    }];
  }

  /** The same look right before playing; a list was already taken apart when it was added. */
  async forPlayback(raw: string): Promise<Resolved> {
    const { resolved, list } = await this.inspect(raw);
    if (resolved) return resolved;
    if (list?.length) {
      const inner = await this.inspect(list[0].url);
      if (inner.resolved) return inner.resolved;
    }
    throw new MediaError('unsupported');
  }

  private async inspect(raw: string): Promise<{ resolved?: Resolved; name: string; list?: Entry[] }> {
    const answer = await get(this.guard, raw);
    const type = (answer.headers.get('content-type') ?? '').toLowerCase();
    const station = short(decodeText(Buffer.from(answer.headers.get('icy-name') ?? '', 'latin1')));
    const listType = /mpegurl|scpls|x-pls/.test(type) || /\.(m3u8?|pls)$/i.test(answer.url.pathname);
    const icy = [...answer.headers.keys()].some(k => k.startsWith('icy-'));
    const endless = !answer.headers.has('content-length');
    const url = answer.url.href;
    if (icy || (endless && /^audio\//.test(type) && !listType)) {
      answer.close();
      return { name: station, resolved: { input: 'clock', url, live: true, streams: { audio: 0, video: null, cover: null, duration: null, title: station, artist: '' } } };
    }
    const start = await peek(answer, PEEK);
    const text = start.subarray(0, 4096).includes(0) ? '' : start.toString('utf8');
    if (text && isHls(text)) {
      if (!this.config.files) {
        // Players of the clients take a broadcast like any station; a recording is a file in pieces
        if (!await this.onAir(url)) throw new MediaError('files-off');
        return { name: station, resolved: { input: 'clock', url, live: true, streams: { audio: 0, video: null, cover: null, duration: null, title: station, artist: '' } } };
      }
      const streams = await this.streams({ type: 'net', url });
      const live = streams.duration == null;
      return { name: station, resolved: { input: 'net', url, live, streams } };
    }
    const list = text && (listType || text.length < PEEK) ? parsePlaylist(text, url) : null;
    if (list) return { name: '', list: list.filter(e => this.fetchable(e.url)) };
    if (/^text\/html/.test(type)) throw new MediaError('unsupported', 'A web page, not a medium');
    if (!this.config.files) throw new MediaError('files-off');
    const streams = await this.streams({ type: 'net', url });
    return { name: '', resolved: { input: 'net', url, live: false, streams } };
  }

  private fetchable(url: string): boolean { try { this.guard.parse(url); return true; } catch { return false; } }

  /** Whether an HLS playlist is still being written, looking at the first one behind a list of qualities. */
  private async onAir(url: string): Promise<boolean> {
    const read = async (href: string) => (await peek(await get(this.guard, href), LIST)).toString('utf8');
    let text = await read(url);
    if (/^#EXT-X-STREAM-INF/m.test(text)) {
      const first = firstVariant(text);
      if (!first) throw new MediaError('unsupported');
      text = await read(new URL(first, url).href);
    }
    // The end of a long recording may be behind what was read
    return /^#EXTINF/m.test(text) && !/^#EXT-X-(ENDLIST|PLAYLIST-TYPE:\s*VOD)/m.test(text) && text.length < LIST;
  }

  /** The cover of a medium, or null. A few at a time for everyone together: adding titles is quick, and each look is two processes. */
  async cover(input: Input): Promise<Buffer | null> {
    if (this.covers >= MAX_COVERS) {
      if (this.waiting.length >= MAX_WAITING) return null;
      await new Promise<void>(resolve => this.waiting.push(resolve)); // takes over the place of the one that ended
    } else this.covers++;
    try { return await this.art(input, await this.streams(input)); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.covers--; }
  }

  /** A small JPEG from the cover inside the file, or from the picture of a video. */
  async art(input: Input, streams: Streams): Promise<Buffer | null> {
    const index = streams.cover ?? streams.video;
    if (index == null) return null;
    const seek = streams.cover == null && streams.duration ? ['-ss', Math.min(streams.duration * 0.1, 60).toFixed(2)] : [];
    try {
      const out = await run(this.config.ffmpeg, ['-v', 'error', '-nostdin', '-max_pixels', '36000000', ...seek, ...inputArgs(input), '-map', `0:${index}`, '-frames:v', '1',
        '-vf', "scale='min(320,iw)':-2", '-c:v', 'mjpeg', '-q:v', '5', '-pix_fmt', 'yuvj420p', '-f', 'image2pipe', 'pipe:1'], { env: childEnv(this.proxy), timeout: 20000, maxOutput: 512 * 1024 });
      return out.length > 100 ? out : null;
    } catch { return null; }
  }
}

const entryMedia = (e: Entry): Media => ({
  source: { type: 'url', url: e.url }, title: short(e.title) || nameFromUrl(e.url), artist: '', kind: 'audio', live: false, duration: e.duration, art: null, probed: false
});

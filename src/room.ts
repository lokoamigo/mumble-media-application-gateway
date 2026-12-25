// The player of one channel with its listeners: encodes once, sends to everyone who joined.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.ts';
import { MediaError } from './errors.ts';
import { logger } from './log.ts';
import { ClockRun, type Report } from './media/clock.ts';
import { startRun, type MediaKind } from './media/pipeline.ts';
import { Peer } from './media/peer.ts';
import { Pacer, RtpJoiner } from './media/rtp.ts';
import { RADIO, radioSource, type ChannelDoc, type Media, type Source } from './model.ts';
import type { RunHandlers } from './media/pipeline.ts';
import { Player } from './player.ts';
import type { Input } from './media/ffmpeg.ts';
import type { Prober, Resolved } from './sources/probe.ts';
import { newId, type Store, type StoredChannel } from './store.ts';

const log = logger('room');
/** Someone who listens. A Peer gets sound and picture; without MEDIA_FILES nothing is sent, and people are only counted. */
export type Listener = Pick<Peer, 'video' | 'connected' | 'onConnected' | 'send' | 'close'>;
const SAVE_DELAY = 1000;
/** An empty channel plays on for this long: someone who reconnects or was moved by mistake is back by then. */
const EMPTY_GRACE = 10000;

export interface Shared {
  config: Config;
  proxy: string;
  prober: Prober;
  store: Store;
  /** Whether another channel may start playing now */
  mayPlay(room: Room): boolean;
}

export class Room {
  readonly player: Player;
  readonly listeners = new Set<Listener>();
  libraryRev = 1;
  onChange: () => void = () => {};
  private readonly shared: Shared;
  private readonly stored: StoredChannel;
  private readonly epoch = performance.now();
  private readonly joiners = { audio: new RtpJoiner(48000), video: new RtpJoiner(90000) };
  private readonly pacer: Pacer;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private emptySince = 0;
  private gone = false;
  private clock: ClockRun | null = null;

  constructor(shared: Shared, stored: StoredChannel) {
    this.shared = shared;
    this.stored = stored;
    this.pacer = new Pacer(shared.config.video.kbps * 2.5, data => this.fan('video', data));
    this.player = new Player(stored.doc, {
      now: () => performance.now(),
      resolve: item => this.resolve(item),
      run: (item, resolved, seek, on) => resolved.input === 'clock' ? this.keepTime(item, on) : startRun(shared.config, shared.proxy, {
        resolved, seek, path: item.source.type === 'file' ? shared.store.filePath(item.source.file) : undefined,
        audio: stored.doc.settings.audio, video: stored.doc.settings.video
      }, on),
      begin: () => {
        this.pacer.clear();
        const now = performance.now() - this.epoch;
        this.joiners.audio.begin(now);
        this.joiners.video.begin(now);
      },
      packet: (kind, data, info) => {
        this.joiners[kind].apply(data, info);
        if (!this.listeners.size) return;
        if (kind === 'video') this.pacer.push(data);
        else this.fan('audio', data);
      },
      changed: () => { this.save(); this.onChange(); }
    });
  }

  get id(): number { return this.stored.id; }
  get doc(): ChannelDoc { return this.stored.doc; }
  get name(): string { return this.stored.name; }

  renamed(name: string, parent: number): void {
    if (name === this.stored.name && parent === this.stored.parent) return;
    this.stored.name = name;
    this.stored.parent = parent;
    this.save();
  }

  private fan(kind: MediaKind, data: Buffer): void { for (const peer of this.listeners) peer.send(kind, data); }

  /** Why the channel's settings refuse a medium, or null. */
  refuses(media: Pick<Media, 'source' | 'kind' | 'probed'>): string | null {
    const { audio, video, external, addons } = this.doc.settings;
    if (media.source.type !== 'file' && !external) return 'external-off';
    if (media.source.type === 'addon' && media.source.addon !== RADIO && !(addons && this.shared.config.addons)) return 'addons-off';
    // An entry of a list may be a station; a look at it shows that when it is played
    if (!this.shared.config.files && (media.source.type === 'file' || (media.source.type === 'url' && media.probed))) return 'files-off';
    if (!media.probed) return audio || video ? null : 'audio-off';
    if (media.kind === 'video' && !video) return 'video-off';
    if (media.kind === 'audio' && !audio) return 'audio-off';
    return null;
  }

  private async resolve(item: Media & { id: string }): Promise<Resolved> {
    if (this.refuses(item)) throw new MediaError('not-allowed');
    if (item.source.type !== 'addon' && !this.shared.mayPlay(this)) throw new MediaError('server-busy');
    if (item.source.type === 'file') {
      const streams = await this.shared.prober.streams({ type: 'file', path: this.shared.store.filePath(item.source.file) });
      return { input: 'file', url: '', live: false, streams };
    }
    if (item.source.type === 'addon') {
      return { input: 'clock', url: '', live: item.live, streams: { audio: 0, video: 0, cover: null, duration: item.duration, title: '', artist: '' } };
    }
    let failure: unknown;
    for (const url of [item.source.url, ...item.source.mirrors ?? []]) {
      try {
        const resolved = await this.shared.prober.forPlayback(url);
        if (!item.probed) this.learn(item, resolved, url);
        if (this.refuses(item)) throw new MediaError('not-allowed');
        return resolved;
      } catch (e) { failure = e; }
    }
    throw failure;
  }

  /** A title for an add-on: the clients play it, this only keeps the time. */
  private keepTime(item: Media & { id: string }, on: RunHandlers): ClockRun {
    return this.clock = new ClockRun(item.id, item.duration, item.live, this.listening, () => this.player.position(), on);
  }

  /** What a listener's own player says about the current title. */
  report(session: number, itemId: string, r: Report): void {
    const item = this.player.current;
    if (!item || item.id !== itemId || item.source.type !== 'addon' || this.clock?.item !== itemId) return;
    if (r.live && !item.live && this.clock.agreeLive(session, this.listening)) {
      item.live = true;
      item.duration = null;
      this.clock.endless();
      this.player.queueRev++;
      this.player.refresh();
    }
    const duration = this.clock.report(session, item.live ? { ...r, duration: undefined } : r, this.listening);
    if (duration == null) return;
    for (const m of this.everything()) if (sameSource(m.source, item.source)) m.duration = duration;
    this.libraryRev++;
    this.player.queueRev++;
    this.player.refresh();
  }

  private learn(item: Media & { id: string }, r: Resolved, url: string): void {
    item.probed = true;
    if (r.input === 'clock') item.source = radioSource(url);
    item.live = r.live;
    item.kind = r.streams.video != null ? 'video' : 'audio';
    item.duration = r.live ? null : r.streams.duration ?? item.duration;
    item.artist ||= r.streams.artist;
    this.player.queueRev++;
    // The clients have to know what to play before the clock runs
    if (r.input === 'clock') this.player.refresh();
    void this.findArt(item);
  }

  /** Looks for a cover in the background and gives it to every entry of the same source. */
  async findArt(media: Media): Promise<void> {
    const { source } = media;
    if (media.live || media.art || source.type === 'addon' || !this.shared.config.files) return;
    const input: Input = source.type === 'file' ? { type: 'file', path: this.shared.store.filePath(source.file) }
      : { type: 'net', url: source.url };
    try {
      const jpeg = await this.shared.prober.cover(input);
      if (!jpeg || this.gone) return;
      const id = newId();
      const file = this.shared.store.artPath(id);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.new`, jpeg, { mode: 0o600 });
      await rename(`${file}.new`, file);
      if (this.gone) return;
      this.shared.store.addArt(id, this.id);
      for (const m of this.everything()) if (sameSource(m.source, source)) m.art ??= id;
      this.libraryRev++;
      this.player.queueRev++;
      this.player.refresh();
    } catch (e) { log.debug(`no cover: ${(e as Error).message}`); }
  }

  private *everything(): Generator<Media> {
    yield* this.doc.queue;
    yield* this.doc.library;
    for (const p of this.doc.playlists) yield* p.items;
  }

  /** Files and covers nothing refers to any more. */
  sweep(): void {
    if (this.doc.withheld) return; // they still refer to some
    const used = new Set<string>(), art = new Set<string>();
    for (const m of this.everything()) { if (m.source.type === 'file') used.add(m.source.file); if (m.art) art.add(m.art); }
    for (const f of this.shared.store.fileIds(this.id)) if (!used.has(f)) this.shared.store.removeFile(f);
    for (const a of this.shared.store.artIds(this.id)) if (!art.has(a)) this.shared.store.removeArt(a);
  }

  libraryChanged(): void { this.libraryRev++; this.player.refresh(); }

  get viewers(): number { return this.player.current?.kind === 'video' ? [...this.listeners].filter(l => l.connected && l.video).length : 0; }
  get listening(): number { return [...this.listeners].filter(l => l.connected).length; }

  add(peer: Listener): void { this.listeners.add(peer); }
  remove(peer: Listener, session: number): void {
    if (!this.listeners.delete(peer)) return;
    this.clock?.forget(session);
    if (!this.listeners.size) this.pacer.clear();
    this.player.refresh();
  }

  /** Called once a second. It plays while anyone is in the channel, whether they listen or not. */
  tick(occupied: boolean): void {
    if (occupied || !this.player.active) { this.emptySince = 0; return; }
    this.emptySince ||= Date.now();
    if (Date.now() - this.emptySince < EMPTY_GRACE) return;
    log.info(`${this.name}: paused, nobody is in the channel any more`);
    this.player.pause();
  }

  /** The player was switched off, or what it may play changed. */
  settingsChanged(): void {
    const { settings } = this.doc;
    this.doc.volume = Math.min(this.doc.volume, settings.maxVolume);
    if (!settings.enabled) { this.player.stop(); this.endListeners('disabled'); }
    else if (this.player.current && this.refuses(this.player.current)) this.player.stop();
    this.player.refresh();
  }

  endListeners(reason: string): void { for (const l of [...this.listeners]) l.close(reason); }

  private save(): void {
    if (this.gone || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY);
  }
  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (this.gone) return;
    if (this.player.active && !this.player.current?.live) this.doc.position = this.player.position();
    this.shared.store.save(this.stored);
  }

  /** remove: the channel is gone from the server, and everything of it goes too. */
  dispose(remove: boolean): void {
    this.player.dispose();
    this.endListeners(remove ? 'channel-removed' : 'shutdown');
    this.pacer.clear();
    if (!remove) this.flush();
    this.gone = true;
    clearTimeout(this.saveTimer);
    if (remove) this.shared.store.removeChannel(this.id);
  }
}

export const sameSource = (a: Source, b: Source): boolean =>
  a.type === 'url' ? b.type === 'url' && a.url === b.url
    : a.type === 'file' ? b.type === 'file' && a.file === b.file
    : b.type === 'addon' && a.addon === b.addon && a.key === b.key;

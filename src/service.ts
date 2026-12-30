// Clients, their rights, and what they ask for.
import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { rightsOf, validRule } from './access.ts';
import { nonceOf, Tickets } from './auth.ts';
import type { Config } from './config.ts';
import { errorText, MediaError } from './errors.ts';
import type { IceUser } from './ice/index.ts';
import { logger } from './log.ts';
import { Peer } from './media/peer.ts';
import { emptyDoc, RADIO, RIGHTS, type LibraryItem, type Media, type QueueItem, type Right, type Rights } from './model.ts';
import type { MumbleView, Snapshot } from './mumble.ts';
import { API_VERSIONS, FEATURES, FILE_FEATURES, VERSION, type ChannelView, type ItemView, type SettingsView } from './protocol.ts';
import type { RelayApi } from './relay/api.ts';
import { linkIdentity } from './relay/cert.ts';
import { RelayLink } from './relay/link.ts';
import { Room, sameSource, type Listener, type Shared } from './room.ts';
import { newId, type Store } from './store.ts';
import * as check from './validate.ts';

const log = logger('service');
const HELLO_TIME = 10000;
const RIGHTS_EVERY = 5; // looks at the server between two full checks of everyone's rights
const NO_RIGHTS: Rights = { listen: false, control: false, queue: false, source: false, manage: false };

type Message = Record<string, unknown>;

interface Listening { id: string; room: Room; peer: Listener; kbps: number; revoke: () => void }

export class Client {
  readonly socket: WebSocket;
  readonly token = randomBytes(32).toString('base64url');
  session = 0;
  nonce = '';
  name = '';
  listening: Listening | null = null;
  joining = false;
  probes = 0;
  /** What was last sent of each channel, so only changes go out */
  readonly sent = new Map<number, string>();
  private budget = 40;
  private refilled = Date.now();

  constructor(socket: WebSocket) { this.socket = socket; }

  /** 40 requests at once, then 10 a second. */
  allow(): boolean {
    const now = Date.now();
    this.budget = Math.min(40, this.budget + (now - this.refilled) / 100);
    this.refilled = now;
    return this.budget >= 1 && this.budget-- >= 1;
  }
  send(message: unknown): void {
    if (this.socket.readyState !== 1) return;
    // Someone who does not read does not get to fill the memory
    if (this.socket.bufferedAmount > 4 * 1024 * 1024) { this.socket.terminate(); return; }
    this.socket.send(JSON.stringify(message));
  }
}

export class Service {
  readonly rooms = new Map<number, Room>();
  readonly tickets: Tickets;
  private readonly config: Config;
  private readonly mumble: MumbleView;
  private readonly relay: RelayApi | null;
  private readonly store: Store;
  private readonly shared: Shared;
  private readonly clients = new Set<Client>();
  private readonly dirty = new Set<number>();
  private pushTimer: ReturnType<typeof setTimeout> | undefined;
  private known: Map<number, { name: string }> | null = null;
  private round = 0;

  constructor(config: Config, mumble: MumbleView, relay: RelayApi | null, store: Store, media: Omit<Shared, 'mayPlay' | 'config' | 'store'>) {
    this.config = config;
    this.mumble = mumble;
    this.relay = relay;
    this.store = store;
    this.shared = {
      ...media, config, store,
      // Only what this service sends is work for it
      mayPlay: room => [...this.rooms.values()].filter(r => r !== room && r.player.active && r.player.current?.source.type !== 'addon').length < config.limits.channels
    };
    this.tickets = new Tickets(config.publicUrl, (session, text) => mumble.message(session, text));
    if (relay) relay.onChange = () => { for (const c of this.clients) c.send({ t: 'routes', routes: this.routes() }); };
  }

  capabilities() {
    return { service: 'mumble-media-application-gateway', version: VERSION, api: API_VERSIONS, features: [...FEATURES, ...(this.config.files ? FILE_FEATURES : []), ...(this.config.addons ? ['addons'] : [])], ready: !!this.mumble.snapshot };
  }

  private routes(): string[] { return [...(this.relay?.status ? ['relay'] : []), ...(this.config.direct ? ['direct'] : [])]; }

  // The Mumble server

  onSnapshot(s: Snapshot): void {
    if (!this.known) this.loadRooms(s);
    for (const [id, room] of this.rooms) {
      const ch = s.channels.get(id);
      if (ch) room.renamed(ch.name, ch.parent);
      else { log.info(`${room.name}: the channel is gone, removing its media`); room.dispose(true); this.rooms.delete(id); this.drop(id); }
    }
    this.known = new Map([...s.channels].map(([id, c]) => [id, { name: c.name }]));
    this.tickets.scan(s.users);
    for (const c of [...this.clients]) {
      const user = this.userOf(c);
      if (!user) { this.close(c, 'session-ended'); continue; }
      if (c.name !== user.name) c.name = user.name;
      if (c.listening && c.listening.room.id !== user.channel) this.stopListening(c, 'left-channel');
    }
    const occupied = new Set([...s.users.values()].map(u => u.channel));
    for (const [id, room] of this.rooms) room.tick(occupied.has(id));
    if (++this.round % RIGHTS_EVERY === 0) for (const id of this.rooms.keys()) this.mark(id);
  }

  onDown(): void {
    log.warn('the Mumble server does not answer; ending all sessions');
    for (const c of [...this.clients]) this.close(c, 'mumble-down');
  }

  private loadRooms(s: Snapshot): void {
    const saved = this.store.load(this.config.files);
    const there = saved.filter(c => s.channels.has(c.id));
    // None at all: more likely another server or a wrong server number than everything deleted
    if (saved.length > 1 && !there.length) throw new Error('None of the saved channels exists on this server. Check MUMBLE_SERVER_ID, or use another MEDIA_DATA_DIR.');
    for (const c of saved) {
      const now = s.channels.get(c.id);
      // Mumble gives the number of a deleted channel to the next one, perhaps while we were off
      if (!now || (now.name !== c.name && now.parent !== c.parent)) { log.info(`${c.name}: the channel is gone, removing its media`); this.store.removeChannel(c.id); continue; }
      this.addRoom(c.id, c.name, c.parent, c.doc);
    }
  }

  private addRoom(id: number, name: string, parent: number, doc = emptyDoc()): Room {
    const room = new Room(this.shared, { id, name, parent, doc });
    room.onChange = () => this.mark(id);
    this.rooms.set(id, room);
    return room;
  }

  // Rights. Every request is checked against Mumble again; a cached answer is for display only.

  private userOf(c: Client): IceUser | null {
    const user = this.mumble.snapshot?.users.get(c.session);
    return user && nonceOf(user) === c.nonce ? user : null;
  }

  private async rights(c: Client, channel: number, fresh = true): Promise<Rights> {
    const user = this.userOf(c);
    if (!user || !await this.mumble.channel(channel)) return NO_RIGHTS;
    const rules = this.rooms.get(channel)?.doc.settings.rules ?? emptyDoc().settings.rules;
    const access = await this.mumble.access(c.session, channel, fresh);
    // A certificate is only looked up when a rule names one
    const hash = RIGHTS.some(r => rules[r].some(x => x.startsWith('$'))) ? await this.mumble.certHash(c.session) : '';
    return rightsOf(rules, { userId: user.userid, hash, channelId: user.channel }, access);
  }

  /** The room, if this person may do `right` in it. What changes playback also needs them to be there. */
  private async need(c: Client, channel: number, right: Right, present = false): Promise<Room> {
    const rights = await this.rights(c, channel);
    const room = this.rooms.get(channel);
    if (!rights[right]) throw new MediaError('denied');
    if (!room?.doc.settings.enabled) throw new MediaError('disabled');
    if (present && !rights.manage && this.userOf(c)?.channel !== channel) throw new MediaError('not-in-channel');
    return room;
  }

  // Telling clients

  private mark(id: number): void {
    this.dirty.add(id);
    this.pushTimer ??= setTimeout(() => {
      this.pushTimer = undefined;
      const ids = [...this.dirty];
      this.dirty.clear();
      for (const c of this.clients) void this.push(c, ids);
    }, 40);
  }

  private drop(id: number): void { for (const c of this.clients) if (c.sent.delete(id)) c.send({ t: 'gone', channel: id }); }

  private async push(c: Client, ids: Iterable<number>): Promise<void> {
    for (const id of ids) {
      const room = this.rooms.get(id);
      let view: ChannelView | null = null;
      if (room?.doc.settings.enabled) {
        try {
          const rights = await this.rights(c, id, false);
          if (rights.listen) view = this.view(room, rights);
        } catch { continue; } // the next look at the server decides
      }
      if (!this.clients.has(c)) return;
      if (!view) {
        if (c.listening?.room.id === id) this.stopListening(c, 'denied');
        if (c.sent.delete(id)) c.send({ t: 'gone', channel: id });
        continue;
      }
      // The position moves by itself; alone it is no news
      const key = JSON.stringify({ ...view, position: 0 });
      if (c.sent.get(id) === key) continue;
      c.sent.set(id, key);
      c.send({ t: 'channel', state: view });
    }
  }

  private view(room: Room, rights: Rights): ChannelView {
    const { player, doc } = room;
    const item = player.current;
    return {
      id: room.id, rights, allow: { audio: doc.settings.audio, video: doc.settings.video, external: doc.settings.external, addons: doc.settings.addons && this.config.addons },
      rev: player.rev, playRev: player.playRev, queueRev: player.queueRev, libraryRev: room.libraryRev,
      status: player.status, error: player.error, item: item && this.item(item, rights),
      position: Math.round(player.position() * 1000) / 1000, seekable: !!item && !item.live && item.duration != null,
      volume: doc.volume, maxVolume: doc.settings.maxVolume, repeat: doc.repeat, shuffle: doc.shuffle,
      queueLength: doc.queue.length, listeners: room.listening, viewers: room.viewers
    };
  }

  private item(m: Media & { id: string; by?: string; favorite?: boolean; size?: number }, rights: Rights): ItemView {
    return {
      id: m.id, title: m.title, artist: m.artist, kind: m.kind, live: m.live, duration: m.duration, art: m.art, by: m.by, favorite: m.favorite, size: m.size,
      file: m.source.type === 'file' || undefined,
      addon: m.source.type === 'addon' ? { id: m.source.addon, name: m.source.name, key: m.source.key } : undefined,
      // Addresses can carry private keys, so only those who may add sources see them. A station's
      // is the key of its title: everyone's own player needs it.
      url: !rights.source ? undefined : m.source.type === 'url' ? m.source.url : m.source.type === 'addon' && m.source.addon === RADIO ? m.source.key : undefined
    };
  }

  // Connections

  connected(socket: WebSocket): void {
    const c = new Client(socket);
    const timer = setTimeout(() => socket.close(4000, 'hello expected'), HELLO_TIME);
    let ready = false;
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); this.leave(c); });
    socket.on('message', (data, binary) => {
      let m: Message;
      try { m = binary ? null : JSON.parse(String(data)); } catch { m = null as never; }
      if (!m || typeof m !== 'object') { socket.close(4002, 'bad message'); return; }
      if (!ready) {
        clearTimeout(timer);
        const who = m.t === 'hello' && API_VERSIONS.includes(m.v as number) ? this.tickets.redeem(m.ticket) : null;
        const user = who && this.mumble.snapshot?.users.get(who.session);
        if (!who || !user || nonceOf(user) !== who.nonce) { socket.close(4001, 'ticket refused'); return; }
        ready = true;
        Object.assign(c, who, { name: user.name });
        for (const other of [...this.clients]) if (other.session === c.session) this.close(other, 'replaced');
        this.clients.add(c);
        c.send({ t: 'welcome', v: 1, ...this.capabilities(), token: c.token, routes: this.routes(), uploadMb: this.config.files ? this.config.limits.uploadMb : 0 });
        void this.push(c, this.rooms.keys()).then(() => c.send({ t: 'ready' }));
        return;
      }
      this.request(c, m).catch(e => log.error(errorText(e)));
    });
  }

  private leave(c: Client): void { this.stopListening(c, 'closed'); this.clients.delete(c); }
  private close(c: Client, reason: string): void {
    // First, so that the client knows why its media connection ends
    c.send({ t: 'bye', reason });
    this.leave(c);
    c.socket.close(4001, reason);
  }

  byToken(token: string): Client | null { return [...this.clients].find(c => c.token === token) ?? null; }

  private async request(c: Client, m: Message): Promise<void> {
    const n = m.n;
    // An object here may not even turn into a string
    const type = typeof m.t === 'string' ? m.t : '';
    try {
      if (!c.allow()) throw new MediaError('too-fast');
      if (!this.userOf(c)) throw new MediaError('denied');
      const result = await this.handle(c, type, m);
      // The new state goes out before the answer, so the next request can build on it
      if (typeof m.channel === 'number') await this.push(c, [m.channel]);
      c.send({ t: 're', n, ok: true, result: result ?? null });
    } catch (e) {
      const code = e instanceof MediaError ? e.code : 'failed';
      if (code === 'failed') log.error(`${type}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      else log.debug(`${c.name}: ${type} refused: ${errorText(e)}`);
      c.send({ t: 're', n, ok: false, error: code });
      // Whoever acted on an old state gets the current one with the refusal
      if (code === 'stale' && typeof m.channel === 'number') { c.sent.delete(m.channel); void this.push(c, [m.channel]); }
    }
  }

  private async handle(c: Client, type: string, m: Message): Promise<unknown> {
    if (type === 'leave') { this.stopListening(c, 'left', false); return; }
    if (type === 'answer') return this.answer(c, m);
    if (type === 'view') {
      if (!c.listening) throw new MediaError('gone');
      c.listening.peer.video = check.flag(m, 'video');
      c.listening.room.player.refresh();
      return;
    }
    if (type === 'report') return this.report(c, m);
    const channel = check.integer(m, 'channel', 0, 0x7fffffff);
    if (type.startsWith('settings.')) return this.settings(c, channel, type, m);
    if (type === 'join') return this.join(c, channel, m);
    if (type.startsWith('queue.')) return this.queue(c, channel, type, m);
    if (type.startsWith('library.')) return this.library(c, channel, type, m);
    if (type.startsWith('playlist.')) return this.playlist(c, channel, type, m);
    return this.control(c, channel, type, m);
  }

  private async control(c: Client, channel: number, type: string, m: Message): Promise<void> {
    const room = await this.need(c, channel, 'control', true);
    const p = room.player;
    switch (type) {
      case 'volume': return p.setVolume(check.number(m, 'value', 0, 100));
      case 'shuffle': return p.setShuffle(check.flag(m, 'on'));
      case 'repeat': {
        const mode = m.mode;
        if (mode !== 'off' && mode !== 'one' && mode !== 'all') throw new MediaError('bad-request');
        return p.setRepeat(mode);
      }
    }
    // Everything below depends on what was playing when it was pressed
    p.check(m.rev);
    if (!p.active && ['play', 'next', 'previous', 'jump'].includes(type) && !this.shared.mayPlay(room)) throw new MediaError('server-busy');
    switch (type) {
      case 'play': return p.play();
      case 'pause': return p.pause();
      case 'stop': return p.stop();
      case 'next': return p.next();
      case 'previous': return p.previous();
      case 'jump': return p.jump(check.id(m, 'item'));
      case 'seek': return p.seek(check.number(m, 'position', 0, 1e7));
      default: throw new MediaError('unknown-request');
    }
  }

  /** How the listener's own player gets on with a title for an add-on. */
  private report(c: Client, m: Message): void {
    if (!c.listening) throw new MediaError('gone');
    c.listening.room.report(c.session, check.id(m, 'item'), {
      ready: m.ready === true, live: m.live === true, failed: m.failed === true,
      duration: m.duration == null ? undefined : check.number(m, 'duration', 1, 172800)
    });
  }

  /** Looks at an address someone gave; at most two at a time per person. */
  private async probe(c: Client, room: Room, url: string): Promise<Media[]> {
    if (!room.doc.settings.external) throw new MediaError('external-off');
    if (c.probes >= 2) throw new MediaError('too-fast');
    c.probes++;
    try {
      return this.allowed(room, await this.shared.prober.url(url));
    } finally { c.probes--; }
  }

  private allowed(room: Room, media: Media[]): Media[] {
    for (const x of media) { const no = room.refuses(x); if (no) throw new MediaError(no); }
    return media;
  }

  /** What a request brings along: titles for an add-on, named by the client, or an address to look at. */
  private async given(c: Client, room: Room, m: Message): Promise<Media[]> {
    return m.titles != null ? this.allowed(room, check.addonTitles(m)) : this.probe(c, room, check.text(m, 'url', 2048));
  }

  private enqueue(c: Client, room: Room, media: Media[], play: boolean): void {
    if (!media.length) throw new MediaError('empty');
    if (room.doc.queue.length + media.length > this.config.limits.queue) throw new MediaError('queue-full');
    if (play && !room.player.active && !this.shared.mayPlay(room)) throw new MediaError('server-busy');
    const items: QueueItem[] = media.map(x => ({ ...plain(x), id: newId(), by: c.name }));
    room.player.add(items, play);
    if (items.length <= 3) for (const i of items) void room.findArt(i);
  }

  private async queue(c: Client, channel: number, type: string, m: Message): Promise<unknown> {
    if (type === 'queue.get') {
      const room = await this.need(c, channel, 'listen');
      const rights = await this.rights(c, channel, false);
      return { rev: room.player.queueRev, items: room.doc.queue.map(i => this.item(i, rights)) };
    }
    let room = await this.need(c, channel, 'queue', true);
    const p = room.player;
    switch (type) {
      case 'queue.add': {
        const play = m.play === true;
        if (play) await this.need(c, channel, 'control', true);
        let media: Media[];
        if (m.url != null || m.titles != null) {
          await this.need(c, channel, 'source', true);
          media = await this.given(c, room, m);
          // That took a while: the rights and the player may be gone by now
          room = await this.need(c, channel, 'source', true);
        } else {
          const wanted = check.id(m, 'media');
          const found = room.doc.library.find(x => x.id === wanted);
          if (!found) throw new MediaError('gone');
          media = [found];
        }
        this.enqueue(c, room, media, play);
        return { added: media.length };
      }
      case 'queue.remove': { const item = check.id(m, 'item'); if (!p.remove(i => i.id === item)) throw new MediaError('gone'); room.sweep(); return; }
      case 'queue.move': {
        // Positions only mean something in the order that was on the screen
        if (m.rev !== p.queueRev) throw new MediaError('stale');
        return p.move(check.id(m, 'item'), check.integer(m, 'to', 0, 1e6));
      }
      case 'queue.clear': p.remove(() => true); room.sweep(); return;
      default: throw new MediaError('unknown-request');
    }
  }

  private async library(c: Client, channel: number, type: string, m: Message): Promise<unknown> {
    if (type === 'library.get') {
      const room = await this.need(c, channel, 'listen');
      const rights = await this.rights(c, channel, false);
      return {
        rev: room.libraryRev,
        items: room.doc.library.map(i => this.item(i, rights)),
        playlists: room.doc.playlists.map(p => ({ id: p.id, name: p.name, items: p.items.map(i => this.item(i, rights)) }))
      };
    }
    let room = await this.need(c, channel, 'source', true);
    switch (type) {
      case 'library.add': {
        const title = check.optionalText(m, 'title');
        const media = await this.given(c, room, m);
        room = await this.need(c, channel, 'source', true);
        this.shelve(c, room, media.map((x, i) => ({ ...x, title: (i === 0 && media.length === 1 && title) || x.title })));
        return { added: media.length };
      }
      case 'library.edit': {
        const item = found(room.doc.library, check.id(m, 'item'));
        if (m.title != null) item.title = check.text(m, 'title');
        if (m.artist != null) item.artist = check.optionalText(m, 'artist');
        if (m.favorite != null) item.favorite = check.flag(m, 'favorite');
        const { source } = item;
        const url = source.type === 'url' ? source.url : source.type === 'addon' && source.addon === RADIO ? source.key : null;
        if (m.url != null && url != null && m.url !== url) {
          const [media] = await this.probe(c, room, check.text(m, 'url', 2048));
          room = await this.need(c, channel, 'source', true);
          Object.assign(item, { source: media.source, kind: media.kind, live: media.live, duration: media.duration, probed: media.probed, art: null });
          void room.findArt(item);
        }
        room.libraryChanged();
        return;
      }
      case 'library.remove': {
        const item = found(room.doc.library, check.id(m, 'item'));
        room.doc.library = room.doc.library.filter(x => x !== item);
        // An uploaded file is deleted with its entry, so nothing may point at it any more
        if (item.source.type === 'file') {
          for (const p of room.doc.playlists) p.items = p.items.filter(x => !sameSource(x.source, item.source));
          room.player.remove(x => sameSource(x.source, item.source));
        }
        room.sweep();
        room.libraryChanged();
        return;
      }
      default: throw new MediaError('unknown-request');
    }
  }

  private shelve(c: Client, room: Room, media: Media[], size?: number): LibraryItem[] {
    if (room.doc.library.length + media.length > this.config.limits.library) throw new MediaError('library-full');
    const items: LibraryItem[] = media.map(x => ({ ...plain(x), id: newId(), favorite: false, by: c.name, ...(size ? { size } : {}) }));
    room.doc.library.push(...items);
    room.libraryChanged();
    if (items.length <= 3) for (const i of items) void room.findArt(i);
    return items;
  }

  private async playlist(c: Client, channel: number, type: string, m: Message): Promise<unknown> {
    const room = await this.need(c, channel, 'queue', true);
    const lists = room.doc.playlists;
    // All lists together: they are kept and sent as one document
    const full = (more: number) => lists.reduce((sum, l) => sum + l.items.length, more) > this.config.limits.queue * 4;
    if (type === 'playlist.create') {
      if (lists.length >= 100 || (m.fromQueue === true && full(room.doc.queue.length))) throw new MediaError('library-full');
      const items = m.fromQueue === true ? room.doc.queue.map(i => ({ ...plain(i), id: newId() })) : [];
      const list = { id: newId(), name: check.text(m, 'name', 80), items };
      lists.push(list);
      room.libraryChanged();
      return { id: list.id };
    }
    const list = found(lists, check.id(m, 'playlist'));
    switch (type) {
      case 'playlist.rename': list.name = check.text(m, 'name', 80); break;
      case 'playlist.remove': room.doc.playlists = lists.filter(x => x !== list); room.sweep(); break;
      case 'playlist.add': {
        if (list.items.length >= this.config.limits.queue) throw new MediaError('queue-full');
        if (full(1)) throw new MediaError('library-full');
        list.items.push({ ...plain(found(room.doc.library, check.id(m, 'media'))), id: newId() });
        break;
      }
      case 'playlist.take': { const item = found(list.items, check.id(m, 'item')); list.items = list.items.filter(x => x !== item); room.sweep(); break; }
      case 'playlist.move': {
        if (m.rev !== room.libraryRev) throw new MediaError('stale');
        const item = found(list.items, check.id(m, 'item'));
        const rest = list.items.filter(x => x !== item);
        rest.splice(Math.min(check.integer(m, 'to', 0, 1e6), rest.length), 0, item);
        list.items = rest;
        break;
      }
      case 'playlist.load': {
        const replace = m.replace === true, play = m.play === true;
        if (play) await this.need(c, channel, 'control', true);
        if (!list.items.length) throw new MediaError('empty');
        if (replace) room.player.remove(() => true);
        this.enqueue(c, room, list.items, play);
        return;
      }
      default: throw new MediaError('unknown-request');
    }
    room.libraryChanged();
    return;
  }

  private async settings(c: Client, channel: number, type: string, m: Message): Promise<SettingsView> {
    const rights = await this.rights(c, channel);
    if (!rights.manage) throw new MediaError('denied');
    const user = this.userOf(c)!;
    const mayDelegate = user.userid === 0 || ((await this.mumble.access(c.session, channel)).permissions & 1) !== 0;
    const ch = await this.mumble.channel(channel);
    // Nothing may wait from here to addRoom, or two requests at once would both add the room
    let room = this.rooms.get(channel);
    if (type === 'settings.set') {
      if (!ch) throw new MediaError('gone');
      const given = m.settings as Message | undefined;
      if (!given || typeof given !== 'object') throw new MediaError('bad-request');
      const next = structuredClone(room?.doc.settings ?? emptyDoc().settings);
      for (const key of ['enabled', 'audio', 'video', 'external', 'addons'] as const) if (given[key] != null) next[key] = check.flag(given, key);
      for (const key of ['defaultVolume', 'maxVolume'] as const) if (given[key] != null) next[key] = check.integer(given, key, 0, 100);
      next.defaultVolume = Math.min(next.defaultVolume, next.maxVolume);
      if (given.rules != null) {
        const rules = given.rules as Message;
        for (const right of RIGHTS) {
          const list = rules[right];
          if (list == null) continue;
          if (!Array.isArray(list) || list.length > 32 || !list.every(validRule)) throw new MediaError('bad-rule');
          // Someone who only manages the player cannot make more managers
          if (right === 'manage' && !mayDelegate && JSON.stringify(list) !== JSON.stringify(next.rules.manage)) throw new MediaError('denied');
          next.rules[right] = [...new Set(list as string[])];
        }
      }
      const fresh = !room;
      room ??= this.addRoom(channel, ch.name, ch.parent);
      const volume = next.defaultVolume !== room.doc.settings.defaultVolume || fresh;
      room.doc.settings = next;
      if (volume && !room.player.active) room.doc.volume = next.defaultVolume;
      room.settingsChanged();
      room.flush();
      log.info(`${room.name}: settings changed by ${c.name}; player ${next.enabled ? 'on' : 'off'}`);
      // Rights may have changed for everyone who listens
      for (const other of this.clients) if (other.listening?.room === room && !(await this.rights(other, channel)).listen) this.stopListening(other, 'denied');
    } else if (type !== 'settings.get') throw new MediaError('unknown-request');
    return { channel, mayDelegate, ...(room?.doc.settings ?? emptyDoc().settings) };
  }

  // Listening

  private load(): number { let n = 0; for (const c of this.clients) n += c.listening?.kbps ?? 0; return n; }

  private async join(c: Client, channel: number, m: Message): Promise<unknown> {
    if (c.joining) throw new MediaError('too-fast');
    c.joining = true;
    try {
      const room = await this.need(c, channel, 'listen');
      if (this.userOf(c)?.channel !== channel) throw new MediaError('not-in-channel');
      this.stopListening(c, 'rejoin', false);
      if (!this.config.files) {
        if (room.listeners.size >= this.config.limits.listenersPerChannel) throw new MediaError('channel-full');
        const id = newId();
        const peer: Listener = { video: m.video !== false, connected: true, onConnected: () => {}, send: () => {}, close: (reason = 'closed') => { if (c.listening?.id === id) this.stopListening(c, reason); } };
        c.listening = { id, room, peer, kbps: 0, revoke: () => {} };
        room.add(peer);
        room.player.refresh();
        return { id, route: null };
      }
      const wanted = Array.isArray(m.routes) ? m.routes : [];
      const route = wanted.find(r => typeof r === 'string' && this.routes().includes(r));
      if (!route) throw new MediaError('no-route');
      const { limits, audioKbps, video } = this.config;
      const kbps = audioKbps + (room.doc.settings.video ? video.kbps : 0);
      if (room.listeners.size >= limits.listenersPerChannel) throw new MediaError('channel-full');
      if ([...this.clients].filter(x => x.listening).length >= limits.listeners || this.load() + kbps > limits.egressMbps * 1000) throw new MediaError('server-busy');

      const id = newId();
      const revokes: (() => void)[] = [];
      let link: RelayLink | null = null;
      let relay: { host: string; tcp: number; fp: string; token: string } | undefined;
      const fail = (reason: string) => { if (c.listening?.id === id) this.stopListening(c, reason); };
      if (route === 'relay') {
        const status = this.relay!.status!;
        const hash = await this.mumble.certHash(c.session);
        if (!hash) throw new MediaError('no-certificate');
        const identity = linkIdentity();
        const token = await this.relay!.pair(identity.hash, hash).catch(e => { log.warn(errorText(e)); throw new MediaError('relay-failed'); });
        revokes.push(() => this.relay!.revoke(identity.hash));
        link = new RelayLink(status, this.config.relay!.dialHost, token, identity, () => fail('relay-closed'));
        await link.open();
        relay = { ...status, token };
      }
      const peer = new Peer(this.config, link, reason => { log.debug(`${c.name}: ${reason}`); fail(reason === 'disabled' || reason === 'channel-removed' ? reason : 'connection-lost'); });
      peer.video = m.video !== false;
      const sdp = await peer.offer().catch(e => { peer.close(); for (const r of revokes) r(); throw e; });
      if (!this.clients.has(c) || !this.rooms.has(channel)) { peer.close(); for (const r of revokes) r(); throw new MediaError('gone'); }
      c.listening = { id, room, peer, kbps, revoke: () => { for (const r of revokes) r(); } };
      room.add(peer);
      peer.onConnected = () => room.player.refresh();
      return { id, route, relay, sdp };
    } finally { c.joining = false; }
  }

  private async answer(c: Client, m: Message): Promise<void> {
    const l = c.listening;
    if (!l || m.id !== l.id) throw new MediaError('gone');
    if (typeof m.sdp !== 'string' || m.sdp.length > 32768) throw new MediaError('bad-request');
    if (!(l.peer instanceof Peer)) throw new MediaError('bad-request');
    await l.peer.answer(m.sdp).catch(e => { this.stopListening(c, 'connection-lost'); throw new MediaError('bad-request', errorText(e)); });
  }

  private stopListening(c: Client, reason: string, tell = true): void {
    const l = c.listening;
    if (!l) return;
    c.listening = null;
    l.peer.close(reason);
    l.revoke();
    l.room.remove(l.peer, c.session);
    if (tell) c.send({ t: 'ended', id: l.id, channel: l.room.id, reason });
  }

  // Uploads (the bytes come in over HTTP, see server.ts)

  async mayUpload(c: Client, channel: number, size: number): Promise<void> {
    if (!this.config.files) throw new MediaError('files-off');
    await this.need(c, channel, 'source', true);
    const MB = 1024 * 1024, { limits } = this.config;
    if (size > limits.uploadMb * MB) throw new MediaError('too-large');
    if (this.store.usage(channel) + size > limits.channelStorageMb * MB || this.store.usage() + size > limits.storageMb * MB) throw new MediaError('storage-full');
  }

  /** The file is complete under its final name; look at it and put it into the library. */
  async uploaded(c: Client, channel: number, file: string, name: string): Promise<ItemView> {
    const media = await this.shared.prober.file(this.store.filePath(file), name);
    const room = await this.need(c, channel, 'source', true);
    const no = room.refuses({ ...media, source: { type: 'file', file } });
    if (no) throw new MediaError(no);
    if (room.doc.library.length >= this.config.limits.library) throw new MediaError('library-full');
    room.flush(); // the file's row refers to the channel's
    const size = this.store.addFile(file, channel);
    const [item] = this.shelve(c, room, [{ ...media, source: { type: 'file', file } }], size);
    return this.item(item, await this.rights(c, channel, false));
  }

  shutdown(): void {
    clearTimeout(this.pushTimer);
    for (const c of [...this.clients]) this.close(c, 'shutdown');
    for (const room of this.rooms.values()) room.dispose(false);
    this.rooms.clear();
  }
}

const found = <T extends { id: string }>(list: T[], id: string): T => list.find(x => x.id === id) ?? (() => { throw new MediaError('gone'); })();

/** Only what describes the medium, for a copy in another list. */
const plain = (m: Media): Media => ({ source: structuredClone(m.source), title: m.title, artist: m.artist, kind: m.kind, live: m.live, duration: m.duration, art: m.art, probed: m.probed });

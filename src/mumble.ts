// The view of the Mumble server through Ice. Ice for JavaScript cannot take callbacks from
// Murmur (it opens no listening endpoint), so users and channels are polled once a second.
import { createHash } from 'node:crypto';
import type { Config } from './config.ts';
import { MediaError } from './errors.ts';
import { communicator, iceError, metaProxy, type Communicator, type IceChannel, type IceUser, type ServerPrx } from './ice/index.ts';
import { logger } from './log.ts';
import type { ChannelAccess } from './access.ts';

const log = logger('mumble');
const POLL = 1000;
const ACCESS_AGE = 8000;
/** Without an answer for this long nobody's rights can be checked, so everything ends. */
const DOWN_AFTER = 10000;

export interface Snapshot { users: Map<number, IceUser>; channels: Map<number, IceChannel> }

export interface MumbleView {
  readonly snapshot: Snapshot | null;
  access(session: number, channel: number, fresh?: boolean): Promise<ChannelAccess>;
  certHash(session: number): Promise<string>;
  message(session: number, text: string): Promise<void>;
}

export class Mumble implements MumbleView {
  snapshot: Snapshot | null = null;
  onSnapshot: (s: Snapshot) => void = () => {};
  onDown: () => void = () => {};
  private readonly config: Config['ice'];
  private ice: Communicator | null = null;
  private server: ServerPrx | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastOk = 0;
  private stopped = false;
  private said = '';
  private permissions = new Map<string, { at: number; value: Promise<number> }>();
  private groups = new Map<number, { at: number; value: Promise<Map<string, Set<number>>> }>();

  constructor(config: Config['ice']) { this.config = config; }

  start(): void { void this.poll(); }

  private async connect(): Promise<ServerPrx> {
    if (this.server) return this.server;
    this.ice ??= communicator(this.config.secret);
    const meta = await metaProxy(this.ice, this.config.host, this.config.port);
    const server = await meta.getServer(this.config.serverId);
    if (!server) throw new Error(`There is no virtual server ${this.config.serverId}`);
    return (this.server = server);
  }

  private async poll(): Promise<void> {
    try {
      const server = await this.connect();
      const [users, channels] = await Promise.all([server.getUsers(), server.getChannels()]);
      if (this.stopped) return;
      if (!this.snapshot) log.info(`connected; ${channels.size} channels, ${users.size} users`);
      this.said = '';
      this.lastOk = Date.now();
      const now = Date.now();
      for (const [k, v] of this.permissions) if (now - v.at > ACCESS_AGE) this.permissions.delete(k);
      this.snapshot = { users: new Map(users), channels: new Map(channels) };
      this.onSnapshot(this.snapshot);
    } catch (e) {
      const text = iceError(e);
      if (text !== this.said) log.warn(`no answer over Ice: ${text}`);
      this.said = text;
      this.server = null;
      if (this.snapshot && Date.now() - this.lastOk > DOWN_AFTER) {
        this.snapshot = null;
        this.permissions.clear();
        this.groups.clear();
        this.onDown();
      }
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.poll(), POLL);
  }

  private need(): ServerPrx {
    if (!this.server || !this.snapshot) throw new MediaError('mumble-down');
    return this.server;
  }

  async access(session: number, channel: number, fresh = false): Promise<ChannelAccess> {
    const server = this.need();
    const now = Date.now();
    const key = `${session}:${channel}`;
    let p = this.permissions.get(key);
    if (!p || fresh || now - p.at > ACCESS_AGE) this.permissions.set(key, p = { at: now, value: server.effectivePermissions(session, channel) });
    let g = this.groups.get(channel);
    if (!g || fresh || now - g.at > ACCESS_AGE) {
      this.groups.set(channel, g = { at: now, value: server.getACL(channel).then(([, groups]) => new Map(groups.map(x => [x.name.toLowerCase(), new Set(x.members)]))) });
    }
    try {
      const [permissions, groups] = await Promise.all([p.value, g.value]);
      return { channelId: channel, permissions, groups };
    } catch (e) {
      this.permissions.delete(key);
      this.groups.delete(channel);
      throw new MediaError('mumble-down', iceError(e));
    }
  }

  /** Mumble's certificate hash (SHA-1 of the DER), or '' for someone without a certificate. */
  async certHash(session: number): Promise<string> {
    const [first] = await this.need().getCertificateList(session);
    return first?.length ? createHash('sha1').update(first).digest('hex') : '';
  }

  message(session: number, text: string): Promise<void> { return this.need().sendMessage(session, text); }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.ice?.destroy().catch(() => {});
  }
}

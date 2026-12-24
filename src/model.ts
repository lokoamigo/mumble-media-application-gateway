// The data the service keeps and shows. Everything of a channel is one document, so it goes
// with the channel.

export type Right = 'listen' | 'control' | 'queue' | 'source' | 'manage';
export const RIGHTS: readonly Right[] = ['listen', 'control', 'queue', 'source', 'manage'];
export type Rights = Record<Right, boolean>;

/** Who has a right: names of Mumble groups, or "perm:<name>" for everyone holding that Mumble permission. */
export type Rules = Record<Right, string[]>;

export interface Settings {
  enabled: boolean;
  audio: boolean;
  video: boolean;
  external: boolean;      // addresses on the internet; without it only uploaded files play
  addons: boolean;        // titles that an add-on in each client plays
  defaultVolume: number;  // 0 to 100, what a new session starts with
  maxVolume: number;
  rules: Rules;
}

export type Source = { type: 'url'; url: string; mirrors?: string[] } | { type: 'file'; file: string } | AddonSource;
/** Played by an add-on in each client. `key` means something to that add-on only, `name` is for people without it. */
export interface AddonSource { type: 'addon'; addon: string; name: string; key: string }
/** The one player every client has: `key` is the address of a station. Only this service makes such titles. */
export const RADIO = 'radio';
export const radioSource = (url: string): AddonSource => ({ type: 'addon', addon: RADIO, name: 'Internet radio', key: url });

export interface Media {
  source: Source;
  title: string;
  artist: string;
  kind: 'audio' | 'video';
  live: boolean;
  duration: number | null; // seconds
  art: string | null;
  /** false: taken from a playlist without looking at it yet */
  probed: boolean;
}

export interface QueueItem extends Media { id: string; by: string }
export interface LibraryItem extends Media { id: string; favorite: boolean; by: string; size?: number }
export interface Playlist { id: string; name: string; items: Array<Media & { id: string }> }

export type Repeat = 'off' | 'one' | 'all';

export interface ChannelDoc {
  settings: Settings;
  volume: number;
  repeat: Repeat;
  shuffle: boolean;
  queue: QueueItem[];
  current: string | null;
  position: number;
  library: LibraryItem[];
  playlists: Playlist[];
  /** What needs MEDIA_FILES, kept out of sight while that is off */
  withheld?: { queue: QueueItem[]; library: LibraryItem[]; playlists: { id: string; items: Playlist['items'] }[] };
}

export const defaultSettings = (): Settings => ({
  enabled: false, audio: true, video: true, external: true, addons: true, defaultVolume: 70, maxVolume: 100,
  rules: { listen: ['all'], control: ['perm:MuteDeafen'], queue: ['perm:MuteDeafen'], source: ['perm:MuteDeafen'], manage: ['perm:Write'] }
});

export const emptyDoc = (): ChannelDoc => ({
  settings: defaultSettings(), volume: 70, repeat: 'off', shuffle: false, queue: [], current: null, position: 0, library: [], playlists: []
});

export type Status = 'stopped' | 'playing' | 'paused' | 'buffering';

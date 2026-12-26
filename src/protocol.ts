// The messages between mumh5 and this service. docs/protocol.md describes them.
import type { Repeat, Rights, Settings, Status } from './model.ts';

export const API_VERSIONS = [1];
export const VERSION = '0.1.0';
export const FEATURES: readonly string[] = ['radio', 'library', 'playlists'];
/** With MEDIA_FILES=on, when the service sends sound and picture itself */
export const FILE_FEATURES: readonly string[] = ['files', 'audio', 'video', 'hls', 'upload', 'relay', 'direct'];

/** mumh5 puts this and 32 hex digits into its plugin identity, which only Ice can read. */
export const IDENTITY_PREFIX = 'mumh5-media:1:';
/** The answer is a text message from the server itself to that one session. */
export const TICKET_PREFIX = 'mumh5-media-ticket:';

export interface Ticket { v: number[]; n: string; url: string; ticket: string }

export interface ItemView {
  id: string; title: string; artist: string; kind: 'audio' | 'video'; live: boolean; duration: number | null;
  art: string | null; by?: string; url?: string; favorite?: boolean; size?: number; file?: boolean;
  /** Played by this add-on in the client, at the position of the channel */
  addon?: { id: string; name: string; key: string };
}

export interface ChannelView {
  id: number;
  rights: Rights;
  allow: { audio: boolean; video: boolean; external: boolean; addons: boolean };
  rev: number; playRev: number; queueRev: number; libraryRev: number;
  status: Status;
  error: string | null;
  item: ItemView | null;
  position: number;
  seekable: boolean;
  /** Always 100: everyone sets their own volume, but clients from before that multiply by it */
  volume: 100; maxVolume: 100;
  repeat: Repeat; shuffle: boolean;
  queueLength: number;
  listeners: number; viewers: number;
}

export type SettingsView = Settings & { channel: number; mayDelegate: boolean };

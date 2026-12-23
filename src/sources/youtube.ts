// YouTube and YouTube Music. This service never fetches the sound or the picture: every listener's
// client plays the title in YouTube's own embedded player, and the player here only keeps the time.
// What it does fetch are names, through YouTube's public oEmbed and feed addresses, or its Data API
// when the operator has a key.
import { MediaError, errorText } from '../errors.ts';
import type { Media } from '../model.ts';
import type { NetGuard } from '../net/guard.ts';
import { get, peek } from '../net/http.ts';

export type YouTubeLink = { video: string } | { list: string };
const VIDEO = /^[A-Za-z0-9_-]{11}$/;
const API_PAGES = 4; // of 50 entries

/** A video or a playlist, or null when the address is not one of YouTube's. */
export function parseYouTube(raw: string): YouTubeLink | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (host !== 'youtu.be' && host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const video = host === 'youtu.be' ? u.pathname.slice(1).split('/')[0]
    : u.pathname === '/watch' ? u.searchParams.get('v') ?? ''
    : /^\/(?:shorts|embed|live|v)\/([^/]+)/.exec(u.pathname)?.[1] ?? '';
  // A song opened from a list carries both; the song is what was copied
  if (VIDEO.test(video)) return { video };
  const list = u.pathname === '/playlist' ? u.searchParams.get('list') ?? '' : '';
  // Mixes and "liked" lists are made for one account and cannot be read without it
  if (/^[A-Za-z0-9_-]{12,64}$/.test(list) && !/^(RD|LL|LM|WL)/.test(list)) return { list };
  throw new MediaError('unsupported', 'Not a video or a public playlist');
}

const clean = (s: unknown, max = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
// Songs of YouTube Music belong to channels named "<artist> - Topic"
const artist = (author: unknown) => clean(author).replace(/ - Topic$/, '').replace(/VEVO$/, '');
const decode = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#39);/g, (_m, n: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", amp: '&' })[n]!);

const medium = (video: string, title: unknown, author: unknown): Media => ({
  source: { type: 'youtube', video }, title: clean(title) || 'YouTube', artist: artist(author), kind: 'video', live: false, duration: null, art: null, probed: true
});

export function parseFeed(xml: string): Media[] {
  const out: Media[] = [];
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const field = (name: string) => decode(new RegExp(`<${name}>([^<]*)</${name}>`).exec(entry)?.[1] ?? '');
    if (VIDEO.test(field('yt:videoId'))) out.push(medium(field('yt:videoId'), field('title'), field('name')));
  }
  return out;
}

export function parseApiPage(page: any): { items: Media[]; next: string } {
  const items: Media[] = [];
  for (const { snippet: s } of Array.isArray(page?.items) ? page.items : []) {
    const id = s?.resourceId?.videoId;
    // Entries that were deleted or made private have no owner any more
    if (typeof id === 'string' && VIDEO.test(id) && s.videoOwnerChannelTitle) items.push(medium(id, s.title, s.videoOwnerChannelTitle));
  }
  return { items, next: typeof page?.nextPageToken === 'string' ? page.nextPageToken : '' };
}

export type Fetch = (url: string) => Promise<string>;

export class YouTube {
  private readonly fetch: Fetch;
  private readonly key: string;
  constructor(guard: NetGuard, key: string, fetch?: Fetch) {
    this.key = key;
    this.fetch = fetch ?? (async url => (await peek(await get(guard, url), 1024 * 1024)).toString('utf8'));
  }

  /** partial: the list is longer than what could be read. */
  async find(link: YouTubeLink): Promise<{ media: Media[]; partial: boolean }> {
    if ('video' in link) return { media: [await this.video(link.video)], partial: false };
    const found = await (this.key ? this.fromApi(link.list) : this.fromFeed(link.list));
    if (!found.media.length) throw new MediaError('unreachable', 'An empty or private playlist');
    return found;
  }

  private async video(id: string): Promise<Media> {
    let info: any;
    try {
      info = JSON.parse(await this.fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`));
    } catch (e) {
      // 401 and 403: the owner does not allow embedding
      if (/answered 40[13]$/.test(errorText(e))) throw new MediaError('not-embeddable');
      throw e instanceof MediaError ? e : new MediaError('unreachable', errorText(e));
    }
    return medium(id, info.title, info.author_name);
  }

  private async fromFeed(list: string) {
    const media = parseFeed(await this.fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${list}`));
    return { media, partial: media.length >= 15 }; // the feed has no more than 15
  }

  private async fromApi(list: string) {
    const media: Media[] = [];
    let token = '';
    for (let page = 0; page < API_PAGES; page++) {
      const query = new URLSearchParams({ part: 'snippet', maxResults: '50', playlistId: list, key: this.key, ...(token ? { pageToken: token } : {}) });
      let answer;
      // The address holds the key, so nothing of it may get into an error
      try { answer = parseApiPage(JSON.parse(await this.fetch(`https://www.googleapis.com/youtube/v3/playlistItems?${query}`))); } catch { throw new MediaError('unreachable', 'The YouTube API refused the playlist'); }
      media.push(...answer.items);
      token = answer.next;
      if (!token) break;
    }
    return { media, partial: !!token };
  }
}

// M3U and PLS lists. HLS playlists look like M3U but are streams; isHls tells them apart.

export interface Entry { url: string; title: string; duration: number | null }
const MAX_ENTRIES = 200;
const MAX_TITLE = 200;

export const isHls = (text: string): boolean => /^\s*#EXTM3U/.test(text) && /^#EXT-X-/m.test(text);

export function parseM3u(text: string): Entry[] {
  const out: Entry[] = [];
  let info: { title: string; duration: number | null } | null = null;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      // The comma first: one expression for all of it takes minutes on a long line without one
      const comma = line.indexOf(',');
      const m = comma < 0 ? null : /^#EXTINF:\s*(-?\d+(?:\.\d+)?)/.exec(line.slice(0, comma));
      if (m) info = { title: line.slice(comma + 1).trim().slice(0, MAX_TITLE), duration: Number(m[1]) > 0 ? Number(m[1]) : null };
      continue;
    }
    out.push({ url: line, title: info?.title ?? '', duration: info?.duration ?? null });
    info = null;
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

export function parsePls(text: string): Entry[] {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(File|Title|Length)(\d+)\s*=(.*)$/i.exec(line);
    if (m) fields.set(`${m[1].toLowerCase()}${Number(m[2])}`, m[3].trim().slice(0, m[1].toLowerCase() === 'file' ? undefined : MAX_TITLE));
  }
  const out: Entry[] = [];
  const numbers = [...fields.keys()].filter(k => k.startsWith('file')).map(k => Number(k.slice(4))).sort((a, b) => a - b);
  for (const n of numbers.slice(0, MAX_ENTRIES)) {
    const url = fields.get(`file${n}`);
    const length = Number(fields.get(`length${n}`));
    if (url) out.push({ url, title: fields.get(`title${n}`) ?? '', duration: length > 0 ? length : null });
  }
  return out;
}

/** The entries of a list, with relative addresses resolved; null when the text is no list. */
export function parsePlaylist(text: string, base: string): Entry[] | null {
  const entries = /^\s*\[playlist\]/i.test(text) ? parsePls(text) : /^\uFEFF?\s*#EXTM3U/.test(text) || looksLikeList(text) ? parseM3u(text) : null;
  if (!entries) return null;
  return entries.flatMap(e => {
    try { return [{ ...e, url: new URL(e.url, base).href }]; } catch { return []; }
  });
}

const looksLikeList = (text: string) => {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  return lines.length > 0 && lines.every(l => /^https?:\/\/\S+$/i.test(l));
};

/** The first list of segments that a list of qualities names, or null. */
export function firstVariant(text: string): string | null {
  let found = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) found = true;
    else if (found && line && !line.startsWith('#')) return line;
  }
  return null;
}

/** Station lists name several servers of one station; lists of tracks have durations or many entries. */
export const isOneStation = (entries: Entry[]): boolean =>
  entries.length <= 8 && entries.every(e => e.duration == null) && new Set(entries.map(e => e.title.replace(/\(#\d+.*?\)/, '').trim())).size <= 1;

// What survives a restart: one document per channel, and the uploaded files.
import { mkdirSync, rmSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { emptyDoc, radioSource, type ChannelDoc, type Media } from './model.ts';

export const newId = (): string => randomBytes(9).toString('base64url');
const validId = (id: string) => /^[A-Za-z0-9_-]{12}$/.test(id);

export interface StoredChannel { id: number; name: string; parent: number; doc: ChannelDoc }

/** Without titles of a kind that this version does not know; and what needs MEDIA_FILES is put
 *  aside while that is off, and back when it is on again. */
export function tidy(doc: ChannelDoc, files: boolean): ChannelDoc {
  const { withheld: old = { queue: [], library: [], playlists: [] }, ...rest } = doc;
  const known = <T extends Media>(list: T[]) => list.filter(m => ['url', 'file', 'addon'].includes(m.source?.type))
    // Stations were once sent by this service
    .map(m => (m.source.type === 'url' && m.live && m.kind === 'audio' && !/\.m3u8/i.test(m.source.url) ? { ...m, source: radioSource(m.source.url) } : m));
  const usable = (m: Media) => files || m.source.type === 'addon' || (m.source.type === 'url' && !m.probed);
  const sort = <T extends Media>(list: T[], aside: T[]) => {
    const all = known([...list, ...aside]);
    return { here: all.filter(usable), aside: all.filter(m => !usable(m)) };
  };
  const queue = sort(doc.queue, old.queue), library = sort(doc.library, old.library);
  const lists = doc.playlists.map(p => ({ p, ...sort(p.items, old.playlists.find(o => o.id === p.id)?.items ?? []) }));
  const withheld = { queue: queue.aside, library: library.aside, playlists: lists.filter(l => l.aside.length).map(l => ({ id: l.p.id, items: l.aside })) };
  return {
    ...rest, queue: queue.here, library: library.here, playlists: lists.map(l => ({ ...l.p, items: l.here })),
    ...(!queue.here.some(i => i.id === doc.current) && { current: null, position: 0 }),
    ...((withheld.queue.length || withheld.library.length || withheld.playlists.length) && { withheld })
  };
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    for (const sub of ['', 'files', 'art', 'incoming']) mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
    // Uploads that a crash left half done
    for (const f of readdirSync(path.join(dir, 'incoming'))) rmSync(path.join(dir, 'incoming', f), { force: true });
    this.db = new DatabaseSync(path.join(dir, 'media.sqlite'));
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent INTEGER NOT NULL, doc TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, channel INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS art (id TEXT PRIMARY KEY, channel INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE);
      PRAGMA user_version = 1;`);
  }

  load(files: boolean): StoredChannel[] {
    return this.db.prepare('SELECT id, name, parent, doc FROM channels').all().map(row => {
      const saved = JSON.parse(String(row.doc)) as Partial<ChannelDoc> & { volume?: number; settings?: { defaultVolume?: number; maxVolume?: number } };
      // Saved by builds that had a volume for everyone
      delete saved.volume; delete saved.settings?.defaultVolume; delete saved.settings?.maxVolume;
      const base = emptyDoc();
      const settings = { ...base.settings, ...saved.settings, rules: { ...base.settings.rules, ...saved.settings?.rules } };
      return { id: Number(row.id), name: String(row.name), parent: Number(row.parent), doc: tidy({ ...base, ...saved, settings }, files) };
    });
  }

  save(c: StoredChannel): void {
    this.db.prepare('INSERT INTO channels (id, name, parent, doc) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, parent = excluded.parent, doc = excluded.doc')
      .run(c.id, c.name, c.parent, JSON.stringify(c.doc));
  }

  removeChannel(id: number): void {
    const files = this.db.prepare('SELECT id FROM files WHERE channel = ?').all(id).map(r => String(r.id));
    const art = this.db.prepare('SELECT id FROM art WHERE channel = ?').all(id).map(r => String(r.id));
    this.db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    for (const f of files) rmSync(this.filePath(f), { force: true });
    for (const a of art) rmSync(this.artPath(a), { force: true });
  }

  private at(sub: string, id: string): string {
    if (!validId(id)) throw new Error('Bad id');
    return path.join(this.dir, sub, id);
  }
  filePath(id: string): string { return this.at('files', id); }
  artPath(id: string): string { return `${this.at('art', id)}.jpg`; }
  incomingPath(id: string): string { return this.at('incoming', id); }

  addFile(id: string, channel: number): number {
    const size = statSync(this.filePath(id)).size;
    this.db.prepare('INSERT INTO files (id, channel, size) VALUES (?, ?, ?)').run(id, channel, size);
    return size;
  }
  removeFile(id: string): void {
    this.db.prepare('DELETE FROM files WHERE id = ?').run(id);
    rmSync(this.filePath(id), { force: true });
  }
  addArt(id: string, channel: number): void { this.db.prepare('INSERT INTO art (id, channel) VALUES (?, ?)').run(id, channel); }
  removeArt(id: string): void {
    this.db.prepare('DELETE FROM art WHERE id = ?').run(id);
    rmSync(this.artPath(id), { force: true });
  }
  fileIds(channel: number): string[] { return this.db.prepare('SELECT id FROM files WHERE channel = ?').all(channel).map(r => String(r.id)); }
  artIds(channel: number): string[] { return this.db.prepare('SELECT id FROM art WHERE channel = ?').all(channel).map(r => String(r.id)); }

  /** Bytes of uploaded files, of one channel or of all. */
  usage(channel?: number): number {
    const row = channel == null
      ? this.db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files').get()
      : this.db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE channel = ?').get(channel);
    return Number(row?.n ?? 0);
  }
  close(): void { this.db.close(); }
}

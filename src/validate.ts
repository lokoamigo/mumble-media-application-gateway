// Checks on what clients send. Everything from outside goes through here first.
import { MediaError } from './errors.ts';
import { RADIO, type Media } from './model.ts';

type Fields = Record<string, unknown>;
const bad = (name: string): never => { throw new MediaError('bad-request', `Bad ${name}`); };

export const text = (m: Fields, name: string, max = 200): string => {
  const v = m[name];
  if (typeof v !== 'string') return bad(name);
  const s = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim();
  return s && s.length <= max ? s : bad(name);
};
export const optionalText = (m: Fields, name: string, max = 200): string => (m[name] == null || m[name] === '' ? '' : text(m, name, max));
export const id = (m: Fields, name: string): string => {
  const v = m[name];
  return typeof v === 'string' && /^[A-Za-z0-9_-]{12}$/.test(v) ? v : bad(name);
};
export const number = (m: Fields, name: string, min: number, max: number): number => {
  const v = m[name];
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : bad(name);
};
export const integer = (m: Fields, name: string, min: number, max: number): number => {
  const v = number(m, name, min, max);
  return Number.isInteger(v) ? v : bad(name);
};
export const flag = (m: Fields, name: string): boolean => (typeof m[name] === 'boolean' ? m[name] : bad(name));

/** Titles that an add-on in the clients plays. This service knows nothing about them, so the client names them. */
export const addonTitles = (m: Fields): Media[] => {
  const addon = m.addon as Fields | undefined, titles = m.titles;
  if (!addon || typeof addon !== 'object' || typeof addon.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(addon.id) || addon.id === RADIO) return bad('addon');
  if (!Array.isArray(titles) || !titles.length || titles.length > 200) return bad('titles');
  const { id } = addon, name = text(addon, 'name', 60);
  return titles.map((t: Fields | null) => {
    if (!t || typeof t !== 'object' || typeof t.key !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(t.key)) return bad('key');
    const live = t.live === true;
    return {
      source: { type: 'addon', addon: id, name, key: t.key }, title: text(t, 'title'), artist: optionalText(t, 'artist'), kind: t.kind === 'audio' ? 'audio' : 'video',
      live, duration: live || t.duration == null ? null : number(t, 'duration', 1, 172800), art: null, probed: true
    };
  });
};

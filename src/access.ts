// Media rights on top of Mumble's own permissions and groups. Mumble's permission bits stay as
// they are: a rule names groups of the channel (as in its ACL) or a Mumble permission.
import { RIGHTS, type Right, type Rights, type Rules } from './model.ts';

export const PERMISSIONS: Record<string, number> = {
  Write: 0x1, Traverse: 0x2, Enter: 0x4, Speak: 0x8, MuteDeafen: 0x10, Move: 0x20, MakeChannel: 0x40, LinkChannel: 0x80,
  Whisper: 0x100, TextMessage: 0x200, MakeTempChannel: 0x400, Listen: 0x800
};

export interface Person {
  userId: number;    // -1: not registered; 0: SuperUser
  hash: string;      // of the certificate, or ''
  channelId: number;
}

export interface ChannelAccess {
  channelId: number;
  permissions: number;               // what Mumble says this person may do in the channel
  groups: Map<string, Set<number>>;  // members of the channel's groups, inherited ones included
}

export function matches(rule: string, person: Person, access: ChannelAccess): boolean {
  if (rule.startsWith('perm:')) {
    const bit = PERMISSIONS[rule.slice(5)];
    return !!bit && (access.permissions & bit) !== 0;
  }
  if (rule === 'all') return true;
  if (rule === 'auth') return person.userId >= 0;
  if (rule === 'in') return person.channelId === access.channelId;
  if (rule === 'out') return person.channelId !== access.channelId;
  if (rule.startsWith('$')) return !!person.hash && rule.slice(1).toLowerCase() === person.hash;
  return person.userId >= 0 && !!access.groups.get(rule.toLowerCase())?.has(person.userId);
}

export function rightsOf(rules: Rules, person: Person, access: ChannelAccess): Rights {
  // Write is Mumble's "may change everything here", and SuperUser is never refused
  const admin = person.userId === 0 || (access.permissions & PERMISSIONS.Write) !== 0;
  const has = (right: Right) => admin || rules[right].some(rule => matches(rule, person, access));
  const rights = Object.fromEntries(RIGHTS.map(r => [r, has(r)])) as Rights;
  // Who runs the player may also use it
  if (rights.manage) rights.control = rights.queue = rights.source = rights.listen = true;
  return rights;
}

export function validRule(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  if (value.startsWith('perm:')) return Object.hasOwn(PERMISSIONS, value.slice(5));
  if (value.startsWith('$')) return /^\$[0-9a-f]{40}$/i.test(value);
  // "~", "!" and "#" change what a group means in Mumble; they are not supported, so not accepted
  return /^[\p{L}\p{N}_. -]+$/u.test(value);
}

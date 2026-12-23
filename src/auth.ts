// Ties a connection to a Mumble session without a user account for the service.
//
// A client that knows this service puts a random number into its plugin identity. Mumble never
// passes that on to other users, but Ice shows it. The service answers with a text message from
// the server to that session alone, carrying the address and a ticket that works once. Session
// numbers are reused by Mumble, so the random number stays part of the check for as long as the
// connection lives: whoever gets the same session number next does not have it.
import { randomBytes } from 'node:crypto';
import type { IceUser } from './ice/index.ts';
import { API_VERSIONS, IDENTITY_PREFIX, TICKET_PREFIX, type Ticket } from './protocol.ts';

const TICKET_AGE = 60000;
const PER_MINUTE = 8;

export const nonceOf = (user: Pick<IceUser, 'identity'>): string | null => {
  if (!user.identity.startsWith(IDENTITY_PREFIX)) return null;
  const nonce = user.identity.slice(IDENTITY_PREFIX.length);
  return /^[0-9a-f]{32}$/.test(nonce) ? nonce : null;
};

export class Tickets {
  private readonly url: string;
  private readonly send: (session: number, text: string) => Promise<void>;
  private readonly now: () => number;
  private readonly tickets = new Map<string, { session: number; nonce: string; until: number }>();
  private readonly answered = new Map<number, { nonce: string; times: number[] }>();

  constructor(url: string, send: (session: number, text: string) => Promise<void>, now: () => number = Date.now) {
    this.url = url;
    this.send = send;
    this.now = now;
  }

  /** Looks for clients that ask, with every look at the server. */
  scan(users: Map<number, IceUser>): void {
    const now = this.now();
    for (const [t, v] of this.tickets) if (v.until < now) this.tickets.delete(t);
    for (const id of this.answered.keys()) if (!users.has(id)) this.answered.delete(id);
    for (const user of users.values()) {
      const nonce = nonceOf(user);
      if (!nonce) continue;
      const before = this.answered.get(user.session);
      if (before?.nonce === nonce) continue;
      const times = (before?.times ?? []).filter(t => now - t < 60000);
      if (times.length >= PER_MINUTE) continue;
      this.answered.set(user.session, { nonce, times: [...times, now] });
      const ticket = randomBytes(32).toString('base64url');
      this.tickets.set(ticket, { session: user.session, nonce, until: now + TICKET_AGE });
      const message: Ticket = { v: API_VERSIONS, n: nonce, url: this.url, ticket };
      this.send(user.session, TICKET_PREFIX + Buffer.from(JSON.stringify(message)).toString('base64url'))
        .catch(() => { this.tickets.delete(ticket); this.answered.delete(user.session); });
    }
  }

  /** Uses a ticket up. */
  redeem(ticket: unknown): { session: number; nonce: string } | null {
    if (typeof ticket !== 'string') return null;
    const found = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return found && found.until >= this.now() ? { session: found.session, nonce: found.nonce } : null;
  }
}

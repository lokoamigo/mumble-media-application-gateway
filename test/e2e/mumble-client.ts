// Just enough of a Mumble client for the tests: log in, move, set the plugin identity, read
// messages, create and remove channels.
import tls from 'node:tls';
import { linkIdentity } from '../../src/relay/cert.ts';

type Field = number | string | Uint8Array;
function encode(fields: Record<number, Field>): Buffer {
  const out: Buffer[] = [];
  const varint = (n: number) => { const b: number[] = []; let v = BigInt(n); do { b.push(Number(v & 127n) | (v > 127n ? 128 : 0)); v >>= 7n; } while (v); return Buffer.from(b); };
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'number') out.push(varint(Number(k) << 3), varint(v));
    else { const b = Buffer.from(v as string); out.push(varint((Number(k) << 3) | 2), varint(b.length), b); }
  }
  return Buffer.concat(out);
}
function decode(data: Buffer): Map<number, (number | Buffer)[]> {
  const out = new Map<number, (number | Buffer)[]>();
  let at = 0;
  const varint = () => { let r = 0n, s = 0n; for (;;) { const b = data[at++]; r |= BigInt(b & 127) << s; if (b < 128) return Number(r); s += 7n; } };
  while (at < data.length) {
    const key = varint();
    let v: number | Buffer;
    if ((key & 7) === 0) v = varint();
    else if ((key & 7) === 2) { const n = varint(); v = data.subarray(at, at += n); }
    else at += (key & 7) === 5 ? 4 : 8, v = 0;
    out.set(key >> 3, [...out.get(key >> 3) ?? [], v]);
  }
  return out;
}

const VERSION = 0, AUTHENTICATE = 2, PING = 3, REJECT = 4, SERVER_SYNC = 5, CHANNEL_REMOVE = 6, CHANNEL_STATE = 7, USER_REMOVE = 8, USER_STATE = 9, TEXT = 11;

export class TestUser {
  readonly identity = linkIdentity();
  session = 0;
  channels = new Map<string, number>();
  users = new Map<number, string>();
  /** Everything sent to this user as text, with whether a person sent it */
  texts: { from: number | null; text: string }[] = [];
  private socket!: tls.TLSSocket;
  private timer!: ReturnType<typeof setInterval>;

  static async join(host: string, port: number, name: string, password = ''): Promise<TestUser> {
    const u = new TestUser();
    await new Promise<void>((resolve, reject) => {
      u.socket = tls.connect({ host, port, cert: u.identity.cert, key: u.identity.key, rejectUnauthorized: false }, () => {
        u.send(VERSION, { 1: (1 << 16) | (5 << 8), 2: 'media test' });
        u.send(AUTHENTICATE, { 1: name, 2: password, 5: 1 });
      });
      let held = Buffer.alloc(0);
      u.socket.on('error', reject);
      u.socket.on('data', (d: Buffer) => {
        held = Buffer.concat([held, d]);
        while (held.length >= 6 && held.length >= 6 + held.readUInt32BE(2)) {
          const type = held.readUInt16BE(0), n = held.readUInt32BE(2);
          if (type !== 1) u.receive(type, decode(held.subarray(6, 6 + n)), resolve, reject);
          held = held.subarray(6 + n);
        }
      });
    });
    u.timer = setInterval(() => u.send(PING, { 1: Date.now() }), 5000);
    return u;
  }

  private receive(type: number, m: Map<number, (number | Buffer)[]>, ok: () => void, fail: (e: Error) => void): void {
    const n = (k: number) => m.get(k)?.[0] as number | undefined;
    const s = (k: number) => m.get(k)?.[0]?.toString();
    if (type === REJECT) fail(new Error(`rejected: ${s(2)}`));
    else if (type === SERVER_SYNC) { this.session = n(1)!; ok(); }
    else if (type === CHANNEL_STATE && s(3) != null) this.channels.set(s(3)!, n(1) ?? 0);
    else if (type === CHANNEL_REMOVE) for (const [k, v] of this.channels) { if (v === n(1)) this.channels.delete(k); }
    else if (type === USER_STATE && s(3) != null) this.users.set(n(1)!, s(3)!);
    else if (type === USER_REMOVE) this.users.delete(n(1)!);
    else if (type === TEXT) this.texts.push({ from: n(1) ?? null, text: s(5) ?? '' });
  }

  private send(type: number, fields: Record<number, Field>): void {
    const body = encode(fields), head = Buffer.alloc(6);
    head.writeUInt16BE(type, 0);
    head.writeUInt32BE(body.length, 2);
    this.socket.write(Buffer.concat([head, body]));
  }

  pluginIdentity(value: string): void { this.send(USER_STATE, { 1: this.session, 13: value }); }
  move(channel: number): void { this.send(USER_STATE, { 1: this.session, 5: channel }); }
  createChannel(name: string): void { this.send(CHANNEL_STATE, { 2: 0, 3: name }); }
  removeChannel(id: number): void { this.send(CHANNEL_REMOVE, { 1: id }); }
  leave(): void { clearInterval(this.timer); this.socket.destroy(); }
}

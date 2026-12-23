// The service's side of a mumpeer pair (docs/protocol.md there, TLS over TCP) for one listener.
// mumh5 sends each packet with a lane number in front and gives both sides made-up addresses;
// here a UDP socket on loopback stands in for the other side, so the WebRTC stack sees an
// ordinary peer and needs no TURN client.
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { RelayStatus } from './api.ts';
import type { LinkIdentity } from './cert.ts';

const ALPN = 'mumpeer/1';
const MAX_FRAME = 1500;
const MAX_BACKLOG = 256 * 1024;
const LANE = 0;
/** mumh5 takes the low side (192.0.2.1); this is the address it is allowed to reach on lane 0. */
export const SERVER_SIDE = { ip: '192.0.2.2', port: 40000 + LANE };

export class RelayLink {
  /** The loopback port that stands for the listener. */
  port = 0;
  dropped = 0;
  readonly ready: Promise<void>;
  private readonly socket: tls.TLSSocket;
  private readonly udp = dgram.createSocket('udp4');
  private readonly onClose: (reason: string) => void;
  private held: Buffer = Buffer.alloc(0);
  private bound = false;
  private ended = false;
  private target = 0; // the WebRTC stack's port
  private done!: () => void;
  private fail!: (e: Error) => void;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(relay: RelayStatus, dialHost: string, token: string, identity: LinkIdentity, onClose: (reason: string) => void) {
    this.onClose = onClose;
    this.ready = new Promise((resolve, reject) => { this.done = resolve; this.fail = reject; });
    this.ready.catch(() => {});
    this.udp.on('error', () => this.close('The loopback socket failed'));
    this.udp.on('message', (data, from) => {
      if (from.port !== this.target || from.address !== '127.0.0.1' || !this.bound || data.length >= MAX_FRAME) return;
      // Late media is worthless: drop it instead of queueing behind a slow link
      if (this.socket.writableLength > MAX_BACKLOG) { this.dropped++; return; }
      this.frame(1, Buffer.concat([Buffer.from([LANE]), data]));
    });
    this.socket = tls.connect({
      host: dialHost || relay.host, port: relay.tcp, servername: net.isIP(relay.host) ? undefined : relay.host,
      cert: identity.cert, key: identity.key, minVersion: 'TLSv1.3', ALPNProtocols: [ALPN], rejectUnauthorized: false
    });
    this.socket.setNoDelay(true);
    // The listener still has to get the token and connect
    this.timer = setTimeout(() => this.close('The listener did not reach the relay in time'), 25000);
    this.socket.once('secureConnect', () => {
      const fp = this.socket.getPeerX509Certificate()?.fingerprint256.replaceAll(':', '').toLowerCase();
      if (fp !== relay.fp || this.socket.alpnProtocol !== ALPN) return this.close('The relay has another certificate or protocol');
      this.frame(0, Buffer.from(JSON.stringify({ v: 1, t: 'bind', tok: token })));
    });
    this.socket.on('data', (d: Buffer) => this.read(d));
    this.socket.on('error', e => this.close(`The relay link failed: ${e.message}`));
    this.socket.on('close', () => this.close('The relay closed the link'));
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => { this.udp.once('error', reject); this.udp.bind(0, '127.0.0.1', resolve); });
    this.port = (this.udp.address() as AddressInfo).port;
  }

  /** Where the WebRTC stack listens on loopback. */
  connect(port: number): void { this.target = port; }

  private frame(type: number, data: Uint8Array): void {
    this.socket.write(Buffer.concat([Buffer.from([type, data.length >> 8, data.length & 255]), data]));
  }

  private read(chunk: Buffer): void {
    this.held = this.held.length ? Buffer.concat([this.held, chunk]) : chunk;
    while (!this.ended && this.held.length >= 3) {
      const type = this.held[0], length = this.held.readUInt16BE(1);
      if (length > MAX_FRAME || type > 1) return this.close('Bad frame from the relay');
      if (this.held.length < length + 3) return;
      const data = this.held.subarray(3, length + 3);
      this.held = this.held.subarray(length + 3);
      if (type === 0) this.control(data);
      else if (this.bound && data[0] === LANE && data.length > 1 && this.target) this.udp.send(data.subarray(1), this.target, '127.0.0.1');
    }
  }

  private control(data: Buffer): void {
    let msg: any;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return this.close('Bad control message from the relay'); }
    if (msg?.t === 'waiting') return;
    if (msg?.t === 'ready') { this.bound = true; clearTimeout(this.timer); this.done(); return; }
    this.close(`The relay refused the link (${String(msg?.code ?? msg?.t).slice(0, 40)})`);
  }

  close(reason = 'Closed'): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.socket.destroy();
    this.udp.close();
    this.fail(new Error(reason));
    this.onClose(reason);
  }
}

// mumpeer's allowlist API (docs/api.md there): the service asks for a pair itself, so no bot on
// the Mumble server is involved.
import http from 'node:http';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { Config } from '../config.ts';
import { errorText } from '../errors.ts';
import { logger } from '../log.ts';

const log = logger('relay');
const POLL = 25000; // mumpeer takes its caller for gone after 90 s

export interface RelayStatus { host: string; tcp: number; fp: string }

export class RelayApi {
  status: RelayStatus | null = null;
  onChange: () => void = () => {};
  private readonly config: NonNullable<Config['relay']>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private said = '';

  constructor(config: NonNullable<Config['relay']>) { this.config = config; }

  private call(method: string, path: string, body?: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const url = new URL(path, this.config.api);
      const secure = url.protocol === 'https:';
      const payload = body ? JSON.stringify(body) : undefined;
      const req = (secure ? https : http).request(url, {
        method, agent: false, timeout: 5000,
        headers: { Authorization: `Bearer ${this.config.secret}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
        ...(secure ? { rejectUnauthorized: false } : {}) // checked against the pinned fingerprint below
      });
      const send = () => req.end(payload);
      if (secure) {
        req.once('socket', socket => socket.once('secureConnect', () => {
          const fp = (socket as TLSSocket).getPeerX509Certificate()?.fingerprint256.replaceAll(':', '').toLowerCase();
          if (fp === this.config.fingerprint) send();
          else req.destroy(new Error('The relay API has another certificate than MUMPEER_API_FP'));
        }));
      } else send();
      req.on('timeout', () => req.destroy(new Error('The relay API did not answer')));
      req.on('error', reject);
      req.on('response', res => {
        let text = '';
        res.on('data', d => { if (text.length < 65536) text += d; });
        res.on('error', reject);
        res.on('end', () => {
          let json: any = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* reported by its status */ }
          if (res.statusCode! >= 200 && res.statusCode! < 300) resolve(json);
          else reject(new Error(`The relay API answered ${res.statusCode} ${json?.code ?? ''}`.trim()));
        });
      });
    });
  }

  async start(): Promise<void> {
    const before = JSON.stringify(this.status);
    try {
      const s = await this.call('GET', '/v1/status');
      const usable = !Array.isArray(s?.uses) || s.uses.includes('screen_share');
      if (typeof s?.host !== 'string' || !Number.isInteger(s.tcp) || !/^[0-9a-f]{64}$/.test(s.fp)) throw new Error('Unexpected status answer');
      if (!usable) throw new Error('The relay does not allow the use screen_share');
      this.status = { host: s.host, tcp: s.tcp, fp: s.fp };
      this.said = '';
    } catch (e) {
      this.status = null;
      if (this.said !== errorText(e)) log.warn(`mumpeer is unavailable: ${errorText(e)}`);
      this.said = errorText(e);
    }
    if (JSON.stringify(this.status) !== before) {
      if (this.status) log.info(`mumpeer at ${this.status.host}:${this.status.tcp}`);
      this.onChange();
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.start(), this.status ? POLL : 5000);
  }

  /** A token for exactly these two certificates; it works once per side and runs out within minutes. */
  async pair(a: string, b: string): Promise<string> {
    const { tok } = await this.call('POST', '/v1/pairs', { a, b, use: 'screen_share' });
    if (!/^[A-Za-z0-9_-]{43}$/.test(tok)) throw new Error('The relay API gave no token');
    return tok;
  }

  /** Takes the certificate of a finished link off the relay's list, which also ends the link. */
  revoke(hash: string): void {
    this.call('DELETE', `/v1/peers/${hash}`).catch(e => log.debug(errorText(e)));
  }

  stop(): void { this.stopped = true; clearTimeout(this.timer); }
}

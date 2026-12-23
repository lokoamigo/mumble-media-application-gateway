// The WebRTC connection to one listener. The service only sends; both routes carry the same
// already encoded packets, so another listener costs encryption and bandwidth but no encoding.
import { MediaStreamTrack, RTCPeerConnection, useH264, useOPUS, useVP8, type RTCRtpSender } from 'werift';
import type { Config } from '../config.ts';
import { MediaError } from '../errors.ts';
import { logger } from '../log.ts';
import { RelayLink, SERVER_SIDE } from '../relay/link.ts';
import type { MediaKind } from './pipeline.ts';

const log = logger('peer');
const CONNECT_TIMEOUT = 30000;

const CANDIDATE = /^a=candidate:.*\r?\n/gm;
const candidate = (ip: string, port: number) => `a=candidate:1 1 udp 2130706431 ${ip} ${port} typ host\r\n`;

/** Replaces every ICE candidate in a description by the given ones, in each media section. */
export function withCandidates(sdp: string, list: { ip: string; port: number }[]): string {
  const bare = sdp.replace(CANDIDATE, '').replace(/^a=end-of-candidates\r?\n/gm, '');
  const lines = `${list.map(c => candidate(c.ip, c.port)).join('')}a=end-of-candidates\r\n`;
  return bare.replace(/^(m=.*\r?\n(?:c=.*\r?\n)?)/gm, `$1${lines}`);
}

export function hostPorts(sdp: string): number[] {
  return [...new Set([...sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ \S+ (\d+) typ host/gim)].map(m => Number(m[1])))];
}

export class Peer {
  video = true;
  connected = false;
  onConnected: () => void = () => {};
  private readonly pc: RTCPeerConnection;
  private readonly link: RelayLink | null;
  private readonly senders: Record<MediaKind, RTCRtpSender>;
  private readonly publicIps: string[];
  private closed = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly onClose: (reason: string) => void;

  constructor(config: Config, link: RelayLink | null, onClose: (reason: string) => void) {
    this.link = link;
    this.onClose = onClose;
    this.publicIps = config.publicIps;
    this.pc = new RTCPeerConnection({
      iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: !link,
      // Sound and picture on one port from the start; otherwise each has its own until the answer comes
      bundlePolicy: 'max-bundle',
      ...(link ? { iceInterfaceAddresses: { udp4: '127.0.0.1' } } : { icePortRange: config.udpPorts }),
      codecs: {
        audio: [useOPUS({ parameters: `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=${config.audioKbps * 1000}` })],
        video: [config.video.codec === 'vp8' ? useVP8() : useH264()]
      }
    });
    const add = (kind: MediaKind) => this.pc.addTransceiver(new MediaStreamTrack({ kind }), { direction: 'sendonly' }).sender;
    this.senders = { audio: add('audio'), video: add('video') };
    this.timer = setTimeout(() => this.close('No connection came up'), CONNECT_TIMEOUT);
    this.pc.connectionStateChange.subscribe(state => {
      if (state === 'connected') { this.connected = true; clearTimeout(this.timer); this.onConnected(); }
      else if (state === 'failed' || state === 'closed') this.close(`The connection ${state}`);
    });
  }

  async offer(): Promise<string> {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    const sdp = this.pc.localDescription!.sdp;
    const ports = hostPorts(sdp);
    if (this.link) {
      if (!ports.length) throw new Error('No loopback candidate');
      this.link.connect(ports[0]);
      return withCandidates(sdp, [SERVER_SIDE]);
    }
    if (!ports.length) { log.warn('no free UDP port for another listener; MEDIA_UDP_PORTS is too small'); throw new MediaError('server-busy'); }
    // Behind one-to-one NAT (or in a container) the machine does not know its public address
    if (this.publicIps.length) return withCandidates(sdp, this.publicIps.flatMap(ip => ports.map(port => ({ ip, port }))));
    return sdp;
  }

  async answer(sdp: string): Promise<void> {
    // Over the relay the listener is behind the loopback socket, whatever addresses it names
    await this.pc.setRemoteDescription({ type: 'answer', sdp: this.link ? withCandidates(sdp, [{ ip: '127.0.0.1', port: this.link.port }]) : sdp });
  }

  send(kind: MediaKind, data: Buffer): void {
    if (this.closed || !this.connected || (kind === 'video' && !this.video)) return;
    this.senders[kind].sendRtp(data).catch(e => log.debug(String(e)));
  }

  close(reason = 'Closed'): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.pc.close().catch(() => {});
    this.link?.close();
    this.onClose(reason);
  }
}

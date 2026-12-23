import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface Config {
  listenHost: string;
  listenPort: number;
  /** What clients are told: https://host[:port][/path], without a slash at the end */
  publicUrl: string;
  tls: { cert: string; key: string } | null;
  dataDir: string;
  ice: { host: string; port: number; secret: string; serverId: number };
  relay: { api: string; secret: string; fingerprint: string; dialHost: string } | null;
  direct: boolean;
  publicIps: string[];
  udpPorts: [number, number];
  allowHosts: string[];
  youtube: { on: boolean; key: string };
  ffmpeg: string;
  ffprobe: string;
  video: { codec: 'vp8' | 'h264'; kbps: number; height: number; fps: number };
  audioKbps: number;
  limits: {
    channels: number;            // channels playing at the same time
    listenersPerChannel: number;
    listeners: number;
    egressMbps: number;          // all streams together
    uploadMb: number;            // one file
    channelStorageMb: number;
    storageMb: number;
    queue: number;
    library: number;
    idleMinutes: number;         // pause when nobody listens for this long; 0: never
  };
}

type Env = Record<string, string | undefined>;

function secret(env: Env, name: string): string {
  const file = env[`${name}_FILE`];
  return (file ? readFileSync(file, 'utf8') : env[name] ?? '').trim();
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function hostPort(value: string, name: string, fallbackPort: number): [string, number] {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(value.trim());
  const port = m ? Number(m[3] ?? fallbackPort) : 0;
  if (!m || port > 65535) throw new Error(`${name} must be host:port`);
  return [m[1] ?? m[2], port];
}

const list = (value: string | undefined) => (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
const loopback = (host: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(host);

export function loadConfig(env: Env = process.env): Config {
  const [listenHost, listenPort] = hostPort(env.MEDIA_LISTEN || '127.0.0.1:8470', 'MEDIA_LISTEN', 8470);
  const url = new URL(env.MEDIA_PUBLIC_URL || `http://127.0.0.1:${listenPort}`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) {
    throw new Error('MEDIA_PUBLIC_URL must be https:// (http:// only works on loopback, for tests)');
  }
  const cert = env.MEDIA_TLS_CERT, key = env.MEDIA_TLS_KEY;
  if (!cert !== !key) throw new Error('MEDIA_TLS_CERT and MEDIA_TLS_KEY belong together');

  const [iceHost, icePort] = hostPort(env.MUMBLE_ICE || '127.0.0.1:6502', 'MUMBLE_ICE', 6502);
  const iceSecret = secret(env, 'MUMBLE_ICE_SECRET');
  if (!iceSecret) throw new Error('Set MUMBLE_ICE_SECRET (or MUMBLE_ICE_SECRET_FILE) to the write secret of the Mumble server');

  let relay: Config['relay'] = null;
  if (env.MUMPEER_API) {
    const api = new URL(env.MUMPEER_API);
    const relaySecret = secret(env, 'MUMPEER_API_SECRET');
    const fingerprint = (env.MUMPEER_API_FP ?? '').replaceAll(':', '').toLowerCase();
    if (!relaySecret) throw new Error('MUMPEER_API needs MUMPEER_API_SECRET (or MUMPEER_API_SECRET_FILE)');
    if (api.protocol === 'https:' ? !/^[0-9a-f]{64}$/.test(fingerprint) : !(api.protocol === 'http:' && loopback(api.hostname))) {
      throw new Error('MUMPEER_API must be http:// on loopback, or https:// with MUMPEER_API_FP');
    }
    relay = { api: api.origin, secret: relaySecret, fingerprint, dialHost: env.MUMPEER_DIAL_HOST?.trim() ?? '' };
  }

  const publicIps = list(env.MEDIA_PUBLIC_IPS);
  const direct = env.MEDIA_DIRECT ? env.MEDIA_DIRECT === 'on' : !relay || publicIps.length > 0;
  if (!direct && !relay) throw new Error('With MEDIA_DIRECT=off a relay is needed: set MUMPEER_API');
  const ports = /^(\d+)-(\d+)$/.exec(env.MEDIA_UDP_PORTS || '50000-50199');
  if (!ports || Number(ports[1]) < 1024 || Number(ports[2]) > 65535 || Number(ports[1]) >= Number(ports[2])) throw new Error('MEDIA_UDP_PORTS must be a range like 50000-50199');
  const codec = env.MEDIA_VIDEO_CODEC || 'vp8';
  if (codec !== 'vp8' && codec !== 'h264') throw new Error('MEDIA_VIDEO_CODEC must be vp8 or h264');

  return {
    listenHost, listenPort,
    publicUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    tls: cert && key ? { cert, key } : null,
    dataDir: path.resolve(env.MEDIA_DATA_DIR || 'data'),
    ice: { host: iceHost, port: icePort, secret: iceSecret, serverId: int(env, 'MUMBLE_SERVER_ID', 1, 1, 1e9) },
    relay, direct, publicIps,
    udpPorts: [Number(ports[1]), Number(ports[2])],
    allowHosts: list(env.MEDIA_ALLOW_HOSTS).map(h => h.toLowerCase()),
    youtube: { on: env.MEDIA_YOUTUBE !== 'off', key: secret(env, 'MEDIA_YOUTUBE_KEY') },
    ffmpeg: env.MEDIA_FFMPEG || 'ffmpeg',
    ffprobe: env.MEDIA_FFPROBE || 'ffprobe',
    video: {
      codec,
      kbps: int(env, 'MEDIA_VIDEO_KBPS', 2500, 200, 8000),
      height: int(env, 'MEDIA_VIDEO_HEIGHT', 720, 144, 1080),
      fps: int(env, 'MEDIA_VIDEO_FPS', 30, 5, 60)
    },
    audioKbps: int(env, 'MEDIA_AUDIO_KBPS', 160, 48, 320),
    limits: {
      channels: int(env, 'MEDIA_MAX_CHANNELS', 4, 1, 100),
      listenersPerChannel: int(env, 'MEDIA_MAX_LISTENERS_PER_CHANNEL', 25, 1, 500),
      listeners: int(env, 'MEDIA_MAX_LISTENERS', 100, 1, 2000),
      egressMbps: int(env, 'MEDIA_MAX_EGRESS_MBPS', 200, 1, 10000),
      uploadMb: int(env, 'MEDIA_MAX_UPLOAD_MB', 1024, 1, 100000),
      channelStorageMb: int(env, 'MEDIA_CHANNEL_STORAGE_MB', 5120, 1, 1000000),
      storageMb: int(env, 'MEDIA_STORAGE_MB', 20480, 1, 10000000),
      queue: int(env, 'MEDIA_MAX_QUEUE', 500, 1, 5000),
      library: int(env, 'MEDIA_MAX_LIBRARY', 500, 1, 5000),
      idleMinutes: int(env, 'MEDIA_IDLE_MINUTES', 30, 0, 100000)
    }
  };
}

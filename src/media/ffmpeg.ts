// Everything about calling ffmpeg and ffprobe. They get a bare environment (no secrets), only the
// formats and protocols they need, and reach the network through the guarded proxy alone.
import { spawn, type ChildProcess } from 'node:child_process';
import type { Config } from '../config.ts';
import { MediaError } from '../errors.ts';

export type Input = { type: 'net'; url: string } | { type: 'file'; path: string } | { type: 'pipe'; format?: string };

const FILE_FORMATS = 'mov,matroska,webm,mp3,aac,ogg,flac,wav,w64,aiff';
const NET_FORMATS = `${FILE_FORMATS},hls,mpegts,webvtt`;

export function childEnv(proxy?: string): NodeJS.ProcessEnv {
  // http_proxy covers http and https (CONNECT) in ffmpeg, HLS segments and redirects included
  return { PATH: process.env.PATH, LANG: 'C.UTF-8', AV_LOG_FORCE_NOCOLOR: '1', ...(proxy ? { http_proxy: proxy } : {}) };
}

export function inputArgs(input: Input): string[] {
  switch (input.type) {
    case 'file': return ['-protocol_whitelist', 'file', '-format_whitelist', FILE_FORMATS, '-i', `file:${input.path}`];
    case 'pipe': return ['-protocol_whitelist', 'pipe', '-format_whitelist', `${FILE_FORMATS},mpegts`, ...(input.format ? ['-f', input.format] : []), '-i', 'pipe:0'];
    case 'net': return [
      '-protocol_whitelist', 'http,https,tls,tcp,httpproxy,crypto', '-format_whitelist', NET_FORMATS,
      '-user_agent', 'mumble-media-application-gateway', '-rw_timeout', '15000000', '-i', input.url
    ];
  }
}

export function run(command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; maxOutput?: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0, errors = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new MediaError('unreachable', 'Timed out')); }, options.timeout);
    child.stdout.on('data', (d: Buffer) => { size += d.length; if (size > (options.maxOutput ?? 4e6)) child.kill('SIGKILL'); else out.push(d); });
    child.stderr.on('data', (d: Buffer) => { errors = (errors + d.toString()).slice(-2000); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); if (code === 0) resolve(Buffer.concat(out)); else reject(new MediaError('unsupported', errors.trim() || `exit ${code}`)); });
  });
}

export interface EncodeOptions {
  input: Input;
  seek: number;
  audio: { index: number; port: number; ssrc: number } | null;
  video: { index: number; port: number; ssrc: number } | null;
  proxy?: string;
}

export const AUDIO_PT = 111;
export const VIDEO_PT = 96;
export const KEYFRAME_SECONDS = 2;

export function encodeArgs(config: Pick<Config, 'video' | 'audioKbps'>, o: EncodeOptions): string[] {
  const rtp = (port: number, ssrc: number, pt: number) => ['-f', 'rtp', '-ssrc', String(ssrc), '-payload_type', String(pt), `rtp://127.0.0.1:${port}?rtcpport=${port}&pkt_size=1200`];
  const { kbps, height, fps, codec } = config.video;
  const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'warning', '-max_pixels', '36000000'];
  if (o.seek > 0) args.push('-ss', o.seek.toFixed(3));
  args.push('-re', ...inputArgs(o.input), '-sn', '-dn');
  if (o.audio) args.push(
    '-map', `0:${o.audio.index}`, '-c:a', 'libopus', '-b:a', `${config.audioKbps}k`, '-ac', '2', '-ar', '48000',
    '-application', 'audio', '-frame_duration', '20', '-af', 'aresample=async=1000:first_pts=0',
    ...rtp(o.audio.port, o.audio.ssrc, AUDIO_PT));
  if (o.video) args.push(
    '-map', `0:${o.video.index}`, '-vf', `scale=-2:'min(${height},trunc(ih/2)*2)',format=yuv420p`, '-fpsmax', String(fps),
    '-force_key_frames', `expr:gte(t,n_forced*${KEYFRAME_SECONDS})`, '-g', String(fps * KEYFRAME_SECONDS), '-threads', '4',
    ...(codec === 'vp8'
      ? ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-lag-in-frames', '0', '-auto-alt-ref', '0', '-error-resilient', '1']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-level', '3.1', '-bsf:v', 'dump_extra']),
    // A small buffer keeps key frames from arriving as one large burst
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${Math.round(kbps / 2)}k`,
    ...rtp(o.video.port, o.video.ssrc, VIDEO_PT));
  return args;
}

export function startEncoder(config: Config, o: EncodeOptions): ChildProcess {
  return spawn(config.ffmpeg, encodeArgs(config, o), { env: childEnv(o.proxy), stdio: [o.input.type === 'pipe' ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
}

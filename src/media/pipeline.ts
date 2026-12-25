// One ffmpeg run: decodes a medium in real time, encodes it once, and hands its RTP on.
import dgram from 'node:dgram';
import { randomInt } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import type { Config } from '../config.ts';
import { errorText } from '../errors.ts';
import { logger } from '../log.ts';
import type { Resolved } from '../sources/probe.ts';
import { startEncoder, type Input } from './ffmpeg.ts';
import { rtpInfo, type RtpInfo } from './rtp.ts';

const log = logger('pipeline');
const START_TIMEOUT = 25000;
const STALL_TIMEOUT = 20000;

export type MediaKind = 'audio' | 'video';
export interface RunHandlers {
  packet(kind: MediaKind, data: Buffer, info: RtpInfo): void;
  started(): void;
  /** ok: the medium played to its end */
  ended(ok: boolean, reason: string, code?: string): void;
}
export interface Run { stop(): void }
export interface RunOptions { resolved: Resolved; path?: string; seek: number; video: boolean; audio: boolean }

async function receiver(kind: MediaKind, ssrc: number, on: (kind: MediaKind, data: Buffer, info: RtpInfo) => void): Promise<dgram.Socket> {
  const socket = dgram.createSocket({ type: 'udp4', recvBufferSize: 4 * 1024 * 1024 });
  socket.on('error', e => log.warn(errorText(e)));
  socket.on('message', data => {
    const info = rtpInfo(data);
    if (info && info.ssrc === ssrc) on(kind, data, info);
  });
  await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', resolve); });
  return socket;
}

export function startRun(config: Config, proxy: string, options: RunOptions, on: RunHandlers): Run {
  let child: ChildProcess | null = null;
  let over = false;
  let seen = false;
  let last = Date.now();
  let errors = '';
  const sockets: dgram.Socket[] = [];

  const finish = (ok: boolean, reason: string, silent = false) => {
    if (over) return;
    over = true;
    clearInterval(watchdog);
    child?.kill('SIGKILL');
    for (const s of sockets) s.close();
    if (!silent) on.ended(ok, reason);
  };
  const watchdog = setInterval(() => {
    if (Date.now() - last > (seen ? STALL_TIMEOUT : START_TIMEOUT)) finish(false, 'No data from the source');
  }, 2000);
  const packet = (kind: MediaKind, data: Buffer, info: RtpInfo) => {
    if (over) return;
    last = Date.now();
    if (!seen) { seen = true; on.started(); }
    on.packet(kind, data, info);
  };

  void (async () => {
    const { resolved } = options;
    const input: Input = resolved.input === 'file' ? { type: 'file', path: options.path! } : { type: 'net', url: resolved.url };
    const target = async (kind: MediaKind, index: number | null, wanted: boolean) => {
      if (index == null || !wanted) return null;
      const ssrc = randomInt(1, 0x7fffffff);
      const socket = await receiver(kind, ssrc, packet);
      sockets.push(socket);
      return { index, ssrc, port: (socket.address() as AddressInfo).port };
    };
    const audio = await target('audio', resolved.streams.audio, options.audio);
    const video = await target('video', resolved.streams.video, options.video);
    if (over) { for (const s of sockets) try { s.close(); } catch { /* closed by finish */ } return; }
    if (!audio && !video) return finish(false, 'Nothing in it may be played here');
    child = startEncoder(config, { input, seek: options.seek, audio, video, proxy });
    child.stderr!.on('data', (d: Buffer) => { errors = (errors + d.toString()).slice(-1500); });
    child.on('error', e => finish(false, errorText(e)));
    // The last packets are still in the sockets when the process ends
    child.on('close', code => setTimeout(() => finish(code === 0 && seen, code === 0 ? 'end' : errors.trim() || `ffmpeg ended with ${code}`), 60));
  })().catch(e => finish(false, errorText(e)));

  return { stop: () => finish(false, 'stopped', true) };
}

// Media made with ffmpeg and a web server that serves them like the internet would.
import { execFileSync } from 'node:child_process';
import { createReadStream, mkdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);

export function makeMedia(dir: string): void {
  mkdirSync(path.join(dir, 'hls'), { recursive: true });
  const tone = (hz: number, s: number) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${s}:sample_rate=48000`];
  const picture = (s: number) => ['-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=25:duration=${s}`];
  ff(...picture(40), ...tone(440, 40), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-metadata', 'title=Test film', path.join(dir, 'film.mp4'));
  ff('-i', path.join(dir, 'film.mp4'), '-t', '8', '-c:v', 'libvpx', '-deadline', 'realtime', '-c:a', 'libopus', path.join(dir, 'clip.webm'));
  ff('-f', 'lavfi', '-i', 'color=red:size=200x200', '-frames:v', '1', path.join(dir, 'cover.png'));
  ff(...tone(660, 6), '-i', path.join(dir, 'cover.png'), '-map', '0', '-map', '1', '-c:a', 'libmp3lame', '-c:v', 'copy', '-id3v2_version', '3', '-metadata', 'title=Short song', '-metadata', 'artist=The Testers', '-disposition:v', 'attached_pic', path.join(dir, 'song.mp3'));
  for (const [ext, codec] of [['m4a', 'aac'], ['aac', 'aac'], ['ogg', 'libvorbis'], ['opus', 'libopus'], ['flac', 'flac'], ['wav', 'pcm_s16le']]) ff(...tone(500, 5), '-ac', '2', '-c:a', codec, path.join(dir, `tone.${ext}`));
  ff('-i', path.join(dir, 'film.mp4'), '-t', '20', '-c', 'copy', '-hls_time', '4', '-hls_playlist_type', 'vod', path.join(dir, 'hls', 'index.m3u8'));
  ff(...tone(300, 60), '-c:a', 'libmp3lame', '-b:a', '128k', path.join(dir, 'radio.mp3'));
}

export interface Origin { url: string; icyUrl: string; hits: Map<string, number>; radio: Set<net.Socket>; close(): void }

export async function serve(dir: string): Promise<Origin> {
  const hits = new Map<string, number>();
  const radio = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const name = new URL(req.url!, 'http://x').pathname;
    hits.set(name, (hits.get(name) ?? 0) + 1);
    if (name === '/redirect-inside') { res.writeHead(302, { Location: 'http://localhost:1/secret' }).end(); return; }
    if (name === '/redirect') { res.writeHead(302, { Location: '/song.mp3' }).end(); return; }
    if (name === '/page') { res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>hello</html>'); return; }
    if (name === '/list.m3u') { res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' }).end('#EXTM3U\n#EXTINF:6,First\nsong.mp3\n#EXTINF:5,Second\ntone.wav\n'); return; }
    if (name === '/mixed.m3u') { res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' }).end('#EXTM3U\n#EXTINF:6,A file\nsong.mp3\n#EXTINF:-1,On air\nlive/index.m3u8\n'); return; }
    if (name === '/live/index.m3u8') { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:4,\n../hls/index0.ts\n'); return; }
    if (name === '/station.pls') { res.writeHead(200, { 'Content-Type': 'audio/x-scpls' }).end(`[playlist]\nFile1=${origin.url}/dead\nTitle1=Station\nLength1=-1\nFile2=${origin.icyUrl}/\nTitle2=Station\nLength2=-1\n`); return; }
    if (name === '/evil.m3u8') { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nhttp://localhost:1/inside.ts\n#EXTINF:4,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n'); return; }
    const file = path.join(dir, name);
    let size: number;
    try { size = statSync(file).size; } catch { res.writeHead(404).end(); return; }
    const type = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.mp3') ? 'audio/mpeg' : 'application/octet-stream';
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0, end = range?.[2] ? Number(range[2]) : size - 1;
    res.writeHead(range ? 206 : 200, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
    createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
  // SHOUTcast 1 style: "ICY 200 OK" and titles between the sound
  const sound = readFileSync(path.join(dir, 'radio.mp3'));
  const INTERVAL = 8000;
  const station = net.createServer(socket => {
    radio.add(socket);
    hits.set('radio', (hits.get('radio') ?? 0) + 1);
    let timer: ReturnType<typeof setInterval>;
    socket.on('error', () => {}).on('close', () => { clearInterval(timer); radio.delete(socket); });
    socket.once('data', () => {
      socket.write(`ICY 200 OK\r\nicy-name: Test station\r\nicy-metaint: ${INTERVAL}\r\ncontent-type: audio/mpeg\r\n\r\n`);
      let at = 0, blocks = 0;
      timer = setInterval(() => {
        const title = Buffer.from(`StreamTitle='Artist - Song ${Math.floor(blocks++ / 10)}';`);
        const meta = Buffer.alloc(1 + Math.ceil(title.length / 16) * 16);
        meta[0] = (meta.length - 1) / 16;
        title.copy(meta, 1);
        if (at + INTERVAL > sound.length) at = 0;
        socket.write(Buffer.concat([sound.subarray(at, at + INTERVAL), meta]));
        at += INTERVAL;
      }, 450);
    });
  });
  const listen = (s: net.Server | http.Server) => new Promise<number>(r => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const [a, b] = await Promise.all([listen(server), listen(station)]);
  const origin: Origin = { url: `http://127.0.0.1:${a}`, icyUrl: `http://127.0.0.1:${b}`, hits, radio, close: () => { server.close(); server.closeAllConnections(); station.close(); for (const s of radio) s.destroy(); } };
  return origin;
}

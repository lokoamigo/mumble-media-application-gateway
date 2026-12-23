// A self-signed certificate for one relay link. mumpeer lets exactly the certificate in that the
// pair was made for, so each listener's link gets its own, and it is worthless afterwards.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const head = n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from(head), body]);
};
const seq = (...parts: Uint8Array[]) => der(0x30, ...parts);
const oid = (hex: string) => der(6, Buffer.from(hex, 'hex'));
const time = (ms: number) => der(0x17, Buffer.from(new Date(ms).toISOString().replace(/^..|[-:T]|\.\d+/g, '')));

export interface LinkIdentity { cert: string; key: string; hash: string }

export function linkIdentity(now = Date.now()): LinkIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = seq(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from('mumble-media-application-gateway')))));
  const serial = randomBytes(12);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const body = seq(
    der(0xa0, der(2, Buffer.from([2]))), der(2, serial), algorithm, name,
    seq(time(now - 3600e3), time(now + 7 * 86400e3)), name, publicKey.export({ type: 'spki', format: 'der' })
  );
  const cert = seq(body, algorithm, der(3, Buffer.from([0]), sign('sha256', body, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    hash: createHash('sha1').update(cert).digest('hex')
  };
}

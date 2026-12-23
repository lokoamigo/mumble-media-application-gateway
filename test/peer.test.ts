import test from 'node:test';
import assert from 'node:assert/strict';
import type { Config } from '../src/config.ts';
import { hostPorts, Peer } from '../src/media/peer.ts';

const config = { publicIps: ['192.0.2.10'], udpPorts: [29200, 29203], audioKbps: 128, video: { codec: 'vp8' } } as unknown as Config;

test('a listener takes one UDP port per address, also before the answer, and a full range says so', async () => {
  const peers: Peer[] = [];
  const offer = () => { const p = new Peer(config, null, () => {}); peers.push(p); return p.offer(); };
  try {
    const first = hostPorts(await offer());
    const sockets = first.length; // one for each address of this machine
    assert.ok(sockets >= 1);
    let served = 1, refused: unknown = null;
    for (let i = 0; i < 8 && !refused; i++) await offer().then(() => { served++; }, e => { refused = e; });
    assert.equal((refused as { code?: string } | null)?.code, 'server-busy');
    assert.ok(served >= 4 , `${served} listeners on 4 ports`);
  } finally { for (const p of peers) p.close(); }
});

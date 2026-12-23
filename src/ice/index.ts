// The parts of ZeroC Ice and of Mumble's interface this service uses, typed by hand: the
// generated code and Ice's own typings do not describe the implicit context or Mumble's structs.
import { createRequire } from 'node:module';

export interface IceUser { session: number; userid: number; name: string; channel: number; identity: string; address: Uint8Array }
export interface IceChannel { id: number; name: string; parent: number }
export interface IceGroup { name: string; members: number[] }

export interface ServerPrx {
  getUsers(): Promise<Map<number, IceUser>>;
  getChannels(): Promise<Map<number, IceChannel>>;
  getACL(channel: number): Promise<[unknown[], IceGroup[], boolean]>;
  effectivePermissions(session: number, channel: number): Promise<number>;
  getCertificateList(session: number): Promise<Uint8Array[]>;
  sendMessage(session: number, text: string): Promise<void>;
}
export interface MetaPrx { getServer(id: number): Promise<ServerPrx | null>; getVersion(): Promise<[number, number, number, string]> }
export interface Communicator { stringToProxy(s: string): unknown; getImplicitContext(): { put(k: string, v: string): void }; destroy(): Promise<void> }

const require = createRequire(import.meta.url);
const { Ice } = require('ice');
const { MumbleServer } = require('./MumbleServer.cjs');

export function communicator(secret: string): Communicator {
  const data = new Ice.InitializationData();
  data.properties = Ice.createProperties();
  data.properties.setProperty('Ice.ImplicitContext', 'Shared');
  data.properties.setProperty('Ice.Default.EncodingVersion', '1.0');
  data.properties.setProperty('Ice.MessageSizeMax', '65536');
  data.properties.setProperty('Ice.Warn.Connections', '0');
  const c: Communicator = Ice.initialize(data);
  c.getImplicitContext().put('secret', secret);
  return c;
}

export const metaProxy = (c: Communicator, host: string, port: number): Promise<MetaPrx> =>
  MumbleServer.MetaPrx.checkedCast(c.stringToProxy(`Meta:tcp -h "${host}" -p ${port} -t 5000`));

/** Ice exceptions carry their name in ice_id() and often no message. */
export const iceError = (e: any): string => (typeof e?.ice_id === 'function' ? `${e.ice_id()} ${e.message ?? ''}`.trim() : e?.message ?? String(e));

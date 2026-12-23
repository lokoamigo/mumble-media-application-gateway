#!/usr/bin/env node
import { loadConfig, type Config } from './config.ts';
import { errorText } from './errors.ts';
import { logger } from './log.ts';
import { Mumble } from './mumble.ts';
import { NetGuard } from './net/guard.ts';
import { startProxy } from './net/proxy.ts';
import { RelayApi } from './relay/api.ts';
import { createServer } from './server.ts';
import { Service } from './service.ts';
import { Prober } from './sources/probe.ts';
import { Store } from './store.ts';
import { VERSION } from './protocol.ts';
import { YouTube } from './sources/youtube.ts';

const log = logger('main');

async function main(config: Config): Promise<void> {
  const store = new Store(config.dataDir);
  const guard = new NetGuard(config.allowHosts);
  const proxy = await startProxy(guard);
  const prober = new Prober(config, guard, proxy.url);
  const mumble = new Mumble(config.ice);
  const relay = config.relay ? new RelayApi(config.relay) : null;
  const service = new Service(config, mumble, relay, store, { guard, proxy: proxy.url, prober, youtube: new YouTube(guard, config.youtube.key) });

  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(code || 1), 5000).unref();
    service.shutdown();
    relay?.stop();
    server.close();
    server.closeAllConnections();
    proxy.close();
    await mumble.close();
    store.close();
    process.exit(code);
  };
  mumble.onSnapshot = s => {
    try { service.onSnapshot(s); }
    catch (e) { log.error(errorText(e)); void stop(1); }
  };
  mumble.onDown = () => service.onDown();

  const server = createServer(config, service, store);
  server.on('error', e => { log.error(errorText(e)); void stop(1); });
  server.listen(config.listenPort, config.listenHost, () => {
    log.info(`mumble-media-application-gateway ${VERSION} on ${config.listenHost}:${config.listenPort}, announced as ${config.publicUrl}`);
    void relay?.start();
    mumble.start();
  });
  process.on('SIGTERM', () => void stop(0));
  process.on('SIGINT', () => void stop(0));
}

try { await main(loadConfig()); }
catch (e) { log.error(errorText(e)); process.exit(1); }

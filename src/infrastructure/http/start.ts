import { readFileSync } from 'node:fs';
import type { QuotaStateStore } from '../../application/index.js';
import {
  InMemoryQuotaStateStore,
  RedisQuotaStateStore,
} from '../state/index.js';
import { buildHttpServer } from './server.js';
import { HttpServerConfigSchema } from './security.js';
import type { StateStoreConfig } from './security.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';

function loadConfig() {
  const path = process.env.QPE_CONFIG_FILE;
  if (!path) {
    throw new Error(
      'QPE_CONFIG_FILE is not set. Point it at a JSON file with at least one entry in apiKeys (see README).',
    );
  }
  const config = HttpServerConfigSchema.parse(
    JSON.parse(readFileSync(path, 'utf8')),
  );
  if (config.apiKeys.length === 0) {
    throw new Error(
      `${path} has no apiKeys; refusing to start a server that would reject every request.`,
    );
  }
  return config;
}

function buildStateStore(config: StateStoreConfig | undefined): QuotaStateStore {
  if (config?.driver === 'redis') {
    const url = process.env.REDIS_URL;
    if (!url) {
      throw new Error('stateStore.driver is "redis" but REDIS_URL is not set.');
    }
    return new RedisQuotaStateStore({ url, keyPrefix: config.keyPrefix });
  }
  return new InMemoryQuotaStateStore();
}

const config = loadConfig();
const stateStore = buildStateStore(config.stateStore);
const app = await buildHttpServer({ logger: true, config, stateStore });
app.addHook('onClose', async () => {
  await stateStore.close();
});
if ((config.stateStore?.driver ?? 'memory') === 'memory') {
  app.log.warn(
    'Quota state is in memory: it is lost on restart and not shared between instances. Set stateStore.driver to "redis" to run more than one instance.',
  );
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
await app.listen({ port, host });

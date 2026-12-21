import { readFileSync } from 'node:fs';
import { buildHttpServer } from './server.js';
import { HttpServerConfigSchema } from './security.js';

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

const app = await buildHttpServer({ logger: true, config: loadConfig() });
await app.listen({ port, host });

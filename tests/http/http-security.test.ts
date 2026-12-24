import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildHttpServer } from '../../src/infrastructure/http/server.js';
import {
  DEFAULT_MAX_BATCH_SIZE,
  authenticate,
  hashApiKey,
  resolveHttpServerConfig,
} from '../../src/infrastructure/http/security.js';
import { DEFAULT_POLICY_CONFIG } from '../../src/domain/index.js';

const SERVICE_KEY = 'svc-key-0123456789';
const ACME_KEY = 'acme-key-0123456789';
const ADMIN_KEY = 'admin-key-0123456789';

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

function freeRequest(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'acme',
    route: 'POST /v1/jobs',
    tier: 'FREE',
    ...overrides,
  };
}

/** Simulation endpoints (/batch, /replay-diff) still take caller timestamps. */
function simRequest(overrides: Record<string, unknown> = {}) {
  return freeRequest({ timestamp: '2026-04-01T00:00:00.000Z', ...overrides });
}

describe('HTTP trust boundary', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildHttpServer({
      config: {
        apiKeys: [
          { id: 'gateway', keySha256: hashApiKey(SERVICE_KEY) },
          { id: 'acme-direct', keySha256: hashApiKey(ACME_KEY), tenantId: 'acme' },
          {
            id: 'operator',
            keySha256: hashApiKey(ADMIN_KEY),
            allowPolicyOverrides: true,
          },
        ],
        tenantTiers: { acme: 'FREE', bigco: 'ENTERPRISE' },
        maxBatchSize: 50,
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('authentication', () => {
    it.each(['/v1/quotas/check', '/v1/quotas/batch', '/v1/quotas/replay-diff'])(
      '%s answers 401 without a key',
      async (url) => {
        const res = await app.inject({ method: 'POST', url, payload: {} });
        expect(res.statusCode).toBe(401);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.headers['www-authenticate']).toContain('Bearer');
        expect(res.json().type).toContain('/unauthorized');
      },
    );

    it('answers 401 for an unknown key', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer('not-a-key'),
        payload: { request: freeRequest() },
      });
      expect(res.statusCode).toBe(401);
    });

    it('accepts Authorization: Bearer and X-Api-Key', async () => {
      const viaBearer = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest() },
      });
      expect(viaBearer.statusCode).toBe(200);

      const viaHeader = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: { 'x-api-key': SERVICE_KEY },
        payload: { request: freeRequest() },
      });
      expect(viaHeader.statusCode).toBe(200);
    });

    it('authenticates before validating the body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        payload: { request: { nonsense: true } },
      });
      expect(res.statusCode).toBe(401);
    });

    it('leaves /health, /tiers and /docs open', async () => {
      for (const url of ['/health', '/tiers', '/docs/json']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(200);
      }
    });

    it('fails closed when no keys are configured', async () => {
      const bare = await buildHttpServer();
      const res = await bare.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest() },
      });
      expect(res.statusCode).toBe(401);
      await bare.close();
    });
  });

  describe('server-owned policy', () => {
    it('refuses the review exploit: inline burstCapacity override on a weight-1000 FREE request', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: {
          request: freeRequest({ weight: 1000, override: { burstCapacity: 1e9 } }),
        },
      });
      expect(res.statusCode).toBe(403);
      const body = res.json();
      expect(body.type).toContain('/forbidden');
      expect(body.errors[0].path).toBe('request.override');
    });

    it('denies the same weight-1000 FREE request without the override', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ weight: 1000 }) },
      });
      expect(res.statusCode).toBe(429);
      expect(res.json().allowed).toBe(false);
    });

    it('refuses a client-supplied policy on /check and /batch', async () => {
      const policy = { tiers: { FREE: { burstCapacity: 1e9 } } };
      const check = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest(), policy },
      });
      expect(check.statusCode).toBe(403);
      expect(check.json().errors[0].path).toBe('policy');

      const batch = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(SERVICE_KEY),
        payload: { requests: [simRequest()], policy },
      });
      expect(batch.statusCode).toBe(403);
    });

    it('refuses an inline override anywhere in a batch', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(SERVICE_KEY),
        payload: {
          requests: [simRequest(), simRequest({ override: { limit: 1e6 } })],
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().errors[0].path).toBe('requests.1.override');
    });

    it('replay-diff accepts a candidatePolicy but not a baselinePolicy from a normal key', async () => {
      const requests = [simRequest()];
      const candidateOnly = await app.inject({
        method: 'POST',
        url: '/v1/quotas/replay-diff',
        headers: bearer(SERVICE_KEY),
        payload: { requests, candidatePolicy: { tiers: { FREE: { burstCapacity: 8 } } } },
      });
      expect(candidateOnly.statusCode).toBe(200);

      const withBaseline = await app.inject({
        method: 'POST',
        url: '/v1/quotas/replay-diff',
        headers: bearer(SERVICE_KEY),
        payload: {
          requests,
          baselinePolicy: { tiers: { FREE: { burstCapacity: 1 } } },
          candidatePolicy: { tiers: { FREE: { burstCapacity: 8 } } },
        },
      });
      expect(withBaseline.statusCode).toBe(403);
      expect(withBaseline.json().errors[0].path).toBe('baselinePolicy');
    });

    it('refuses policy patches and inline overrides on /check even from an operator key', async () => {
      const override = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(ADMIN_KEY),
        payload: {
          request: freeRequest({
            tenantId: 'ops-sandbox',
            weight: 1000,
            override: { burstCapacity: 1e9 },
          }),
        },
      });
      expect(override.statusCode).toBe(403);
      expect(override.json().errors[0].path).toBe('request.override');

      const policy = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(ADMIN_KEY),
        payload: {
          request: freeRequest({ tenantId: 'ops-sandbox' }),
          policy: { tiers: { FREE: { burstCapacity: 1e9 } } },
        },
      });
      expect(policy.statusCode).toBe(403);
      expect(policy.json().errors[0].path).toBe('policy');
    });

    it('lets an operator key use policy patches and inline overrides on the simulation endpoints', async () => {
      const batch = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(ADMIN_KEY),
        payload: {
          requests: [
            simRequest({ weight: 1000, override: { burstCapacity: 1e9 } }),
          ],
          policy: { tiers: { FREE: { limit: 20 } } },
        },
      });
      expect(batch.statusCode).toBe(200);
      expect(batch.json().decisions[0].allowed).toBe(true);

      const diff = await app.inject({
        method: 'POST',
        url: '/v1/quotas/replay-diff',
        headers: bearer(ADMIN_KEY),
        payload: {
          requests: [simRequest({ override: { limit: 50 } })],
          baselinePolicy: { tiers: { FREE: { burstCapacity: 1 } } },
          candidatePolicy: { tiers: { FREE: { burstCapacity: 8 } } },
        },
      });
      expect(diff.statusCode).toBe(200);
    });

    it('evaluates against the configured server policy, not the built-in default', async () => {
      const strict = await buildHttpServer({
        config: {
          apiKeys: [{ id: 'k', keySha256: hashApiKey(SERVICE_KEY) }],
          policy: {
            ...DEFAULT_POLICY_CONFIG,
            policyId: 'strict',
            tiers: {
              ...DEFAULT_POLICY_CONFIG.tiers,
              FREE: { ...DEFAULT_POLICY_CONFIG.tiers.FREE, burstCapacity: 1 },
            },
          },
        },
      });
      const first = await strict.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ weight: 2 }) },
      });
      expect(first.statusCode).toBe(429);
      expect(first.headers['ratelimit-limit']).toBe('1');

      const tiers = await strict.inject({ method: 'GET', url: '/tiers' });
      const body = tiers.json();
      expect(body.policyId).toBe('strict');
      expect(body.tiers[0].rule.burstCapacity).toBe(1);
      await strict.close();
    });
  });

  describe('tenant and tier binding', () => {
    it('refuses a tenant-bound key evaluating another tenant', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(ACME_KEY),
        payload: { request: freeRequest({ tenantId: 'someone-else' }) },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().errors[0].path).toBe('request.tenantId');
    });

    it('refuses a tenant-bound key that sneaks another tenant into a batch', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(ACME_KEY),
        payload: {
          requests: [simRequest(), simRequest({ tenantId: 'someone-else' })],
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().errors[0].path).toBe('requests.1.tenantId');
    });

    it('allows a tenant-bound key for its own tenant', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(ACME_KEY),
        payload: { request: freeRequest() },
      });
      expect(res.statusCode).toBe(200);
    });

    it('refuses a FREE tenant claiming the ENTERPRISE tier', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ tier: 'ENTERPRISE' }) },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().errors[0].path).toBe('request.tier');
    });

    it('accepts the assigned tier and leaves unlisted tenants to the caller', async () => {
      const assigned = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ tenantId: 'bigco', tier: 'ENTERPRISE' }) },
      });
      expect(assigned.statusCode).toBe(200);

      const unlisted = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ tenantId: 'newco', tier: 'PRO' }) },
      });
      expect(unlisted.statusCode).toBe(200);
    });

    it('does not treat inherited object keys as tenant assignments', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ tenantId: 'constructor', tier: 'PRO' }) },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('operator-defined tiers', () => {
    const GOLD = {
      algorithm: 'TOKEN_BUCKET' as const,
      limit: 30,
      windowSeconds: 60,
      burstCapacity: 2,
    };
    const goldConfig = {
      apiKeys: [{ id: 'k', keySha256: hashApiKey(SERVICE_KEY) }],
      policy: { policyId: 'prod', version: '1', tiers: { GOLD } },
      tenantTiers: { acme: 'GOLD' },
    };

    it('enforces, pins and lists a tier that exists only in the config', async () => {
      const server = await buildHttpServer({ config: goldConfig });
      const check = (request: Record<string, unknown>) =>
        server.inject({
          method: 'POST',
          url: '/v1/quotas/check',
          headers: bearer(SERVICE_KEY),
          payload: { request: freeRequest(request) },
        });

      const statuses = [];
      for (let i = 0; i < 3; i += 1) {
        statuses.push((await check({ tier: 'GOLD' })).statusCode);
      }
      expect(statuses).toEqual([200, 200, 429]);
      expect((await check({ tier: 'FREE' })).statusCode).toBe(403);

      const dropped = await check({ tenantId: 'newco', tier: 'FREE' });
      expect(dropped.statusCode).toBe(400);
      expect(dropped.json().errors[0]).toMatchObject({ path: 'tier', code: 'UNKNOWN_TIER' });

      const listed = (await server.inject({ method: 'GET', url: '/tiers' })).json();
      expect(listed.tiers.map((t: { tier: string }) => t.tier)).toEqual(['GOLD']);
      await server.close();
    });

    it.each([
      ['a configured policy', goldConfig.policy],
      ['the default policy', undefined],
    ])('refuses to start when tenantTiers names a tier missing from %s', (_l, policy) => {
      expect(() =>
        resolveHttpServerConfig({ ...goldConfig, policy, tenantTiers: { bigco: 'GLOD' } }),
      ).toThrow(/bigco.*GLOD|GLOD.*bigco/s);
    });
  });

  describe('server-owned state', () => {
    it('refuses caller-supplied state on /check, even from an operator key', async () => {
      for (const key of [SERVICE_KEY, ADMIN_KEY]) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/quotas/check',
          headers: bearer(key),
          payload: { request: freeRequest(), state: { partitions: {} } },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().errors[0].path).toBe('state');
      }
    });

    it('refuses a caller timestamp on /check, even from an operator key', async () => {
      for (const key of [SERVICE_KEY, ADMIN_KEY]) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/quotas/check',
          headers: bearer(key),
          payload: { request: simRequest() },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().errors[0].path).toBe('request.timestamp');
      }
    });

    it('lets only operator keys seed a simulation with initialState', async () => {
      const payload = {
        requests: [simRequest()],
        initialState: { partitions: {} },
      };
      const normal = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(SERVICE_KEY),
        payload,
      });
      expect(normal.statusCode).toBe(403);
      expect(normal.json().errors[0].path).toBe('initialState');

      const diff = await app.inject({
        method: 'POST',
        url: '/v1/quotas/replay-diff',
        headers: bearer(SERVICE_KEY),
        payload: { ...payload, candidatePolicy: { tiers: {} } },
      });
      expect(diff.statusCode).toBe(403);

      const operator = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(ADMIN_KEY),
        payload,
      });
      expect(operator.statusCode).toBe(200);
    });

    it('does not echo nextState from /check', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/check',
        headers: bearer(SERVICE_KEY),
        payload: { request: freeRequest({ tenantId: 'echo-check' }) },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty('nextState');
    });
  });

  describe('batch size cap', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => simRequest({ requestId: `r-${i}` }));

    it('accepts a batch at the limit', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(SERVICE_KEY),
        payload: { requests: many(50) },
      });
      expect(res.statusCode).toBe(200);
    });

    it('answers 413 above the limit on /batch and /replay-diff', async () => {
      const batch = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(SERVICE_KEY),
        payload: { requests: many(51) },
      });
      expect(batch.statusCode).toBe(413);
      expect(batch.json().type).toContain('/batch-too-large');

      const diff = await app.inject({
        method: 'POST',
        url: '/v1/quotas/replay-diff',
        headers: bearer(SERVICE_KEY),
        payload: { requests: many(51), candidatePolicy: {} },
      });
      expect(diff.statusCode).toBe(413);
    });

    it('applies to operator keys too', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/quotas/batch',
        headers: bearer(ADMIN_KEY),
        payload: { requests: many(51) },
      });
      expect(res.statusCode).toBe(413);
    });
  });
});

describe('security config', () => {
  it('defaults the state store to memory and accepts redis', () => {
    expect(resolveHttpServerConfig({ apiKeys: [] }).stateStore).toEqual({
      driver: 'memory',
    });
    expect(
      resolveHttpServerConfig({
        apiKeys: [],
        stateStore: { driver: 'redis', keyPrefix: 'qpe:prod:' },
      }).stateStore,
    ).toEqual({ driver: 'redis', keyPrefix: 'qpe:prod:' });
    expect(() =>
      resolveHttpServerConfig({
        apiKeys: [],
        stateStore: { driver: 'dynamo' } as never,
      }),
    ).toThrow();
  });

  it('defaults the batch cap and rejects duplicate keys or plain-text secrets', () => {
    expect(resolveHttpServerConfig({ apiKeys: [] }).maxBatchSize).toBe(
      DEFAULT_MAX_BATCH_SIZE,
    );
    const h = hashApiKey('x');
    expect(() =>
      resolveHttpServerConfig({
        apiKeys: [
          { id: 'a', keySha256: h },
          { id: 'a', keySha256: hashApiKey('y') },
        ],
      }),
    ).toThrow(/duplicate api key id/);
    expect(() =>
      resolveHttpServerConfig({
        apiKeys: [
          { id: 'a', keySha256: h },
          { id: 'b', keySha256: h },
        ],
      }),
    ).toThrow(/duplicate api key hash/);
    expect(() =>
      resolveHttpServerConfig({ apiKeys: [{ id: 'a', keySha256: 'hunter2' }] }),
    ).toThrow(/SHA-256/);
  });

  it('authenticate returns the matching principal and null otherwise', () => {
    const keys = [
      { id: 'a', keySha256: hashApiKey('alpha') },
      { id: 'b', keySha256: hashApiKey('beta'), tenantId: 't' },
    ];
    expect(authenticate('beta', keys)).toEqual({
      keyId: 'b',
      tenantId: 't',
      allowPolicyOverrides: false,
    });
    expect(authenticate('gamma', keys)).toBeNull();
    expect(authenticate(undefined, keys)).toBeNull();
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildHttpServer } from '../../src/infrastructure/http/server.js';
import { hashApiKey } from '../../src/infrastructure/http/security.js';

const AUTH = { authorization: 'Bearer test-key' };

describe('HTTP API (Fastify inject)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildHttpServer({
      config: { apiKeys: [{ id: 'test', keySha256: hashApiKey('test-key') }] },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns ok status and deterministic policyDigest', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('quota-policy-engine');
    expect(body.policyDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('GET /tiers returns FREE, PRO, and ENTERPRISE tier presets', async () => {
    const res = await app.inject({ method: 'GET', url: '/tiers' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tiers).toHaveLength(3);
    expect(body.tiers.map((t: { tier: string }) => t.tier)).toEqual([
      'FREE',
      'PRO',
      'ENTERPRISE',
    ]);
  });

  it('serves OpenAPI spec at /docs/json and Swagger UI at /docs', async () => {
    const specRes = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.info.title).toBe('Quota Policy Engine API');
    expect(spec.paths['/v1/quotas/check']).toBeDefined();
    expect(spec.paths['/v1/quotas/batch']).toBeDefined();
    expect(spec.paths['/v1/quotas/replay-diff']).toBeDefined();

    const uiRes = await app.inject({ method: 'GET', url: '/docs' });
    expect([200, 302]).toContain(uiRes.statusCode);
  });

  it('POST /v1/quotas/check returns 200 then 429 with RateLimit-* and Retry-After headers', async () => {
    const first = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/check',
      payload: {
        request: {
          requestId: 'http-1',
          tenantId: 'tenant-http',
          route: 'POST /v1/items',
          tier: 'FREE',
          timestamp: '2026-04-01T00:00:00.000Z',
          weight: 5,
        },
      },
    });

    expect(first.statusCode).toBe(200);
    expect(first.headers['ratelimit-limit']).toBe('5');
    expect(first.headers['ratelimit-remaining']).toBe('0');
    expect(first.headers['ratelimit-reset']).toBe('30');
    expect(first.headers['retry-after']).toBeUndefined();

    const firstBody = first.json();
    expect(firstBody.allowed).toBe(true);

    // Second request using returned nextState is denied with HTTP 429 + Retry-After
    const second = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/check',
      payload: {
        request: {
          requestId: 'http-2',
          tenantId: 'tenant-http',
          route: 'POST /v1/items',
          tier: 'FREE',
          timestamp: '2026-04-01T00:00:00.000Z',
          weight: 1,
        },
        state: firstBody.nextState,
      },
    });

    expect(second.statusCode).toBe(429);
    expect(second.headers['ratelimit-limit']).toBe('5');
    expect(second.headers['ratelimit-remaining']).toBe('0');
    expect(second.headers['ratelimit-reset']).toBe('30');
    expect(second.headers['retry-after']).toBe('6');

    const secondBody = second.json();
    expect(secondBody.allowed).toBe(false);
    expect(secondBody.retryAfterSeconds).toBe(6);
  });

  it('POST /v1/quotas/batch evaluates a burst sequence and returns summary', async () => {
    const requests = Array.from({ length: 10 }, (_, i) => ({
      requestId: `b-${i + 1}`,
      tenantId: 'tenant-batch',
      route: 'GET /v1/feed',
      tier: 'FREE',
      timestamp: '2026-04-01T00:00:00.000Z',
    }));

    const res = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/batch',
      payload: { requests },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['ratelimit-limit']).toBe('5');
    expect(res.headers['retry-after']).toBe('6');
    const body = res.json();
    expect(body.summary.allowedCount).toBe(5);
    expect(body.summary.deniedCount).toBe(5);
  });

  it('POST /v1/quotas/replay-diff projects 429 deltas between baseline and candidate policies', async () => {
    const requests = Array.from({ length: 10 }, (_, i) => ({
      requestId: `d-${i + 1}`,
      tenantId: 'tenant-diff',
      route: 'POST /v1/run',
      tier: 'FREE',
      timestamp: '2026-04-01T00:00:00.000Z',
    }));

    const res = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/replay-diff',
      payload: {
        requests,
        candidatePolicy: {
          policyId: 'free-burst-8',
          tiers: {
            FREE: { burstCapacity: 8 },
          },
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.baselineSummary.deniedCount).toBe(5);
    expect(body.candidateSummary.deniedCount).toBe(2);
    expect(body.delta.status429Delta).toBe(-3);
    expect(body.changedDecisions).toHaveLength(3);
  });

  it('returns RFC 7807 application/problem+json for offset-less timestamps, invalid weights, and 404 routes', async () => {
    const badTs = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/check',
      payload: {
        request: {
          tenantId: 't-1',
          route: 'GET /v1/x',
          tier: 'FREE',
          timestamp: '2026-04-01T00:00:00',
        },
      },
    });
    expect(badTs.statusCode).toBe(400);
    expect(badTs.headers['content-type']).toContain('application/problem+json');
    const badTsBody = badTs.json();
    expect(badTsBody.status).toBe(400);
    expect(badTsBody.title).toBe('Validation Failed');
    expect(badTsBody.errors[0].path).toBe('request.timestamp');

    const badWeight = await app.inject({
      method: 'POST',
      headers: AUTH,
      url: '/v1/quotas/check',
      payload: {
        request: {
          tenantId: 't-1',
          route: 'GET /v1/x',
          tier: 'FREE',
          timestamp: '2026-04-01T00:00:00Z',
          weight: -2,
        },
      },
    });
    expect(badWeight.statusCode).toBe(400);
    expect(badWeight.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(badWeight.json().errors[0].path).toBe('request.weight');

    const notFound = await app.inject({
      method: 'GET',
      url: '/v1/does-not-exist',
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(notFound.json().status).toBe(404);
  });
});

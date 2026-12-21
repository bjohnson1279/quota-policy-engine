import { setImmediate as yieldTick } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CheckQuotaUseCase,
  QuotaStateConflictError,
} from '../../src/application/index.js';
import type {
  CheckQuotaInput,
  QuotaStateStore,
  StoredPartitionState,
} from '../../src/application/index.js';
import type { PartitionRateLimitState } from '../../src/domain/index.js';
import { buildHttpServer } from '../../src/infrastructure/http/server.js';
import { hashApiKey } from '../../src/infrastructure/http/security.js';
import {
  InMemoryQuotaStateStore,
  RedisQuotaStateStore,
} from '../../src/infrastructure/state/index.js';

const T0 = Date.parse('2026-04-01T00:00:00.000Z');
const FREE_BURST = 5;

function freeCheck(tenantId: string): CheckQuotaInput {
  return { request: { tenantId, route: 'POST /v1/jobs', tier: 'FREE' } };
}

/**
 * Wraps a store so every call yields to the event loop first. Reads and writes
 * from different use cases (standing in for different server processes) then
 * interleave the way they would over a network.
 */
class InterleavingStore implements QuotaStateStore {
  public conflicts = 0;
  constructor(private readonly inner: QuotaStateStore) {}

  async get(key: string): Promise<StoredPartitionState | null> {
    await yieldTick();
    return this.inner.get(key);
  }

  async compareAndSet(
    key: string,
    expected: number | null,
    next: PartitionRateLimitState,
    ttlMs: number,
  ): Promise<number | null> {
    await yieldTick();
    const result = await this.inner.compareAndSet(key, expected, next, ttlMs);
    if (result === null) {
      this.conflicts += 1;
    }
    return result;
  }

  async close(): Promise<void> {}
}

/** A broken store that writes whatever it is given: what a plain get/set would do. */
class BlindWriteStore extends InterleavingStore {
  constructor(private readonly target: QuotaStateStore) {
    super(target);
  }

  override async compareAndSet(
    key: string,
    _expected: number | null,
    next: PartitionRateLimitState,
    ttlMs: number,
  ): Promise<number | null> {
    await yieldTick();
    const current = await this.target.get(key);
    return this.target.compareAndSet(key, current?.version ?? null, next, ttlMs);
  }
}

async function runConcurrently(
  instances: readonly CheckQuotaUseCase[],
  total: number,
  tenantId: string,
): Promise<{ allowed: number; denied: number }> {
  const decisions = await Promise.all(
    Array.from({ length: total }, (_, i) =>
      instances[i % instances.length]!.execute(freeCheck(tenantId)),
    ),
  );
  const allowed = decisions.filter((d) => d.allowed).length;
  return { allowed, denied: total - allowed };
}

describe('CheckQuotaUseCase with server-owned state', () => {
  it('remembers spend between calls without any state from the caller', async () => {
    const useCase = new CheckQuotaUseCase({
      store: new InMemoryQuotaStateStore({ clock: () => T0 }),
      clock: () => T0,
    });
    const remaining: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      remaining.push((await useCase.execute(freeCheck('serial'))).remaining);
    }
    expect(remaining).toEqual([4, 3, 2, 1, 0, 0]);
  });

  it('ignores policy and inline overrides handed to it directly', async () => {
    const useCase = new CheckQuotaUseCase({
      store: new InMemoryQuotaStateStore({ clock: () => T0 }),
      clock: () => T0,
    });
    const decision = await useCase.execute({
      request: {
        tenantId: 'direct',
        route: 'POST /v1/jobs',
        tier: 'FREE',
        weight: 100,
        override: { burstCapacity: 1e9 },
      },
      policy: { tiers: { FREE: { burstCapacity: 1e9 } } },
    } as unknown as CheckQuotaInput);
    expect(decision.allowed).toBe(false);
    expect(decision.limit).toBe(FREE_BURST);
  });

  it('grants exactly the burst to 50 concurrent HTTP checks on one instance', async () => {
    const app = await buildHttpServer({
      config: { apiKeys: [{ id: 'k', keySha256: hashApiKey('k') }] },
      clock: () => T0,
    });
    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        app.inject({
          method: 'POST',
          url: '/v1/quotas/check',
          headers: { authorization: 'Bearer k' },
          payload: freeCheck('http-burst'),
        }),
      ),
    );
    const codes = responses.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(FREE_BURST);
    expect(codes.filter((c) => c === 429)).toHaveLength(50 - FREE_BURST);
    await app.close();
  });

  it('grants exactly the burst across two instances sharing a store, via compare-and-swap', async () => {
    const shared = new InterleavingStore(
      new InMemoryQuotaStateStore({ clock: () => T0 }),
    );
    const instances = [0, 1].map(
      () =>
        new CheckQuotaUseCase({ store: shared, clock: () => T0, maxAttempts: 50 }),
    );
    const { allowed, denied } = await runConcurrently(instances, 40, 'shared');
    expect(allowed).toBe(FREE_BURST);
    expect(denied).toBe(40 - FREE_BURST);
    // The instances really did race: some writes lost and were retried.
    expect(shared.conflicts).toBeGreaterThan(0);
  });

  it('control: the same race overspends when the store does not compare versions', async () => {
    const broken = new BlindWriteStore(
      new InMemoryQuotaStateStore({ clock: () => T0 }),
    );
    const instances = [0, 1].map(
      () => new CheckQuotaUseCase({ store: broken, clock: () => T0 }),
    );
    const { allowed } = await runConcurrently(instances, 40, 'blind');
    expect(allowed).toBeGreaterThan(FREE_BURST);
  });

  it('expires an idle partition once it would have fully refilled', async () => {
    let now = T0;
    const store = new InMemoryQuotaStateStore({ clock: () => now });
    const useCase = new CheckQuotaUseCase({ store, clock: () => now });
    for (let i = 0; i < FREE_BURST; i += 1) {
      await useCase.execute(freeCheck('idle'));
    }
    expect(await store.get('idle::POST /v1/jobs')).not.toBeNull();

    now += 31_000; // FREE refills in 30s; the TTL adds 1s of slack.
    expect(await store.get('idle::POST /v1/jobs')).toBeNull();
    expect((await useCase.execute(freeCheck('idle'))).remaining).toBe(FREE_BURST - 1);
  });

  it('gives up with QuotaStateConflictError when every write loses', async () => {
    const hopeless: QuotaStateStore = {
      get: async () => null,
      compareAndSet: async () => null,
      close: async () => {},
    };
    const useCase = new CheckQuotaUseCase({
      store: hopeless,
      clock: () => T0,
      maxAttempts: 3,
    });
    await expect(useCase.execute(freeCheck('stuck'))).rejects.toBeInstanceOf(
      QuotaStateConflictError,
    );

    const app = await buildHttpServer({
      config: { apiKeys: [{ id: 'k', keySha256: hashApiKey('k') }] },
      stateStore: hopeless,
      clock: () => T0,
      maxCasAttempts: 2,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/quotas/check',
      headers: { authorization: 'Bearer k' },
      payload: freeCheck('stuck'),
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json().type).toContain('state-contention');
    await app.close();
  });
});

const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)('CheckQuotaUseCase on Redis', () => {
  // One client per instance, as separate server processes would have.
  const stores = [0, 1, 2].map(
    () => new RedisQuotaStateStore({ url: redisUrl!, keyPrefix: 'qpe:test:' }),
  );

  afterAll(async () => {
    await Promise.all(stores.map((s) => s.close()));
  });

  it('grants exactly the burst to 60 concurrent checks across three instances', async () => {
    const instances = stores.map(
      (store) => new CheckQuotaUseCase({ store, clock: () => T0, maxAttempts: 50 }),
    );
    const tenant = `redis-race-${process.pid}-${Date.now()}`;
    const { allowed, denied } = await runConcurrently(instances, 60, tenant);
    expect(allowed).toBe(FREE_BURST);
    expect(denied).toBe(60 - FREE_BURST);
  });
});

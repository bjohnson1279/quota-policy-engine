import { describe, expect, it } from 'vitest';
import type { QuotaStateStore } from '../../src/application/index.js';
import type { PartitionRateLimitState } from '../../src/domain/index.js';

const STATE_A: PartitionRateLimitState = {
  algorithm: 'TOKEN_BUCKET',
  tokens: '4',
  lastRefillMs: 1_000,
};
const STATE_B: PartitionRateLimitState = {
  algorithm: 'TOKEN_BUCKET',
  tokens: '3.5',
  lastRefillMs: 2_000,
};

export interface StoreHarness {
  readonly store: QuotaStateStore;
  /** Lets at least `ms` of the store's idle time pass. */
  readonly elapse: (ms: number) => Promise<void>;
}

/** Behaviour every QuotaStateStore adapter must share. */
export function describeStateStoreContract(
  name: string,
  makeHarness: () => Promise<StoreHarness>,
  options: { skip?: boolean } = {},
): void {
  describe.skipIf(options.skip ?? false)(`${name} state store contract`, () => {
    let n = 0;
    const freshKey = () => `contract-${process.pid}-${Date.now()}-${n++}::GET /x`;

    it('returns null for a key it has never seen', async () => {
      const { store } = await makeHarness();
      expect(await store.get(freshKey())).toBeNull();
      await store.close();
    });

    it('creates with expectedVersion null and round-trips the state', async () => {
      const { store } = await makeHarness();
      const key = freshKey();
      const version = await store.compareAndSet(key, null, STATE_A, 60_000);
      expect(version).not.toBeNull();
      expect(await store.get(key)).toEqual({ state: STATE_A, version });
      await store.close();
    });

    it('refuses a write against a stale or wrong version', async () => {
      const { store } = await makeHarness();
      const key = freshKey();
      const v1 = (await store.compareAndSet(key, null, STATE_A, 60_000))!;
      expect(await store.compareAndSet(key, null, STATE_B, 60_000)).toBeNull();
      const v2 = await store.compareAndSet(key, v1, STATE_B, 60_000);
      expect(v2).not.toBeNull();
      expect(v2).not.toBe(v1);
      expect(await store.compareAndSet(key, v1, STATE_A, 60_000)).toBeNull();
      expect((await store.get(key))?.state).toEqual(STATE_B);
      await store.close();
    });

    it('lets exactly one of many concurrent writers on the same version win', async () => {
      const { store } = await makeHarness();
      const key = freshKey();
      const v1 = (await store.compareAndSet(key, null, STATE_A, 60_000))!;
      const results = await Promise.all(
        Array.from({ length: 25 }, () =>
          store.compareAndSet(key, v1, STATE_B, 60_000),
        ),
      );
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      await store.close();
    });

    it('expires a key after ttlMs of idleness and allows re-creating it', async () => {
      const { store, elapse } = await makeHarness();
      const key = freshKey();
      await store.compareAndSet(key, null, STATE_A, 50);
      await elapse(120);
      expect(await store.get(key)).toBeNull();
      expect(await store.compareAndSet(key, null, STATE_B, 60_000)).not.toBeNull();
      await store.close();
    });

    it('refreshes the TTL on every successful write', async () => {
      const { store, elapse } = await makeHarness();
      const key = freshKey();
      const v1 = (await store.compareAndSet(key, null, STATE_A, 200))!;
      await elapse(120);
      await store.compareAndSet(key, v1, STATE_B, 200);
      await elapse(120);
      expect((await store.get(key))?.state).toEqual(STATE_B);
      await store.close();
    });
  });
}

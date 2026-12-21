import { describe, expect, it } from 'vitest';
import { InMemoryQuotaStateStore } from '../../src/infrastructure/state/index.js';
import { describeStateStoreContract } from './state-store-contract.js';

describeStateStoreContract('in-memory', async () => {
  let now = 0;
  return {
    store: new InMemoryQuotaStateStore({ clock: () => now }),
    elapse: async (ms) => {
      now += ms;
    },
  };
});

describe('InMemoryQuotaStateStore sweeping', () => {
  it('drops idle partitions during later writes, so memory does not grow without bound', async () => {
    let now = 0;
    const store = new InMemoryQuotaStateStore({
      clock: () => now,
      sweepIntervalMs: 1_000,
    });
    const state = { algorithm: 'FIXED_WINDOW', windowStartMs: 0, count: '1' } as const;
    for (let i = 0; i < 100; i += 1) {
      await store.compareAndSet(`idle-${i}::GET /x`, null, state, 500);
    }
    expect(store.size).toBe(100);
    now = 2_000;
    await store.compareAndSet('active::GET /x', null, state, 500);
    expect(store.size).toBe(1);
  });
});

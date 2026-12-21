import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY_CONFIG,
  QuotaEvaluator,
  idleStateTtlMs,
} from '../../src/domain/index.js';
import type { QuotaRule } from '../../src/domain/index.js';

const T0 = Date.parse('2026-04-01T00:00:00.000Z');

describe('idleStateTtlMs', () => {
  it('is the full-refill time for a token bucket, plus slack', () => {
    // FREE: burst 5 at 10/60 tokens per second refills in 30s.
    expect(idleStateTtlMs(DEFAULT_POLICY_CONFIG.tiers.FREE)).toBe(31_000);
    expect(
      idleStateTtlMs({
        algorithm: 'TOKEN_BUCKET',
        limit: 1,
        windowSeconds: 1,
        burstCapacity: 10,
        refillRatePerSecond: '0.5',
      }),
    ).toBe(21_000);
  });

  it('is one window for FIXED_WINDOW and two for SLIDING_WINDOW_COUNTER', () => {
    const base = { limit: 10, windowSeconds: 60, burstCapacity: 10 };
    expect(idleStateTtlMs({ ...base, algorithm: 'FIXED_WINDOW' })).toBe(61_000);
    expect(idleStateTtlMs({ ...base, algorithm: 'SLIDING_WINDOW_COUNTER' })).toBe(
      121_000,
    );
  });

  it.each<QuotaRule>([
    { algorithm: 'TOKEN_BUCKET', limit: 10, windowSeconds: 60, burstCapacity: 5 },
    { algorithm: 'FIXED_WINDOW', limit: 5, windowSeconds: 60, burstCapacity: 5 },
    { algorithm: 'SLIDING_WINDOW_COUNTER', limit: 5, windowSeconds: 60, burstCapacity: 5 },
  ])('dropping $algorithm state after the TTL changes no decision', (rule) => {
    const evaluator = new QuotaEvaluator();
    // Spend the partition dry, then come back once the TTL has passed.
    let state = undefined;
    for (let i = 0; i < 5; i += 1) {
      state = evaluator.evaluate(rule, state, T0 + i, 1).nextPartitionState;
    }
    const later = T0 + 4 + idleStateTtlMs(rule);
    const withState = evaluator.evaluate(rule, state, later, 5);
    const withoutState = evaluator.evaluate(rule, undefined, later, 5);
    expect(withState.allowed).toBe(true);
    expect(withState.allowed).toBe(withoutState.allowed);
    expect(withState.remaining).toBe(withoutState.remaining);
  });
});

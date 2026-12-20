import { describe, expect, it } from 'vitest';
import { QuotaEvaluator } from '../../src/domain/quota-evaluator.js';
import type { QuotaRule, PartitionRateLimitState } from '../../src/domain/types.js';

describe('QuotaEvaluator', () => {
  const evaluator = new QuotaEvaluator();

  describe('TOKEN_BUCKET', () => {
    const rule: QuotaRule = {
      algorithm: 'TOKEN_BUCKET',
      limit: 10,
      windowSeconds: 60,
      burstCapacity: 5,
      // Fractional refill rate: 10 / 60 = 0.166666... tokens per second (1 token every 6 seconds)
    };

    it('consumes burst tokens and denies when depleted with exact Retry-After', () => {
      const t0 = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
      let state: PartitionRateLimitState | undefined;

      for (let i = 0; i < 5; i++) {
        const res = evaluator.evaluate(rule, state, t0, 1);
        expect(res.allowed).toBe(true);
        expect(res.remaining).toBe(4 - i);
        expect(res.retryAfterSeconds).toBeNull();
        state = res.nextPartitionState;
      }

      // 6th request at t0 should be denied; needs 1 token at 10/60 tokens/sec => exactly 6 seconds
      const denied = evaluator.evaluate(rule, state, t0, 1);
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);
      expect(denied.retryAfterSeconds).toBe(6);
    });

    it('refills fractional tokens accurately using decimal arithmetic across exact boundaries', () => {
      const t0 = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
      // Consume all 5 burst tokens
      const first = evaluator.evaluate(rule, undefined, t0, 5);
      expect(first.allowed).toBe(true);
      expect(first.remaining).toBe(0);

      // At t0 + 5999ms: 5.999 * (10/60) < 1 token => still denied, Retry-After = 1s (ceiling of 0.001s)
      const justBefore = evaluator.evaluate(
        rule,
        first.nextPartitionState,
        t0 + 5999,
        1,
      );
      expect(justBefore.allowed).toBe(false);
      expect(justBefore.retryAfterSeconds).toBe(1);

      // At t0 + 6000ms: 6 * (10/60) === 1.000000 token exactly => allowed!
      const exactBoundary = evaluator.evaluate(
        rule,
        first.nextPartitionState,
        t0 + 6000,
        1,
      );
      expect(exactBoundary.allowed).toBe(true);
      expect(exactBoundary.remaining).toBe(0);
      expect(exactBoundary.retryAfterSeconds).toBeNull();
    });

    it('caps refilled tokens at burstCapacity and supports weighted requests', () => {
      const t0 = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
      const first = evaluator.evaluate(rule, undefined, t0, 3);
      expect(first.allowed).toBe(true);
      expect(first.remaining).toBe(2);

      // 10 minutes later, bucket should be capped at burstCapacity (5), not exceed it
      const later = evaluator.evaluate(
        rule,
        first.nextPartitionState,
        t0 + 600_000,
        2,
      );
      expect(later.allowed).toBe(true);
      expect(later.remaining).toBe(3);

      // Requesting weight 4 when 3 remain => deficit 1 => Retry-After 6s
      const heavy = evaluator.evaluate(
        rule,
        later.nextPartitionState,
        t0 + 600_000,
        4,
      );
      expect(heavy.allowed).toBe(false);
      expect(heavy.retryAfterSeconds).toBe(6);
    });
  });

  describe('FIXED_WINDOW', () => {
    const rule: QuotaRule = {
      algorithm: 'FIXED_WINDOW',
      limit: 5,
      windowSeconds: 60,
      burstCapacity: 5,
    };

    it('enforces exact window boundaries and resets at window boundary', () => {
      const t0 = Date.UTC(2026, 0, 1, 0, 0, 10, 0); // 10s into minute 0
      const r1 = evaluator.evaluate(rule, undefined, t0, 3);
      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(2);

      const r2 = evaluator.evaluate(rule, r1.nextPartitionState, t0 + 15_000, 2);
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(0);

      // At t = 25s into minute 0, 35s left until reset at 00:01:00Z
      const denied = evaluator.evaluate(
        rule,
        r2.nextPartitionState,
        t0 + 15_000,
        1,
      );
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);
      expect(denied.retryAfterSeconds).toBe(35);
      expect(denied.resetAtMs).toBe(Date.UTC(2026, 0, 1, 0, 1, 0, 0));

      // Exactly at 00:01:00.000Z => new window, allowed!
      const nextWindow = evaluator.evaluate(
        rule,
        denied.nextPartitionState,
        Date.UTC(2026, 0, 1, 0, 1, 0, 0),
        1,
      );
      expect(nextWindow.allowed).toBe(true);
      expect(nextWindow.remaining).toBe(4);
    });
  });

  describe('SLIDING_WINDOW_COUNTER', () => {
    const rule: QuotaRule = {
      algorithm: 'SLIDING_WINDOW_COUNTER',
      limit: 10,
      windowSeconds: 60,
      burstCapacity: 10,
    };

    it('weights previous window count linearly and calculates Retry-After accurately', () => {
      // Fill 8 units in window 0 (00:00:00Z - 00:01:00Z)
      const w0 = Date.UTC(2026, 0, 1, 0, 0, 30, 0);
      const r1 = evaluator.evaluate(rule, undefined, w0, 8);
      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(2);

      // At 00:01:30Z (50% through window 1): previous window weight = 0.5 => 8 * 0.5 = 4 effective count
      // Remaining capacity = 10 - 4 = 6
      const w1Mid = Date.UTC(2026, 0, 1, 0, 1, 30, 0);
      const r2 = evaluator.evaluate(rule, r1.nextPartitionState, w1Mid, 6);
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(0);

      // Next request of weight 1 at 00:01:30Z: effective count = 4 + 6 = 10; needs 1 unit from previous window decay.
      // Previous count is 8 over 60s => decays 1 unit every 60 / 8 = 7.5s => ceil(7.5) = 8s.
      const denied = evaluator.evaluate(rule, r2.nextPartitionState, w1Mid, 1);
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterSeconds).toBe(8);

      // At 00:01:37.500Z (elapsed 37.5s, overlap = 22.5/60 = 0.375):
      // previous weighted = 8 * 0.375 = 3; current = 6; effective = 9; +1 = 10 <= 10 => allowed!
      const w1Later = Date.UTC(2026, 0, 1, 0, 1, 37, 500);
      const allowed = evaluator.evaluate(
        rule,
        denied.nextPartitionState,
        w1Later,
        1,
      );
      expect(allowed.allowed).toBe(true);
      expect(allowed.remaining).toBe(0);
    });
  });
});

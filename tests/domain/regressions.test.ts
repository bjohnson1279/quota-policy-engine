import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY_CONFIG, QuotaPolicyEngine } from '../../src/domain/index.js';
import { QuotaEvaluator } from '../../src/domain/quota-evaluator.js';
import type {
  PartitionRateLimitState,
  QuotaPolicyConfig,
  QuotaRequest,
  QuotaRule,
} from '../../src/domain/types.js';
import { evaluateQuota } from '../../src/index.js';

const engine = new QuotaPolicyEngine();
const evaluator = new QuotaEvaluator();
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

function req(timestamp: string, extra: Partial<QuotaRequest> = {}): QuotaRequest {
  return { tenantId: 'acme', route: 'GET /r', tier: 'FREE', timestamp, ...extra };
}

describe('regression: out-of-order timestamps in FIXED_WINDOW', () => {
  const policy: QuotaPolicyConfig = {
    ...DEFAULT_POLICY_CONFIG,
    tiers: {
      ...DEFAULT_POLICY_CONFIG.tiers,
      FREE: { algorithm: 'FIXED_WINDOW', limit: 3, windowSeconds: 60, burstCapacity: 3 },
    },
  };

  it('does not reset the current window when an older request arrives late', () => {
    const result = engine.evaluateSequence(
      [
        req('2026-01-01T00:01:00Z'),
        req('2026-01-01T00:01:01Z'),
        req('2026-01-01T00:01:02Z'),
        req('2026-01-01T00:00:59Z'), // late arrival from the previous window
        req('2026-01-01T00:01:03Z'),
        req('2026-01-01T00:01:04Z'),
      ],
      policy,
    );

    expect(result.decisions.map((d) => d.allowed)).toEqual([
      true, true, true, false, false, false,
    ]);
    const late = result.decisions[3]!;
    expect(late.auditTrace.map((a) => a.code)).toContain('WINDOW_OUT_OF_ORDER');
    expect(result.finalState.partitions['acme::GET /r']).toEqual({
      algorithm: 'FIXED_WINDOW',
      windowStartMs: Date.UTC(2026, 0, 1, 0, 1, 0, 0),
      count: '3',
    });
  });
});

describe('regression: state strings never use exponent notation', () => {
  it('emits plain decimal token strings that the state schema accepts on the next call', () => {
    const state = {
      partitions: {
        'acme::GET /r': {
          algorithm: 'TOKEN_BUCKET' as const,
          tokens: '1.0000001',
          lastRefillMs: T0,
        },
      },
    };
    const first = engine.evaluate(req('2026-01-01T00:00:00Z'), DEFAULT_POLICY_CONFIG, state);
    const tokens = (first.nextState.partitions['acme::GET /r'] as { tokens: string }).tokens;
    expect(tokens).toBe('0.0000001');

    // Round-trip through the validated public API must not throw.
    expect(() =>
      evaluateQuota({ request: req('2026-01-01T00:00:00Z'), state: first.nextState }),
    ).not.toThrow();
  });

  it('still accepts previously persisted exponent-notation strings', () => {
    const decision = evaluateQuota({
      request: req('2026-01-01T00:00:00Z'),
      state: {
        partitions: {
          'acme::GET /r': { algorithm: 'TOKEN_BUCKET', tokens: '1e-7', lastRefillMs: T0 },
        },
      },
    });
    expect(decision.allowed).toBe(false);
  });
});

describe('regression: partition key collisions', () => {
  it('rejects tenantIds that would make `${tenantId}::${route}` ambiguous', () => {
    expect(() =>
      engine.evaluate(req('2026-01-01T00:00:00Z', { tenantId: 'a::b', route: 'c' }), DEFAULT_POLICY_CONFIG),
    ).toThrow(/tenantId/);
    expect(() =>
      engine.evaluate(req('2026-01-01T00:00:00Z', { tenantId: 'a:', route: ':b' }), DEFAULT_POLICY_CONFIG),
    ).toThrow(/tenantId/);
  });

  it('rejects ambiguous tenantIds at the application boundary', () => {
    expect(() =>
      evaluateQuota({ request: req('2026-01-01T00:00:00Z', { tenantId: 'a::b' }) }),
    ).toThrow();
  });

  it('still allows routes that contain "::" and single colons in tenantIds', () => {
    const decision = engine.evaluate(
      req('2026-01-01T00:00:00Z', { tenantId: 'org:acme', route: 'ns::GET /r' }),
      DEFAULT_POLICY_CONFIG,
    );
    expect(decision.partitionKey).toBe('org:acme::ns::GET /r');
  });
});

describe('regression: requests heavier than capacity', () => {
  const cases: Array<[string, QuotaRule]> = [
    ['TOKEN_BUCKET', { algorithm: 'TOKEN_BUCKET', limit: 10, windowSeconds: 60, burstCapacity: 5 }],
    ['FIXED_WINDOW', { algorithm: 'FIXED_WINDOW', limit: 5, windowSeconds: 60, burstCapacity: 5 }],
    ['SLIDING_WINDOW_COUNTER', { algorithm: 'SLIDING_WINDOW_COUNTER', limit: 5, windowSeconds: 60, burstCapacity: 5 }],
  ];

  for (const [name, rule] of cases) {
    it(`${name}: denies with no Retry-After and a distinct code`, () => {
      const res = evaluator.evaluate(rule, undefined, T0, 50);
      expect(res.allowed).toBe(false);
      expect(res.retryAfterSeconds).toBeNull();
      expect(res.auditEntries.map((a) => a.code)).toContain('DENIED_COST_EXCEEDS_CAPACITY');
    });
  }

  it('leaves the state unchanged so an oversize request costs nothing', () => {
    const rule = cases[0]![1];
    const res = evaluator.evaluate(rule, undefined, T0, 50);
    expect(res.nextPartitionState).toEqual({ algorithm: 'TOKEN_BUCKET', tokens: '5', lastRefillMs: T0 });
  });
});

describe('regression: algorithm changes carry usage over', () => {
  const tokenBucket: QuotaRule = { algorithm: 'TOKEN_BUCKET', limit: 10, windowSeconds: 60, burstCapacity: 5 };
  const fixedWindow: QuotaRule = { algorithm: 'FIXED_WINDOW', limit: 5, windowSeconds: 60, burstCapacity: 5 };
  const slidingWindow: QuotaRule = { algorithm: 'SLIDING_WINDOW_COUNTER', limit: 5, windowSeconds: 60, burstCapacity: 5 };

  function exhaust(rule: QuotaRule): PartitionRateLimitState {
    let state: PartitionRateLimitState | undefined;
    for (let i = 0; i < 5; i++) {
      state = evaluator.evaluate(rule, state, T0, 1).nextPartitionState;
    }
    return state!;
  }

  const transitions: Array<[QuotaRule, QuotaRule]> = [
    [tokenBucket, fixedWindow],
    [tokenBucket, slidingWindow],
    [fixedWindow, tokenBucket],
    [fixedWindow, slidingWindow],
    [slidingWindow, tokenBucket],
    [slidingWindow, fixedWindow],
  ];

  for (const [from, to] of transitions) {
    it(`${from.algorithm} -> ${to.algorithm}: an exhausted caller stays exhausted`, () => {
      const res = evaluator.evaluate(to, exhaust(from), T0, 1);
      expect(res.allowed).toBe(false);
      expect(res.remaining).toBe(0);
      expect(res.nextPartitionState.algorithm).toBe(to.algorithm);
      expect(res.auditEntries[0]!.code).toBe('STATE_MIGRATED');
    });
  }

  it('expires window usage that is older than the new window when moving to a token bucket', () => {
    const res = evaluator.evaluate(tokenBucket, exhaust(fixedWindow), T0 + 5 * 60_000, 1);
    expect(res.allowed).toBe(true);
    expect(res.remaining).toBe(4);
  });

  it('records the migration in the engine audit trace', () => {
    const policy: QuotaPolicyConfig = {
      ...DEFAULT_POLICY_CONFIG,
      routeOverrides: { 'GET /r': { algorithm: 'FIXED_WINDOW', limit: 5, windowSeconds: 60 } },
    };
    const exhausted = engine.evaluateSequence(
      Array.from({ length: 5 }, () => req('2026-01-01T00:00:00Z')),
      DEFAULT_POLICY_CONFIG,
    ).finalState;
    const decision = engine.evaluate(req('2026-01-01T00:00:00Z'), policy, exhausted);
    expect(decision.allowed).toBe(false);
    expect(decision.auditTrace.map((a) => a.code)).toContain('STATE_MIGRATED');
  });
});

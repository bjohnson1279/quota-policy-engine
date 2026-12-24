import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_POLICY_CONFIG } from '../../src/domain/presets.js';
import { QuotaPolicyEngine } from '../../src/domain/quota-policy-engine.js';
import type {
  PartitionRateLimitState,
  QuotaRequest,
  RateLimitStateSnapshot,
} from '../../src/domain/types.js';

const TIERS = ['FREE', 'PRO', 'ENTERPRISE'] as const;

function buildRequests(count: number, tenants: number): QuotaRequest[] {
  return Array.from({ length: count }, (_, i) => ({
    tenantId: `tenant-${i % tenants}`,
    route: 'POST /v1/jobs',
    tier: TIERS[(i % tenants) % TIERS.length]!,
    timestamp: new Date(Date.UTC(2026, 0, 1) + i * 250).toISOString(),
    weight: (i % 3) + 1,
  }));
}

describe('batch scaling', () => {
  it('gives the same decisions and final state as chaining single evaluations', () => {
    const engine = new QuotaPolicyEngine();
    const requests = buildRequests(300, 7);
    const initialState: RateLimitStateSnapshot = {
      partitions: {
        'untouched::GET /r': {
          algorithm: 'TOKEN_BUCKET',
          tokens: '1',
          lastRefillMs: 0,
        },
        'tenant-0::POST /v1/jobs': {
          algorithm: 'FIXED_WINDOW',
          windowStartMs: Date.UTC(2026, 0, 1),
          count: '2',
        },
      },
    };
    const before = structuredClone(initialState);

    const batch = engine.evaluateSequence(
      requests,
      DEFAULT_POLICY_CONFIG,
      initialState,
    );

    let state = initialState;
    requests.forEach((request, index) => {
      const { nextState, ...single } = engine.evaluate(
        request,
        DEFAULT_POLICY_CONFIG,
        state,
        index,
      );
      expect(batch.decisions[index]).toEqual({
        ...single,
        nextPartitionState: nextState.partitions[single.partitionKey],
      });
      state = nextState;
    });
    expect(batch.finalState).toEqual(state);
    expect(initialState).toEqual(before);
  });

  it('lets callers rebuild the state after any step from nextPartitionState', () => {
    const engine = new QuotaPolicyEngine();
    const { decisions, finalState } = engine.evaluateSequence(
      buildRequests(50, 5),
      DEFAULT_POLICY_CONFIG,
    );
    const partitions: Record<string, PartitionRateLimitState> = {};
    for (const decision of decisions) {
      partitions[decision.partitionKey] = decision.nextPartitionState;
    }
    expect({ partitions }).toEqual(finalState);
  });

  it('hashes the policy once per sequence', () => {
    const engine = new QuotaPolicyEngine();
    const digest = vi.spyOn(engine, 'computePolicyDigest');
    engine.evaluateSequence(buildRequests(20, 4), DEFAULT_POLICY_CONFIG);
    expect(digest).toHaveBeenCalledTimes(1);
  });

  it('grows output linearly when every request has its own partition', () => {
    const engine = new QuotaPolicyEngine();
    const size = (n: number) =>
      JSON.stringify(
        engine.evaluateSequence(buildRequests(n, n), DEFAULT_POLICY_CONFIG),
      ).length;
    // Quadratic growth would be close to 4x.
    expect(size(400) / size(200)).toBeLessThan(2.2);
  });

  it('handles 20,000 distinct partitions', () => {
    const engine = new QuotaPolicyEngine();
    const result = engine.evaluateSequence(
      buildRequests(20_000, 20_000),
      DEFAULT_POLICY_CONFIG,
    );
    expect(Object.keys(result.finalState.partitions)).toHaveLength(20_000);
  });
});

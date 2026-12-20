import { describe, expect, it } from 'vitest';
import { QuotaPolicyEngine } from '../../src/domain/quota-policy-engine.js';
import { DEFAULT_POLICY_CONFIG } from '../../src/domain/presets.js';
import type { QuotaPolicyConfig, QuotaRequest } from '../../src/domain/types.js';

describe('QuotaPolicyEngine', () => {
  const engine = new QuotaPolicyEngine();

  it('produces identical SHA-256 policyDigest regardless of key insertion order', () => {
    const policyA: QuotaPolicyConfig = {
      policyId: 'default',
      version: '1.0.0',
      tiers: DEFAULT_POLICY_CONFIG.tiers,
      routeOverrides: {
        '/v1/a': { limit: 10, burstCapacity: 5 },
        '/v1/b': { limit: 20, burstCapacity: 10 },
      },
    };
    const policyB: QuotaPolicyConfig = {
      version: '1.0.0',
      routeOverrides: {
        '/v1/b': { burstCapacity: 10, limit: 20 },
        '/v1/a': { burstCapacity: 5, limit: 10 },
      },
      policyId: 'default',
      tiers: {
        ENTERPRISE: DEFAULT_POLICY_CONFIG.tiers.ENTERPRISE,
        FREE: DEFAULT_POLICY_CONFIG.tiers.FREE,
        PRO: DEFAULT_POLICY_CONFIG.tiers.PRO,
      },
    };

    const digestA = engine.computePolicyDigest(policyA);
    const digestB = engine.computePolicyDigest(policyB);
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
    expect(digestA).toBe(digestB);
  });

  it('diverges acceptance rates across FREE, PRO, and ENTERPRISE on identical traffic bursts', () => {
    const buildBurst = (tier: 'FREE' | 'PRO' | 'ENTERPRISE'): QuotaRequest[] =>
      Array.from({ length: 25 }, (_, i) => ({
        requestId: `req-${i + 1}`,
        tenantId: 'tenant-acme',
        route: 'POST /v1/jobs',
        tier,
        timestamp: '2026-01-01T00:00:00.000Z',
        weight: 1,
      }));

    const freeResult = engine.evaluateSequence(
      buildBurst('FREE'),
      DEFAULT_POLICY_CONFIG,
    );
    const proResult = engine.evaluateSequence(
      buildBurst('PRO'),
      DEFAULT_POLICY_CONFIG,
    );
    const entResult = engine.evaluateSequence(
      buildBurst('ENTERPRISE'),
      DEFAULT_POLICY_CONFIG,
    );

    expect(freeResult.summary.allowedCount).toBe(5);
    expect(freeResult.summary.deniedCount).toBe(20);
    expect(freeResult.summary.acceptanceRate).toBeCloseTo(0.2, 6);

    expect(proResult.summary.allowedCount).toBe(20);
    expect(proResult.summary.deniedCount).toBe(5);
    expect(proResult.summary.acceptanceRate).toBeCloseTo(0.8, 6);

    expect(entResult.summary.allowedCount).toBe(25);
    expect(entResult.summary.deniedCount).toBe(0);
    expect(entResult.summary.acceptanceRate).toBe(1);

    expect(freeResult.summary.acceptanceRate).toBeLessThan(
      proResult.summary.acceptanceRate,
    );
    expect(proResult.summary.acceptanceRate).toBeLessThan(
      entResult.summary.acceptanceRate,
    );
  });

  it('applies route, tenant, tenant+route, and inline request overrides in precedence order', () => {
    const policy: QuotaPolicyConfig = {
      ...DEFAULT_POLICY_CONFIG,
      routeOverrides: {
        'POST /v1/export': { burstCapacity: 2, limit: 2, windowSeconds: 60 },
      },
      tenantOverrides: {
        'tenant-vip': { burstCapacity: 4 },
      },
      tenantRouteOverrides: {
        'tenant-vip::POST /v1/export': { burstCapacity: 3 },
      },
    };

    const requests: QuotaRequest[] = Array.from({ length: 4 }, (_, i) => ({
      requestId: `r-${i}`,
      tenantId: 'tenant-vip',
      route: 'POST /v1/export',
      tier: 'FREE',
      timestamp: '2026-01-01T00:00:00.000Z',
    }));

    const res = engine.evaluateSequence(requests, policy);
    // tenantRouteOverride burstCapacity=3 wins over tenantOverride=4 and routeOverride=2
    expect(res.summary.allowedCount).toBe(3);
    expect(res.summary.deniedCount).toBe(1);
    expect(res.decisions[0]?.auditTrace.length).toBeGreaterThanOrEqual(3);
  });

  it('computes replayDiff showing projected 429 deltas when raising or lowering burst capacity', () => {
    const requests: QuotaRequest[] = Array.from({ length: 15 }, (_, i) => ({
      requestId: `burst-${i + 1}`,
      tenantId: 'tenant-1',
      route: 'GET /v1/items',
      tier: 'FREE',
      timestamp: '2026-01-01T00:00:00.000Z',
    }));

    const raisedBurstPolicy: QuotaPolicyConfig = {
      ...DEFAULT_POLICY_CONFIG,
      policyId: 'candidate-raised-burst',
      tiers: {
        ...DEFAULT_POLICY_CONFIG.tiers,
        FREE: {
          ...DEFAULT_POLICY_CONFIG.tiers.FREE,
          burstCapacity: 12,
        },
      },
    };

    const diff = engine.replayDiff(
      requests,
      DEFAULT_POLICY_CONFIG,
      raisedBurstPolicy,
    );

    expect(diff.baselineSummary.deniedCount).toBe(10); // 15 - 5
    expect(diff.candidateSummary.deniedCount).toBe(3); // 15 - 12
    expect(diff.delta.status429Delta).toBe(-7); // 7 fewer 429s
    expect(diff.delta.allowedDelta).toBe(7);
    expect(diff.changedDecisions).toHaveLength(7);
    expect(diff.baselinePolicyDigest).not.toBe(diff.candidatePolicyDigest);
  });
});

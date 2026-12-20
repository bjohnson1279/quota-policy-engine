import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  DEFAULT_POLICY_CONFIG,
  evaluateQuota,
  evaluateQuotaSequence,
  listQuotaTiers,
  replayQuotaDiff,
} from '../../src/index.js';
import type { QuotaRequest } from '../../src/index.js';

describe('Golden-trace deterministic simulations', () => {
  it('matches exact golden trace for FREE tier fractional token refill and Retry-After', () => {
    const requests: QuotaRequest[] = [
      {
        requestId: 'g-1',
        tenantId: 'tenant-gold',
        route: 'POST /v1/compile',
        tier: 'FREE',
        timestamp: '2026-03-01T10:00:00.000Z',
        weight: 5,
      },
      {
        requestId: 'g-2',
        tenantId: 'tenant-gold',
        route: 'POST /v1/compile',
        tier: 'FREE',
        timestamp: '2026-03-01T10:00:03.000Z', // +3s => 0.5 tokens refilled, need 1 => deficit 0.5 => 3s Retry-After
        weight: 1,
      },
      {
        requestId: 'g-3',
        tenantId: 'tenant-gold',
        route: 'POST /v1/compile',
        tier: 'FREE',
        timestamp: '2026-03-01T10:00:06.000Z', // +6s total => 1.0 token refilled => allowed
        weight: 1,
      },
      {
        requestId: 'g-4',
        tenantId: 'tenant-gold',
        route: 'POST /v1/compile',
        tier: 'FREE',
        timestamp: '2026-03-01T10:00:06.000Z', // 0 remaining, need 2 => 12s Retry-After
        weight: 2,
      },
    ];

    const result = evaluateQuotaSequence({ requests });

    expect(
      result.decisions.map((d) => ({
        requestId: d.requestId,
        statusCode: d.statusCode,
        allowed: d.allowed,
        remaining: d.remaining,
        retryAfterSeconds: d.retryAfterSeconds,
        auditCodes: d.auditTrace.map((a) => a.code),
      })),
    ).toEqual([
      {
        requestId: 'g-1',
        statusCode: 200,
        allowed: true,
        remaining: 0,
        retryAfterSeconds: null,
        auditCodes: ['TIER_DEFAULT_APPLIED', 'BUCKET_INITIALIZED', 'ALLOWED'],
      },
      {
        requestId: 'g-2',
        statusCode: 429,
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 3,
        auditCodes: [
          'TIER_DEFAULT_APPLIED',
          'STATE_REFILLED',
          'DENIED_INSUFFICIENT_TOKENS',
        ],
      },
      {
        requestId: 'g-3',
        statusCode: 200,
        allowed: true,
        remaining: 0,
        retryAfterSeconds: null,
        auditCodes: ['TIER_DEFAULT_APPLIED', 'STATE_REFILLED', 'ALLOWED'],
      },
      {
        requestId: 'g-4',
        statusCode: 429,
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 12,
        auditCodes: [
          'TIER_DEFAULT_APPLIED',
          'STATE_REFILLED',
          'DENIED_INSUFFICIENT_TOKENS',
        ],
      },
    ]);

    expect(result.summary).toEqual({
      totalRequests: 4,
      allowedCount: 2,
      deniedCount: 2,
      acceptanceRate: 0.5,
      totalCostAllowed: 6,
      totalCostDenied: 3,
    });
  });

  it('projects both positive and negative 429 deltas when lowering or raising window/burst', () => {
    const requests: QuotaRequest[] = Array.from({ length: 12 }, (_, i) => ({
      requestId: `seq-${i + 1}`,
      tenantId: 'tenant-beta',
      route: 'GET /v1/search',
      tier: 'PRO',
      timestamp: `2026-03-01T10:00:${String(i).padStart(2, '0')}.000Z`,
      weight: 2,
    }));

    // Lowering PRO burstCapacity from 20 to 6 and limit from 60 to 12 increases 429s
    const stricterDiff = replayQuotaDiff({
      requests,
      baselinePolicy: DEFAULT_POLICY_CONFIG,
      candidatePolicy: {
        policyId: 'stricter-pro',
        tiers: {
          PRO: {
            algorithm: 'FIXED_WINDOW',
            limit: 12,
            windowSeconds: 60,
            burstCapacity: 12,
          },
        },
      },
    });

    expect(stricterDiff.baselineSummary.deniedCount).toBe(0);
    expect(stricterDiff.candidateSummary.deniedCount).toBe(6);
    expect(stricterDiff.delta.status429Delta).toBe(6);
    expect(stricterDiff.changedDecisions).toHaveLength(6);

    // Raising window throughput from 12/60s to 12/10s (new window at t=10s) lowers 429s
    const relaxedWindowDiff = replayQuotaDiff({
      requests,
      baselinePolicy: {
        policyId: 'fixed-60s',
        tiers: {
          PRO: {
            algorithm: 'FIXED_WINDOW',
            limit: 12,
            windowSeconds: 60,
            burstCapacity: 12,
          },
        },
      },
      candidatePolicy: {
        policyId: 'fixed-10s',
        tiers: {
          PRO: {
            algorithm: 'FIXED_WINDOW',
            limit: 12,
            windowSeconds: 10,
            burstCapacity: 12,
          },
        },
      },
    });

    expect(relaxedWindowDiff.baselineSummary.deniedCount).toBe(6);
    expect(relaxedWindowDiff.candidateSummary.deniedCount).toBe(4);
    expect(relaxedWindowDiff.delta.status429Delta).toBe(-2);
  });

  it('rejects offset-less timestamps and malformed weights at the application boundary', () => {
    expect(() =>
      evaluateQuota({
        request: {
          tenantId: 't-1',
          route: 'GET /v1/ping',
          tier: 'FREE',
          timestamp: '2026-03-01T10:00:00',
        },
      }),
    ).toThrow(ZodError);

    expect(() =>
      evaluateQuota({
        request: {
          tenantId: 't-1',
          route: 'GET /v1/ping',
          tier: 'FREE',
          timestamp: '2026-03-01T10:00:00Z',
          weight: 0,
        },
      }),
    ).toThrow(ZodError);

    expect(() =>
      evaluateQuota({
        request: {
          tenantId: 't-1',
          route: 'GET /v1/ping',
          tier: 'FREE',
          timestamp: '2026-03-01T10:00:00Z',
          weight: -4,
        },
      }),
    ).toThrow(ZodError);

    const tiers = listQuotaTiers();
    expect(tiers.tiers.map((t) => t.tier)).toEqual([
      'FREE',
      'PRO',
      'ENTERPRISE',
    ]);
  });
});

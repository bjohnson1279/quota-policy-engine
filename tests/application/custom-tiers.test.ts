import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLICY_CONFIG,
  DomainValidationError,
  EvaluateQuotaUseCase,
  QuotaPolicyConfigSchema,
  evaluateQuota,
  replayQuotaDiff,
} from '../../src/index.js';
import type { QuotaPolicyConfig, QuotaRule } from '../../src/index.js';

const GOLD: QuotaRule = {
  algorithm: 'FIXED_WINDOW',
  limit: 3,
  windowSeconds: 60,
  burstCapacity: 3,
};

const request = (tier: string) => ({
  tenantId: 'acme',
  route: 'POST /v1/jobs',
  tier,
  timestamp: '2026-04-01T00:00:00.000Z',
});

function domainErrorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof DomainValidationError ? err.code : String(err);
  }
  return undefined;
}

describe('operator-defined tiers', () => {
  it('evaluates a tier the policy defines', () => {
    const decision = evaluateQuota({
      request: request('GOLD'),
      policy: { tiers: { GOLD } },
    });
    expect(decision).toMatchObject({
      tier: 'GOLD',
      algorithm: 'FIXED_WINDOW',
      limit: 3,
      remaining: 2,
    });
  });

  it.each(['GOLD', 'constructor', 'toString'])(
    'rejects tier %s when the policy does not define it',
    (tier) => {
      expect(domainErrorCode(() => evaluateQuota({ request: request(tier) }))).toBe(
        'UNKNOWN_TIER',
      );
    },
  );

  it('keeps the built-in tiers when a patch adds one', () => {
    const decision = evaluateQuota({
      request: request('FREE'),
      policy: { tiers: { GOLD } },
    });
    expect(decision.limit).toBe(5);
  });

  it('refuses a partial rule for a tier the base policy does not have', () => {
    expect(
      domainErrorCode(() =>
        evaluateQuota({
          request: request('FREE'),
          policy: { tiers: { FREEE: { limit: 20 } } },
        }),
      ),
    ).toBe('INCOMPLETE_TIER_RULE');
  });

  it('lets a replay candidate adjust a tier its baseline introduced', () => {
    const diff = replayQuotaDiff({
      requests: [request('GOLD'), request('GOLD')],
      baselinePolicy: { tiers: { GOLD } },
      candidatePolicy: { tiers: { GOLD: { limit: 1 } } },
    });
    expect(diff.delta.deniedDelta).toBe(1);
  });

  it('lists exactly the tiers in the base policy, labelling custom ones by name', () => {
    const policy: QuotaPolicyConfig = {
      policyId: 'prod',
      version: '1',
      tiers: { FREE: DEFAULT_POLICY_CONFIG.tiers.FREE, GOLD },
    };
    const { tiers } = new EvaluateQuotaUseCase(undefined, policy).listTiers();
    expect(tiers.map((t) => [t.tier, t.label])).toEqual([
      ['FREE', 'Free Tier'],
      ['GOLD', 'GOLD'],
    ]);
    expect(tiers[1]!.rule).toEqual(GOLD);
  });

  it.each([
    ['no tiers', {}],
    ['an empty name', { '': GOLD }],
    ['a name with spaces', { 'GOLD PLUS': GOLD }],
    ['a __proto__ name', JSON.parse(`{"__proto__": ${JSON.stringify(GOLD)}}`)],
    ['an incomplete rule', { GOLD: { limit: 3 } }],
  ])('rejects a policy config with %s', (_label, tiers) => {
    expect(
      QuotaPolicyConfigSchema.safeParse({ policyId: 'p', version: '1', tiers }).success,
    ).toBe(false);
  });
});

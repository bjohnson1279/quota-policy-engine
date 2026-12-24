import type {
  BuiltInQuotaTier,
  QuotaPolicyConfig,
  QuotaRule,
  TierPreset,
} from './types.js';

/**
 * Illustrative engineering tier presets (see POLICY_NOTES.md).
 * All tier dispatch is data-driven from this table rather than conditional branches.
 */
export const TIER_PRESETS: Readonly<Record<BuiltInQuotaTier, TierPreset>> = {
  FREE: {
    tier: 'FREE',
    label: 'Free Tier',
    description:
      'Illustrative starter tier with fractional token refill (10 requests/min, burst 5).',
    rule: {
      algorithm: 'TOKEN_BUCKET',
      limit: 10,
      windowSeconds: 60,
      burstCapacity: 5,
      defaultWeight: 1,
    },
  },
  PRO: {
    tier: 'PRO',
    label: 'Pro Tier',
    description:
      'Illustrative growth tier with 1 req/sec sustained rate (60 requests/min, burst 20).',
    rule: {
      algorithm: 'TOKEN_BUCKET',
      limit: 60,
      windowSeconds: 60,
      burstCapacity: 20,
      defaultWeight: 1,
    },
  },
  ENTERPRISE: {
    tier: 'ENTERPRISE',
    label: 'Enterprise Tier',
    description:
      'Illustrative high-throughput tier with 10 req/sec sustained rate (600 requests/min, burst 100).',
    rule: {
      algorithm: 'TOKEN_BUCKET',
      limit: 600,
      windowSeconds: 60,
      burstCapacity: 100,
      defaultWeight: 1,
    },
  },
};

export const TIER_PRESET_LIST: readonly TierPreset[] = [
  TIER_PRESETS.FREE,
  TIER_PRESETS.PRO,
  TIER_PRESETS.ENTERPRISE,
];

export const DEFAULT_POLICY_CONFIG: QuotaPolicyConfig & {
  readonly tiers: Readonly<Record<BuiltInQuotaTier, QuotaRule>>;
} = {
  policyId: 'default-quota-policy',
  version: '1.0.0',
  tiers: {
    FREE: TIER_PRESETS.FREE.rule,
    PRO: TIER_PRESETS.PRO.rule,
    ENTERPRISE: TIER_PRESETS.ENTERPRISE.rule,
  },
};

import { z } from 'zod';
import {
  DEFAULT_POLICY_CONFIG,
  DomainValidationError,
  isUnambiguousTenantId,
  parseUtcIsoTimestamp,
} from '../domain/index.js';
import type {
  QuotaPolicyConfig,
  QuotaRule,
  QuotaRuleOverride,
} from '../domain/index.js';

/** A tier name. Whether the tier exists depends on the policy in force. */
export const QuotaTierSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
    'tier names are 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit',
  );

export const RateLimitAlgorithmSchema = z.enum([
  'TOKEN_BUCKET',
  'FIXED_WINDOW',
  'SLIDING_WINDOW_COUNTER',
]);

export const UtcIsoTimestampSchema = z
  .string()
  .min(1, 'timestamp is required')
  .superRefine((val, ctx) => {
    try {
      parseUtcIsoTimestamp(val, 'timestamp');
    } catch (err) {
      const message =
        err instanceof DomainValidationError
          ? err.message
          : 'Invalid UTC ISO-8601 timestamp.';
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message,
      });
    }
  });

export const PositiveWeightSchema = z
  .number({
    error: 'weight must be a positive finite number',
  })
  .finite('weight must be a finite number')
  .positive('weight must be greater than 0');

export const RefillRateSchema = z.union([
  z.number().finite().positive(),
  z
    .string()
    .regex(/^\d+(?:\.\d+)?$/, 'refillRatePerSecond must be a positive decimal string')
    .refine((s) => Number(s) > 0, 'refillRatePerSecond must be > 0'),
]);

export const QuotaRuleSchema = z.object({
  algorithm: RateLimitAlgorithmSchema,
  limit: z.number().finite().positive(),
  windowSeconds: z.number().finite().positive(),
  burstCapacity: z.number().finite().positive(),
  refillRatePerSecond: RefillRateSchema.optional(),
  defaultWeight: PositiveWeightSchema.optional(),
});

export const QuotaRuleOverrideSchema = QuotaRuleSchema.partial();

export const QuotaPolicyConfigSchema = z.object({
  policyId: z.string().min(1),
  version: z.string().min(1),
  tiers: z
    .record(QuotaTierSchema, QuotaRuleSchema)
    .refine((tiers) => Object.keys(tiers).length > 0, 'at least one tier is required'),
  routeOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantRouteOverrides: z
    .record(z.string().min(1), QuotaRuleOverrideSchema)
    .optional(),
});

export const QuotaPolicyPatchSchema = z.object({
  policyId: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  tiers: z.record(QuotaTierSchema, QuotaRuleOverrideSchema.optional()).optional(),
  routeOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantRouteOverrides: z
    .record(z.string().min(1), QuotaRuleOverrideSchema)
    .optional(),
});

export const QuotaPolicyInputSchema = z.union([
  QuotaPolicyConfigSchema,
  QuotaPolicyPatchSchema,
]);

/** Non-negative decimal string; exponent notation is accepted for state written by older versions. */
const DecimalStringSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/, 'must be a non-negative decimal string');

export const TokenBucketStateSchema = z.object({
  algorithm: z.literal('TOKEN_BUCKET'),
  tokens: DecimalStringSchema,
  lastRefillMs: z.number().finite().nonnegative(),
});

export const FixedWindowStateSchema = z.object({
  algorithm: z.literal('FIXED_WINDOW'),
  windowStartMs: z.number().finite().nonnegative(),
  count: DecimalStringSchema,
});

export const SlidingWindowCounterStateSchema = z.object({
  algorithm: z.literal('SLIDING_WINDOW_COUNTER'),
  currentWindowStartMs: z.number().finite().nonnegative(),
  currentCount: DecimalStringSchema,
  previousCount: DecimalStringSchema,
});

export const PartitionRateLimitStateSchema = z.discriminatedUnion('algorithm', [
  TokenBucketStateSchema,
  FixedWindowStateSchema,
  SlidingWindowCounterStateSchema,
]);

export const RateLimitStateSnapshotSchema = z.object({
  partitions: z.record(z.string().min(1), PartitionRateLimitStateSchema),
});

export const QuotaRequestSchema = z.object({
  requestId: z.string().min(1).optional(),
  tenantId: z
    .string()
    .min(1)
    .refine(isUnambiguousTenantId, 'tenantId must not contain "::" or end with ":"'),
  route: z.string().min(1),
  tier: QuotaTierSchema,
  timestamp: UtcIsoTimestampSchema,
  weight: PositiveWeightSchema.optional(),
  override: QuotaRuleOverrideSchema.optional(),
});

export const EvaluateQuotaInputSchema = z.object({
  request: QuotaRequestSchema,
  policy: QuotaPolicyInputSchema.optional(),
  state: RateLimitStateSnapshotSchema.optional(),
});

export const EvaluateQuotaBatchInputSchema = z.object({
  requests: z.array(QuotaRequestSchema).min(1),
  policy: QuotaPolicyInputSchema.optional(),
  initialState: RateLimitStateSnapshotSchema.optional(),
});

export const ReplayQuotaDiffInputSchema = z.object({
  requests: z.array(QuotaRequestSchema).min(1),
  baselinePolicy: QuotaPolicyInputSchema.optional(),
  candidatePolicy: QuotaPolicyInputSchema,
  initialState: RateLimitStateSnapshotSchema.optional(),
});

export type QuotaPolicyPatch = z.infer<typeof QuotaPolicyPatchSchema>;
export type QuotaPolicyInput = z.infer<typeof QuotaPolicyInputSchema>;
export type EvaluateQuotaInput = z.infer<typeof EvaluateQuotaInputSchema>;
export type EvaluateQuotaBatchInput = z.infer<typeof EvaluateQuotaBatchInputSchema>;
export type ReplayQuotaDiffInput = z.infer<typeof ReplayQuotaDiffInputSchema>;

function mergeRule(base: QuotaRule, patch?: QuotaRuleOverride): QuotaRule {
  if (!patch) {
    return base;
  }
  return {
    algorithm: patch.algorithm ?? base.algorithm,
    limit: patch.limit ?? base.limit,
    windowSeconds: patch.windowSeconds ?? base.windowSeconds,
    burstCapacity: patch.burstCapacity ?? base.burstCapacity,
    refillRatePerSecond: patch.refillRatePerSecond ?? base.refillRatePerSecond,
    defaultWeight: patch.defaultWeight ?? base.defaultWeight,
  };
}

function mergeTier(
  tier: string,
  base: QuotaRule | undefined,
  patch: QuotaRuleOverride,
): QuotaRule {
  if (base) {
    return mergeRule(base, patch);
  }
  const { algorithm, limit, windowSeconds, burstCapacity } = patch;
  if (
    algorithm === undefined ||
    limit === undefined ||
    windowSeconds === undefined ||
    burstCapacity === undefined
  ) {
    throw new DomainValidationError(
      'INCOMPLETE_TIER_RULE',
      `Tier "${tier}" is not in the base policy, so its rule needs algorithm, limit, windowSeconds and burstCapacity.`,
      `tiers.${tier}`,
    );
  }
  return { ...patch, algorithm, limit, windowSeconds, burstCapacity };
}

/**
 * Applies a policy input on top of a base policy. Tiers merge by name: the input can
 * adjust a base tier or add a new one, but never removes one.
 */
export function resolvePolicyInput(
  input: QuotaPolicyInput | undefined,
  base: QuotaPolicyConfig = DEFAULT_POLICY_CONFIG,
): QuotaPolicyConfig {
  if (!input) {
    return base;
  }

  const tiers: Record<string, QuotaRule> = { ...base.tiers };
  for (const [tier, patch] of Object.entries(input.tiers ?? {})) {
    if (patch) {
      const existing = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined;
      tiers[tier] = mergeTier(tier, existing, patch);
    }
  }

  return {
    policyId: input.policyId ?? base.policyId,
    version: input.version ?? base.version,
    tiers,
    routeOverrides: input.routeOverrides ?? base.routeOverrides,
    tenantOverrides: input.tenantOverrides ?? base.tenantOverrides,
    tenantRouteOverrides: input.tenantRouteOverrides ?? base.tenantRouteOverrides,
  };
}

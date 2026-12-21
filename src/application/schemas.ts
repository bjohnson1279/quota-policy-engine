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
  QuotaTier,
} from '../domain/index.js';

export const QuotaTierSchema = z.enum(['FREE', 'PRO', 'ENTERPRISE']);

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
    invalid_type_error: 'weight must be a positive finite number',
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
  tiers: z.object({
    FREE: QuotaRuleSchema,
    PRO: QuotaRuleSchema,
    ENTERPRISE: QuotaRuleSchema,
  }),
  routeOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantOverrides: z.record(z.string().min(1), QuotaRuleOverrideSchema).optional(),
  tenantRouteOverrides: z
    .record(z.string().min(1), QuotaRuleOverrideSchema)
    .optional(),
});

export const QuotaPolicyPatchSchema = z.object({
  policyId: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  tiers: z
    .object({
      FREE: QuotaRuleOverrideSchema.optional(),
      PRO: QuotaRuleOverrideSchema.optional(),
      ENTERPRISE: QuotaRuleOverrideSchema.optional(),
    })
    .optional(),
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

export function resolvePolicyInput(
  input: QuotaPolicyInput | undefined,
  base: QuotaPolicyConfig = DEFAULT_POLICY_CONFIG,
): QuotaPolicyConfig {
  if (!input) {
    return base;
  }

  const tiers: Record<QuotaTier, QuotaRule> = {
    FREE: mergeRule(base.tiers.FREE, input.tiers?.FREE),
    PRO: mergeRule(base.tiers.PRO, input.tiers?.PRO),
    ENTERPRISE: mergeRule(base.tiers.ENTERPRISE, input.tiers?.ENTERPRISE),
  };

  return {
    policyId: input.policyId ?? base.policyId,
    version: input.version ?? base.version,
    tiers,
    routeOverrides: input.routeOverrides ?? base.routeOverrides,
    tenantOverrides: input.tenantOverrides ?? base.tenantOverrides,
    tenantRouteOverrides: input.tenantRouteOverrides ?? base.tenantRouteOverrides,
  };
}

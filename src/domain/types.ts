/** Tiers that ship with the default policy. */
export type BuiltInQuotaTier = 'FREE' | 'PRO' | 'ENTERPRISE';

/** A tier name: any key of the policy's `tiers`. */
export type QuotaTier = string;

export type RateLimitAlgorithm =
  | 'TOKEN_BUCKET'
  | 'FIXED_WINDOW'
  | 'SLIDING_WINDOW_COUNTER';

export interface QuotaRule {
  readonly algorithm: RateLimitAlgorithm;
  /** Maximum sustained units allowed per window. */
  readonly limit: number;
  /** Window duration in seconds (strictly > 0). */
  readonly windowSeconds: number;
  /** Maximum burst capacity (used by TOKEN_BUCKET; aligned with limit for window algorithms). */
  readonly burstCapacity: number;
  /** Optional explicit token refill rate per second (defaults to limit / windowSeconds). */
  readonly refillRatePerSecond?: number | string;
  /** Default cost weight when a request omits weight (defaults to 1). */
  readonly defaultWeight?: number;
}

export type QuotaRuleOverride = Partial<QuotaRule>;

export interface TierPreset {
  readonly tier: QuotaTier;
  readonly label: string;
  readonly description: string;
  readonly rule: QuotaRule;
}

export interface QuotaPolicyConfig {
  readonly policyId: string;
  readonly version: string;
  /** The tiers that exist under this policy, keyed by name. */
  readonly tiers: Readonly<Record<QuotaTier, QuotaRule>>;
  /** Route-specific overrides keyed by route identifier (e.g. 'POST /v1/export'). */
  readonly routeOverrides?: Readonly<Record<string, QuotaRuleOverride>>;
  /** Tenant-specific overrides keyed by tenantId. */
  readonly tenantOverrides?: Readonly<Record<string, QuotaRuleOverride>>;
  /** Tenant + route overrides keyed by `${tenantId}::${route}`. */
  readonly tenantRouteOverrides?: Readonly<Record<string, QuotaRuleOverride>>;
}

export interface TokenBucketState {
  readonly algorithm: 'TOKEN_BUCKET';
  /** Exact decimal string representation of available tokens. */
  readonly tokens: string;
  /** Epoch milliseconds of the last refill/evaluation. */
  readonly lastRefillMs: number;
}

export interface FixedWindowState {
  readonly algorithm: 'FIXED_WINDOW';
  /** Epoch milliseconds of the aligned window start. */
  readonly windowStartMs: number;
  /** Accumulated weight consumed in the current window (decimal string). */
  readonly count: string;
}

export interface SlidingWindowCounterState {
  readonly algorithm: 'SLIDING_WINDOW_COUNTER';
  /** Epoch milliseconds of the current aligned window start. */
  readonly currentWindowStartMs: number;
  /** Weight consumed in the current window (decimal string). */
  readonly currentCount: string;
  /** Weight consumed in the immediately preceding window (decimal string). */
  readonly previousCount: string;
}

export type PartitionRateLimitState =
  | TokenBucketState
  | FixedWindowState
  | SlidingWindowCounterState;

export interface RateLimitStateSnapshot {
  /** Partition states keyed by `${tenantId}::${route}`. */
  readonly partitions: Readonly<Record<string, PartitionRateLimitState>>;
}

export interface QuotaRequest {
  readonly requestId?: string;
  readonly tenantId: string;
  readonly route: string;
  readonly tier: QuotaTier;
  /** Explicit UTC ISO-8601 timestamp with timezone offset (Z or ±HH:MM). */
  readonly timestamp: string;
  /** Positive finite cost weight (defaults to rule.defaultWeight ?? 1). */
  readonly weight?: number;
  /** Optional inline override applied on top of resolved policy rule for this evaluation. */
  readonly override?: QuotaRuleOverride;
}

export interface AuditEntry {
  readonly step: string;
  readonly code: string;
  readonly message: string;
  readonly timestamp: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface QuotaDecision {
  readonly requestId: string;
  readonly partitionKey: string;
  readonly allowed: boolean;
  readonly statusCode: 200 | 429;
  readonly tier: QuotaTier;
  readonly algorithm: RateLimitAlgorithm;
  readonly policyDigest: string;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: string;
  readonly resetAfterSeconds: number;
  readonly retryAfterSeconds: number | null;
  readonly costApplied: number;
  readonly evaluatedAt: string;
  readonly nextState: RateLimitStateSnapshot;
  readonly auditTrace: readonly AuditEntry[];
}

/**
 * A decision inside a sequence. It carries only the state of the partition it
 * touched, because a full snapshot per decision makes batches quadratic in time,
 * memory and response size. The full snapshot is `QuotaSequenceResult.finalState`.
 */
export interface QuotaSequenceDecision extends Omit<QuotaDecision, 'nextState'> {
  /** State of `partitionKey` after this decision. */
  readonly nextPartitionState: PartitionRateLimitState;
}

export interface QuotaSequenceSummary {
  readonly totalRequests: number;
  readonly allowedCount: number;
  readonly deniedCount: number;
  readonly acceptanceRate: number;
  readonly totalCostAllowed: number;
  readonly totalCostDenied: number;
}

export interface QuotaSequenceResult {
  readonly policyDigest: string;
  readonly decisions: readonly QuotaSequenceDecision[];
  readonly finalState: RateLimitStateSnapshot;
  readonly summary: QuotaSequenceSummary;
}

export interface QuotaDiffDecisionChange {
  readonly index: number;
  readonly requestId: string;
  readonly tenantId: string;
  readonly route: string;
  readonly timestamp: string;
  readonly baselineAllowed: boolean;
  readonly candidateAllowed: boolean;
  readonly baselineStatusCode: 200 | 429;
  readonly candidateStatusCode: 200 | 429;
  readonly baselineRemaining: number;
  readonly candidateRemaining: number;
  readonly baselineRetryAfterSeconds: number | null;
  readonly candidateRetryAfterSeconds: number | null;
}

export interface QuotaReplayDiffResult {
  readonly baselinePolicyDigest: string;
  readonly candidatePolicyDigest: string;
  readonly baselineSummary: QuotaSequenceSummary;
  readonly candidateSummary: QuotaSequenceSummary;
  readonly delta: {
    readonly allowedDelta: number;
    readonly deniedDelta: number;
    readonly status429Delta: number;
    readonly acceptanceRateDelta: number;
  };
  readonly changedDecisions: readonly QuotaDiffDecisionChange[];
  readonly baselineDecisions: readonly QuotaSequenceDecision[];
  readonly candidateDecisions: readonly QuotaSequenceDecision[];
}

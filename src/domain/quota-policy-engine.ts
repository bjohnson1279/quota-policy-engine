import { computePolicyDigest } from './digest.js';
import { DomainValidationError } from './errors.js';
import { QuotaEvaluator } from './quota-evaluator.js';
import {
  formatUtcIsoTimestamp,
  parseUtcIsoTimestamp,
  validateRequestWeight,
} from './timestamp.js';
import type {
  AuditEntry,
  PartitionRateLimitState,
  QuotaDecision,
  QuotaDiffDecisionChange,
  QuotaPolicyConfig,
  QuotaReplayDiffResult,
  QuotaRequest,
  QuotaRule,
  QuotaRuleOverride,
  QuotaSequenceDecision,
  QuotaSequenceResult,
  QuotaSequenceSummary,
  RateLimitStateSnapshot,
} from './types.js';

/**
 * Partition keys are `${tenantId}::${route}`. A tenantId that contains "::" or
 * ends with ":" lets two different (tenant, route) pairs produce the same key,
 * so such ids are rejected. Routes may contain "::": the first "::" in a key is
 * then always the separator.
 */
export function isUnambiguousTenantId(tenantId: string): boolean {
  return !tenantId.includes('::') && !tenantId.endsWith(':');
}

export const EMPTY_STATE_SNAPSHOT: RateLimitStateSnapshot = {
  partitions: {},
};

interface ResolvedRuleResult {
  readonly rule: QuotaRule;
  readonly partitionKey: string;
  readonly appliedOverrides: readonly string[];
}

function mergeOverride(
  base: QuotaRule,
  override: QuotaRuleOverride | undefined,
): QuotaRule {
  if (!override) {
    return base;
  }
  return {
    algorithm: override.algorithm ?? base.algorithm,
    limit: override.limit ?? base.limit,
    windowSeconds: override.windowSeconds ?? base.windowSeconds,
    burstCapacity: override.burstCapacity ?? base.burstCapacity,
    refillRatePerSecond:
      override.refillRatePerSecond ?? base.refillRatePerSecond,
    defaultWeight: override.defaultWeight ?? base.defaultWeight,
  };
}

function summarizeDecisions(
  decisions: readonly QuotaSequenceDecision[],
): QuotaSequenceSummary {
  const totalRequests = decisions.length;
  let allowedCount = 0;
  let deniedCount = 0;
  let totalCostAllowed = 0;
  let totalCostDenied = 0;

  for (const decision of decisions) {
    if (decision.allowed) {
      allowedCount += 1;
      totalCostAllowed += decision.costApplied;
    } else {
      deniedCount += 1;
      totalCostDenied += decision.costApplied;
    }
  }

  const acceptanceRate =
    totalRequests === 0 ? 1 : Number((allowedCount / totalRequests).toFixed(6));

  return {
    totalRequests,
    allowedCount,
    deniedCount,
    acceptanceRate,
    totalCostAllowed,
    totalCostDenied,
  };
}

export class QuotaPolicyEngine {
  private readonly evaluator: QuotaEvaluator;

  constructor(evaluator = new QuotaEvaluator()) {
    this.evaluator = evaluator;
  }

  public computePolicyDigest(policy: QuotaPolicyConfig): string {
    return computePolicyDigest(policy);
  }

  public resolveRule(
    request: QuotaRequest,
    policy: QuotaPolicyConfig,
  ): ResolvedRuleResult {
    // Tier names come from callers, so ignore inherited keys such as "constructor".
    const baseRule = Object.hasOwn(policy.tiers, request.tier)
      ? policy.tiers[request.tier]
      : undefined;
    if (!baseRule) {
      throw new DomainValidationError(
        'UNKNOWN_TIER',
        `Unknown quota tier "${String(request.tier)}".`,
        'tier',
      );
    }

    const partitionKey = `${request.tenantId}::${request.route}`;
    const appliedOverrides: string[] = [];

    let resolved = baseRule;

    const routeOverride = policy.routeOverrides?.[request.route];
    if (routeOverride) {
      resolved = mergeOverride(resolved, routeOverride);
      appliedOverrides.push(`route:${request.route}`);
    }

    const tenantOverride = policy.tenantOverrides?.[request.tenantId];
    if (tenantOverride) {
      resolved = mergeOverride(resolved, tenantOverride);
      appliedOverrides.push(`tenant:${request.tenantId}`);
    }

    const tenantRouteOverride = policy.tenantRouteOverrides?.[partitionKey];
    if (tenantRouteOverride) {
      resolved = mergeOverride(resolved, tenantRouteOverride);
      appliedOverrides.push(`tenantRoute:${partitionKey}`);
    }

    if (request.override) {
      resolved = mergeOverride(resolved, request.override);
      appliedOverrides.push('request:inline');
    }

    return {
      rule: resolved,
      partitionKey,
      appliedOverrides,
    };
  }

  public evaluate(
    request: QuotaRequest,
    policy: QuotaPolicyConfig,
    state: RateLimitStateSnapshot = EMPTY_STATE_SNAPSHOT,
    requestIndex = 0,
  ): QuotaDecision {
    const { nextPartitionState, ...decision } = this.evaluateStep(
      request,
      policy,
      this.computePolicyDigest(policy),
      state.partitions,
      requestIndex,
    );
    return {
      ...decision,
      nextState: {
        partitions: {
          ...state.partitions,
          [decision.partitionKey]: nextPartitionState,
        },
      },
    };
  }

  /** Evaluates one request without copying the snapshot it reads from. */
  private evaluateStep(
    request: QuotaRequest,
    policy: QuotaPolicyConfig,
    policyDigest: string,
    partitions: RateLimitStateSnapshot['partitions'],
    requestIndex: number,
  ): QuotaSequenceDecision {
    if (!request.tenantId || request.tenantId.trim().length === 0) {
      throw new DomainValidationError(
        'INVALID_TENANT_ID',
        'tenantId must be a non-empty string.',
        'tenantId',
      );
    }
    if (!isUnambiguousTenantId(request.tenantId)) {
      throw new DomainValidationError(
        'INVALID_TENANT_ID',
        `tenantId "${request.tenantId}" must not contain "::" or end with ":", because "::" separates tenant and route in partition keys.`,
        'tenantId',
      );
    }
    if (!request.route || request.route.trim().length === 0) {
      throw new DomainValidationError(
        'INVALID_ROUTE',
        'route must be a non-empty string.',
        'route',
      );
    }

    const parsedTs = parseUtcIsoTimestamp(request.timestamp, 'timestamp');
    const resolved = this.resolveRule(request, policy);
    const weight = validateRequestWeight(
      request.weight ?? resolved.rule.defaultWeight ?? 1,
      'weight',
    );
    const requestId = request.requestId ?? `req-${requestIndex + 1}`;

    const resolutionAudit: AuditEntry = {
      step: 'POLICY_RESOLUTION',
      code:
        resolved.appliedOverrides.length > 0
          ? 'OVERRIDES_APPLIED'
          : 'TIER_DEFAULT_APPLIED',
      message:
        resolved.appliedOverrides.length > 0
          ? `Resolved ${request.tier} rule with overrides [${resolved.appliedOverrides.join(', ')}].`
          : `Resolved base ${request.tier} tier rule.`,
      timestamp: parsedTs.normalizedUtc,
      metadata: {
        tier: request.tier,
        algorithm: resolved.rule.algorithm,
        limit: resolved.rule.limit,
        burstCapacity: resolved.rule.burstCapacity,
        windowSeconds: resolved.rule.windowSeconds,
        overrideCount: resolved.appliedOverrides.length,
      },
    };

    const previousPartitionState = partitions[resolved.partitionKey];
    const outcome = this.evaluator.evaluate(
      resolved.rule,
      previousPartitionState,
      parsedTs.epochMs,
      weight,
    );

    return {
      requestId,
      partitionKey: resolved.partitionKey,
      allowed: outcome.allowed,
      statusCode: outcome.allowed ? 200 : 429,
      tier: request.tier,
      algorithm: resolved.rule.algorithm,
      policyDigest,
      limit: outcome.limit,
      remaining: outcome.remaining,
      resetAt: formatUtcIsoTimestamp(outcome.resetAtMs),
      resetAfterSeconds: outcome.resetAfterSeconds,
      retryAfterSeconds: outcome.retryAfterSeconds,
      costApplied: weight,
      evaluatedAt: parsedTs.normalizedUtc,
      nextPartitionState: outcome.nextPartitionState,
      auditTrace: [resolutionAudit, ...outcome.auditEntries],
    };
  }

  public evaluateSequence(
    requests: readonly QuotaRequest[],
    policy: QuotaPolicyConfig,
    initialState: RateLimitStateSnapshot = EMPTY_STATE_SNAPSHOT,
  ): QuotaSequenceResult {
    const policyDigest = this.computePolicyDigest(policy);
    const decisions: QuotaSequenceDecision[] = [];
    // One private copy, updated in place, so each step costs the same however
    // many partitions the batch has touched.
    const partitions: Record<string, PartitionRateLimitState> = {
      ...initialState.partitions,
    };

    for (let index = 0; index < requests.length; index++) {
      const req = requests[index]!;
      const decision = this.evaluateStep(
        req,
        policy,
        policyDigest,
        partitions,
        index,
      );
      decisions.push(decision);
      partitions[decision.partitionKey] = decision.nextPartitionState;
    }

    return {
      policyDigest,
      decisions,
      finalState: { partitions },
      summary: summarizeDecisions(decisions),
    };
  }

  public replayDiff(
    requests: readonly QuotaRequest[],
    baselinePolicy: QuotaPolicyConfig,
    candidatePolicy: QuotaPolicyConfig,
    initialState: RateLimitStateSnapshot = EMPTY_STATE_SNAPSHOT,
  ): QuotaReplayDiffResult {
    const baseline = this.evaluateSequence(
      requests,
      baselinePolicy,
      initialState,
    );
    const candidate = this.evaluateSequence(
      requests,
      candidatePolicy,
      initialState,
    );

    const changedDecisions: QuotaDiffDecisionChange[] = [];
    for (let index = 0; index < requests.length; index++) {
      const req = requests[index]!;
      const baseDec = baseline.decisions[index]!;
      const candDec = candidate.decisions[index]!;
      if (
        baseDec.allowed !== candDec.allowed ||
        baseDec.statusCode !== candDec.statusCode
      ) {
        changedDecisions.push({
          index,
          requestId: baseDec.requestId,
          tenantId: req.tenantId,
          route: req.route,
          timestamp: baseDec.evaluatedAt,
          baselineAllowed: baseDec.allowed,
          candidateAllowed: candDec.allowed,
          baselineStatusCode: baseDec.statusCode,
          candidateStatusCode: candDec.statusCode,
          baselineRemaining: baseDec.remaining,
          candidateRemaining: candDec.remaining,
          baselineRetryAfterSeconds: baseDec.retryAfterSeconds,
          candidateRetryAfterSeconds: candDec.retryAfterSeconds,
        });
      }
    }

    const allowedDelta =
      candidate.summary.allowedCount - baseline.summary.allowedCount;
    const deniedDelta =
      candidate.summary.deniedCount - baseline.summary.deniedCount;

    return {
      baselinePolicyDigest: baseline.policyDigest,
      candidatePolicyDigest: candidate.policyDigest,
      baselineSummary: baseline.summary,
      candidateSummary: candidate.summary,
      delta: {
        allowedDelta,
        deniedDelta,
        status429Delta: deniedDelta,
        acceptanceRateDelta: Number(
          (
            candidate.summary.acceptanceRate - baseline.summary.acceptanceRate
          ).toFixed(6),
        ),
      },
      changedDecisions,
      baselineDecisions: baseline.decisions,
      candidateDecisions: candidate.decisions,
    };
  }
}

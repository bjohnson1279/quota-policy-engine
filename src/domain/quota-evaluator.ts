import { Decimal } from 'decimal.js';
import { DomainValidationError } from './errors.js';
import { formatUtcIsoTimestamp } from './timestamp.js';
import type {
  AuditEntry,
  FixedWindowState,
  PartitionRateLimitState,
  QuotaRule,
  RateLimitAlgorithm,
  SlidingWindowCounterState,
  TokenBucketState,
} from './types.js';

export interface EvaluationOutcome {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtMs: number;
  readonly resetAfterSeconds: number;
  readonly retryAfterSeconds: number | null;
  readonly nextPartitionState: PartitionRateLimitState;
  readonly auditEntries: readonly AuditEntry[];
}

type AlgorithmStrategy = (
  rule: QuotaRule,
  previousState: PartitionRateLimitState | undefined,
  nowMs: number,
  weight: number,
) => EvaluationOutcome;

const ZERO = new Decimal(0);
const ONE = new Decimal(1);
const ONE_THOUSAND = new Decimal(1000);

function validateRule(rule: QuotaRule): void {
  if (!Number.isFinite(rule.limit) || rule.limit <= 0) {
    throw new DomainValidationError(
      'INVALID_RULE',
      `Rule limit must be a positive finite number, received ${String(rule.limit)}.`,
      'limit',
    );
  }
  if (!Number.isFinite(rule.windowSeconds) || rule.windowSeconds <= 0) {
    throw new DomainValidationError(
      'INVALID_RULE',
      `Rule windowSeconds must be a positive finite number, received ${String(rule.windowSeconds)}.`,
      'windowSeconds',
    );
  }
  if (!Number.isFinite(rule.burstCapacity) || rule.burstCapacity <= 0) {
    throw new DomainValidationError(
      'INVALID_RULE',
      `Rule burstCapacity must be a positive finite number, received ${String(rule.burstCapacity)}.`,
      'burstCapacity',
    );
  }
  if (rule.refillRatePerSecond !== undefined) {
    const rate = new Decimal(rule.refillRatePerSecond);
    if (!rate.isFinite() || rate.lte(0)) {
      throw new DomainValidationError(
        'INVALID_RULE',
        `Rule refillRatePerSecond must be a positive finite number, received ${String(rule.refillRatePerSecond)}.`,
        'refillRatePerSecond',
      );
    }
  }
}

/**
 * Denial for a request whose cost exceeds the rule's capacity. It can never be
 * admitted under the current rule, so no Retry-After is advertised and the
 * partition state is left as it was.
 */
function denyCostExceedsCapacity(
  capacity: number,
  remaining: number,
  nowMs: number,
  resetAtMs: number,
  nextPartitionState: PartitionRateLimitState,
  weight: number,
  auditEntries: AuditEntry[],
  evaluatedIso: string,
): EvaluationOutcome {
  auditEntries.push({
    step: 'QUOTA_DECISION',
    code: 'DENIED_COST_EXCEEDS_CAPACITY',
    message: `Request weight ${weight} exceeds capacity ${capacity}; it cannot be admitted under this rule.`,
    timestamp: evaluatedIso,
    metadata: {
      weight,
      capacity,
      remaining,
      retryAfterSeconds: null,
    },
  });
  return {
    allowed: false,
    limit: capacity,
    remaining,
    resetAtMs,
    resetAfterSeconds: Math.max(0, Math.ceil((resetAtMs - nowMs) / 1000)),
    retryAfterSeconds: null,
    nextPartitionState,
    auditEntries,
  };
}

/**
 * Estimates units consumed under a prior state, expressed against the new rule.
 * Token-bucket state holds no record of its old capacity, so consumption is
 * measured against the new rule's capacity and elapsed refill is ignored
 * (conservative). Window states decay against the new window length.
 */
function estimateConsumedUnits(
  prior: PartitionRateLimitState,
  rule: QuotaRule,
  nowMs: number,
): Decimal {
  const windowMs = new Decimal(rule.windowSeconds).mul(ONE_THOUSAND);
  switch (prior.algorithm) {
    case 'TOKEN_BUCKET': {
      const capacity = new Decimal(
        rule.algorithm === 'TOKEN_BUCKET' ? rule.burstCapacity : rule.limit,
      );
      return Decimal.max(ZERO, capacity.minus(prior.tokens));
    }
    case 'FIXED_WINDOW': {
      const elapsed = new Decimal(nowMs - prior.windowStartMs);
      return elapsed.lt(windowMs) ? new Decimal(prior.count) : ZERO;
    }
    case 'SLIDING_WINDOW_COUNTER': {
      const elapsed = new Decimal(nowMs - prior.currentWindowStartMs);
      const current = new Decimal(prior.currentCount);
      const previous = new Decimal(prior.previousCount);
      if (elapsed.lt(windowMs)) {
        const overlap = Decimal.min(
          ONE,
          Decimal.max(ZERO, ONE.minus(elapsed.div(windowMs))),
        );
        return current.plus(previous.mul(overlap));
      }
      if (elapsed.lt(windowMs.mul(2))) {
        return current.mul(ONE.minus(elapsed.minus(windowMs).div(windowMs)));
      }
      return ZERO;
    }
  }
}

/**
 * Converts state written under one algorithm into equivalent state for another,
 * so changing a rule's algorithm does not hand callers a fresh quota.
 */
function migrateState(
  prior: PartitionRateLimitState,
  rule: QuotaRule,
  nowMs: number,
): { state: PartitionRateLimitState; audit: AuditEntry } {
  const consumed = estimateConsumedUnits(prior, rule, nowMs);
  const windowMs = rule.windowSeconds * 1000;
  const alignedStartMs = Math.floor(nowMs / windowMs) * windowMs;

  let state: PartitionRateLimitState;
  switch (rule.algorithm) {
    case 'TOKEN_BUCKET':
      state = {
        algorithm: 'TOKEN_BUCKET',
        tokens: Decimal.max(
          ZERO,
          new Decimal(rule.burstCapacity).minus(consumed),
        ).toFixed(),
        lastRefillMs: nowMs,
      };
      break;
    case 'FIXED_WINDOW':
      state = {
        algorithm: 'FIXED_WINDOW',
        windowStartMs: alignedStartMs,
        count: consumed.toFixed(),
      };
      break;
    case 'SLIDING_WINDOW_COUNTER':
      state = {
        algorithm: 'SLIDING_WINDOW_COUNTER',
        currentWindowStartMs: alignedStartMs,
        currentCount: consumed.toFixed(),
        previousCount: '0',
      };
      break;
  }

  return {
    state,
    audit: {
      step: 'STATE_MIGRATION',
      code: 'STATE_MIGRATED',
      message: `Migrated ${prior.algorithm} state to ${rule.algorithm}, carrying ${consumed.toDecimalPlaces(6).toString()} consumed unit(s).`,
      timestamp: formatUtcIsoTimestamp(nowMs),
      metadata: {
        fromAlgorithm: prior.algorithm,
        toAlgorithm: rule.algorithm,
        consumedUnits: Number(consumed.toDecimalPlaces(6).toString()),
      },
    },
  };
}

function evaluateTokenBucket(
  rule: QuotaRule,
  previousState: PartitionRateLimitState | undefined,
  nowMs: number,
  weight: number,
): EvaluationOutcome {
  const capacity = new Decimal(rule.burstCapacity);
  const weightDec = new Decimal(weight);
  const refillRate =
    rule.refillRatePerSecond !== undefined
      ? new Decimal(rule.refillRatePerSecond)
      : new Decimal(rule.limit).div(rule.windowSeconds);

  const prior: TokenBucketState | undefined =
    previousState?.algorithm === 'TOKEN_BUCKET' ? previousState : undefined;

  const baseTokens = prior ? new Decimal(prior.tokens) : capacity;
  const lastRefillMs = prior ? prior.lastRefillMs : nowMs;
  const elapsedMs = Math.max(0, nowMs - lastRefillMs);

  const refilled = new Decimal(elapsedMs).div(ONE_THOUSAND).mul(refillRate);
  const available = Decimal.min(capacity, baseTokens.plus(refilled));
  const evaluatedIso = formatUtcIsoTimestamp(nowMs);

  const auditEntries: AuditEntry[] = [
    {
      step: 'TOKEN_BUCKET_REFILL',
      code: prior ? 'STATE_REFILLED' : 'BUCKET_INITIALIZED',
      message: prior
        ? `Refilled bucket over ${elapsedMs}ms at ${refillRate.toSignificantDigits(8).toString()} tokens/sec.`
        : `Initialized fresh token bucket at burst capacity ${capacity.toString()}.`,
      timestamp: evaluatedIso,
      metadata: {
        elapsedMs,
        availableBeforeCost: Number(available.toDecimalPlaces(6).toString()),
        burstCapacity: rule.burstCapacity,
        weight,
      },
    },
  ];

  if (available.gte(weightDec)) {
    const nextTokens = available.minus(weightDec);
    const missingToFull = capacity.minus(nextTokens);
    const secondsToFull = missingToFull.gt(ZERO)
      ? missingToFull.div(refillRate)
      : ZERO;
    const resetAfterSeconds = secondsToFull.gt(ZERO)
      ? Math.ceil(secondsToFull.toNumber())
      : 0;
    const resetAtMs =
      nowMs + Math.ceil(secondsToFull.mul(ONE_THOUSAND).toNumber());

    const remainingInt = Math.max(0, nextTokens.floor().toNumber());
    auditEntries.push({
      step: 'QUOTA_DECISION',
      code: 'ALLOWED',
      message: `Consumed ${weight} token(s); ${remainingInt} full token(s) remaining.`,
      timestamp: evaluatedIso,
      metadata: {
        remaining: remainingInt,
        resetAfterSeconds,
      },
    });

    return {
      allowed: true,
      limit: rule.burstCapacity,
      remaining: remainingInt,
      resetAtMs,
      resetAfterSeconds,
      retryAfterSeconds: null,
      nextPartitionState: {
        algorithm: 'TOKEN_BUCKET',
        tokens: nextTokens.toFixed(),
        lastRefillMs: Math.max(lastRefillMs, nowMs),
      },
      auditEntries,
    };
  }

  if (weightDec.gt(capacity)) {
    const remainingNow = Math.max(0, available.floor().toNumber());
    return denyCostExceedsCapacity(
      rule.burstCapacity,
      remainingNow,
      nowMs,
      nowMs + Math.ceil(capacity.minus(available).div(refillRate).mul(ONE_THOUSAND).toNumber()),
      {
        algorithm: 'TOKEN_BUCKET',
        tokens: available.toFixed(),
        lastRefillMs: Math.max(lastRefillMs, nowMs),
      },
      weight,
      auditEntries,
      evaluatedIso,
    );
  }

  const deficit = weightDec.minus(available);
  const retryAfterExact = deficit.div(refillRate);
  const retryAfterSeconds = Math.max(1, retryAfterExact.ceil().toNumber());

  const missingToFull = capacity.minus(available);
  const secondsToFull = missingToFull.gt(ZERO)
    ? missingToFull.div(refillRate)
    : ZERO;
  const resetAfterSeconds = secondsToFull.gt(ZERO)
    ? Math.ceil(secondsToFull.toNumber())
    : 0;
  const resetAtMs =
    nowMs + Math.ceil(secondsToFull.mul(ONE_THOUSAND).toNumber());
  const remainingInt = Math.max(0, available.floor().toNumber());

  auditEntries.push({
    step: 'QUOTA_DECISION',
    code: 'DENIED_INSUFFICIENT_TOKENS',
    message: `Insufficient tokens for weight ${weight}; retry after ${retryAfterSeconds}s.`,
    timestamp: evaluatedIso,
    metadata: {
      deficit: Number(deficit.toDecimalPlaces(6).toString()),
      retryAfterSeconds,
      remaining: remainingInt,
    },
  });

  return {
    allowed: false,
    limit: rule.burstCapacity,
    remaining: remainingInt,
    resetAtMs,
    resetAfterSeconds,
    retryAfterSeconds,
    nextPartitionState: {
      algorithm: 'TOKEN_BUCKET',
      tokens: available.toFixed(),
      lastRefillMs: Math.max(lastRefillMs, nowMs),
    },
    auditEntries,
  };
}

function evaluateFixedWindow(
  rule: QuotaRule,
  previousState: PartitionRateLimitState | undefined,
  nowMs: number,
  weight: number,
): EvaluationOutcome {
  const windowMs = rule.windowSeconds * 1000;
  const alignedWindowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const limitDec = new Decimal(rule.limit);
  const weightDec = new Decimal(weight);
  const evaluatedIso = formatUtcIsoTimestamp(nowMs);

  const prior: FixedWindowState | undefined =
    previousState?.algorithm === 'FIXED_WINDOW' ? previousState : undefined;

  // A request whose timestamp falls before the stored window (late or
  // out-of-order arrival) is charged against the newer stored window instead
  // of rotating backwards and discarding that window's count.
  const outOfOrder =
    prior !== undefined && prior.windowStartMs > alignedWindowStartMs;
  const currentWindowStartMs = outOfOrder
    ? prior.windowStartMs
    : alignedWindowStartMs;
  const resetAtMs = currentWindowStartMs + windowMs;
  const resetAfterSeconds = Math.max(
    1,
    Math.ceil((resetAtMs - nowMs) / 1000),
  );

  const sameWindow =
    prior !== undefined && prior.windowStartMs === currentWindowStartMs;
  const currentCount = sameWindow ? new Decimal(prior.count) : ZERO;
  const projectedCount = currentCount.plus(weightDec);
  const windowCode = outOfOrder
    ? 'WINDOW_OUT_OF_ORDER'
    : sameWindow
      ? 'WINDOW_CONTINUED'
      : 'WINDOW_ROTATED';

  const auditEntries: AuditEntry[] = [
    {
      step: 'FIXED_WINDOW_EVALUATION',
      code: windowCode,
      message: outOfOrder
        ? `Late request charged to newer fixed window starting at ${formatUtcIsoTimestamp(currentWindowStartMs)}.`
        : sameWindow
          ? `Continuing fixed window starting at ${formatUtcIsoTimestamp(currentWindowStartMs)}.`
          : `Started fixed window at ${formatUtcIsoTimestamp(currentWindowStartMs)}.`,
      timestamp: evaluatedIso,
      metadata: {
        currentCount: currentCount.toNumber(),
        limit: rule.limit,
        weight,
        resetAfterSeconds,
      },
    },
  ];

  if (projectedCount.lte(limitDec)) {
    const remainingInt = Math.max(
      0,
      limitDec.minus(projectedCount).floor().toNumber(),
    );
    auditEntries.push({
      step: 'QUOTA_DECISION',
      code: 'ALLOWED',
      message: `Accepted cost ${weight} within fixed window; ${remainingInt} remaining.`,
      timestamp: evaluatedIso,
      metadata: { remaining: remainingInt },
    });

    return {
      allowed: true,
      limit: rule.limit,
      remaining: remainingInt,
      resetAtMs,
      resetAfterSeconds,
      retryAfterSeconds: null,
      nextPartitionState: {
        algorithm: 'FIXED_WINDOW',
        windowStartMs: currentWindowStartMs,
        count: projectedCount.toFixed(),
      },
      auditEntries,
    };
  }

  const remainingInt = Math.max(
    0,
    limitDec.minus(currentCount).floor().toNumber(),
  );
  if (weightDec.gt(limitDec)) {
    return denyCostExceedsCapacity(
      rule.limit,
      remainingInt,
      nowMs,
      resetAtMs,
      {
        algorithm: 'FIXED_WINDOW',
        windowStartMs: currentWindowStartMs,
        count: currentCount.toFixed(),
      },
      weight,
      auditEntries,
      evaluatedIso,
    );
  }
  auditEntries.push({
    step: 'QUOTA_DECISION',
    code: 'DENIED_WINDOW_EXCEEDED',
    message: `Fixed window limit ${rule.limit} exceeded; retry after ${resetAfterSeconds}s.`,
    timestamp: evaluatedIso,
    metadata: {
      retryAfterSeconds: resetAfterSeconds,
      remaining: remainingInt,
    },
  });

  return {
    allowed: false,
    limit: rule.limit,
    remaining: remainingInt,
    resetAtMs,
    resetAfterSeconds,
    retryAfterSeconds: resetAfterSeconds,
    nextPartitionState: {
      algorithm: 'FIXED_WINDOW',
      windowStartMs: currentWindowStartMs,
      count: currentCount.toFixed(),
    },
    auditEntries,
  };
}

function evaluateSlidingWindowCounter(
  rule: QuotaRule,
  previousState: PartitionRateLimitState | undefined,
  nowMs: number,
  weight: number,
): EvaluationOutcome {
  const windowMs = rule.windowSeconds * 1000;
  const currentWindowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const resetAtMs = currentWindowStartMs + windowMs;
  const elapsedInWindowMs = nowMs - currentWindowStartMs;
  const remainingInWindowMs = windowMs - elapsedInWindowMs;
  const resetAfterSeconds = Math.max(1, Math.ceil(remainingInWindowMs / 1000));

  const limitDec = new Decimal(rule.limit);
  const weightDec = new Decimal(weight);
  const windowMsDec = new Decimal(windowMs);
  const overlapRatio = new Decimal(remainingInWindowMs).div(windowMsDec);
  const evaluatedIso = formatUtcIsoTimestamp(nowMs);

  const prior: SlidingWindowCounterState | undefined =
    previousState?.algorithm === 'SLIDING_WINDOW_COUNTER'
      ? previousState
      : undefined;

  let currentCount = ZERO;
  let previousCount = ZERO;
  let windowTransition = 'WINDOW_INITIALIZED';

  if (prior) {
    if (prior.currentWindowStartMs === currentWindowStartMs) {
      currentCount = new Decimal(prior.currentCount);
      previousCount = new Decimal(prior.previousCount);
      windowTransition = 'WINDOW_CONTINUED';
    } else if (prior.currentWindowStartMs === currentWindowStartMs - windowMs) {
      currentCount = ZERO;
      previousCount = new Decimal(prior.currentCount);
      windowTransition = 'WINDOW_SLID_ONE';
    } else if (prior.currentWindowStartMs < currentWindowStartMs - windowMs) {
      currentCount = ZERO;
      previousCount = ZERO;
      windowTransition = 'WINDOW_EXPIRED';
    } else {
      // Out-of-order older timestamp: preserve existing state conservatively
      currentCount = new Decimal(prior.currentCount);
      previousCount = new Decimal(prior.previousCount);
      windowTransition = 'WINDOW_OUT_OF_ORDER';
    }
  }

  const weightedPrevious = previousCount.mul(overlapRatio);
  const effectiveBefore = weightedPrevious.plus(currentCount);
  const effectiveProjected = effectiveBefore.plus(weightDec);

  const auditEntries: AuditEntry[] = [
    {
      step: 'SLIDING_WINDOW_EVALUATION',
      code: windowTransition,
      message: `Evaluated sliding window counter with overlap ratio ${overlapRatio.toDecimalPlaces(6).toString()}.`,
      timestamp: evaluatedIso,
      metadata: {
        previousCount: previousCount.toNumber(),
        currentCount: currentCount.toNumber(),
        overlapRatio: Number(overlapRatio.toDecimalPlaces(6).toString()),
        effectiveBefore: Number(effectiveBefore.toDecimalPlaces(6).toString()),
        limit: rule.limit,
        weight,
      },
    },
  ];

  if (effectiveProjected.lte(limitDec)) {
    const nextCurrent = currentCount.plus(weightDec);
    const remainingInt = Math.max(
      0,
      limitDec.minus(effectiveProjected).floor().toNumber(),
    );

    auditEntries.push({
      step: 'QUOTA_DECISION',
      code: 'ALLOWED',
      message: `Accepted cost ${weight} within sliding window; ${remainingInt} remaining.`,
      timestamp: evaluatedIso,
      metadata: { remaining: remainingInt },
    });

    return {
      allowed: true,
      limit: rule.limit,
      remaining: remainingInt,
      resetAtMs,
      resetAfterSeconds,
      retryAfterSeconds: null,
      nextPartitionState: {
        algorithm: 'SLIDING_WINDOW_COUNTER',
        currentWindowStartMs,
        currentCount: nextCurrent.toFixed(),
        previousCount: previousCount.toFixed(),
      },
      auditEntries,
    };
  }

  if (weightDec.gt(limitDec)) {
    return denyCostExceedsCapacity(
      rule.limit,
      Math.max(0, limitDec.minus(effectiveBefore).floor().toNumber()),
      nowMs,
      resetAtMs,
      {
        algorithm: 'SLIDING_WINDOW_COUNTER',
        currentWindowStartMs,
        currentCount: currentCount.toFixed(),
        previousCount: previousCount.toFixed(),
      },
      weight,
      auditEntries,
      evaluatedIso,
    );
  }

  // Compute exact Retry-After using linear decay of previousCount (and currentCount across boundary if needed)
  let retryAfterSeconds: number;
  if (
    previousCount.gt(ZERO) &&
    currentCount.plus(weightDec).lte(limitDec)
  ) {
    const deficit = effectiveProjected.minus(limitDec);
    const waitSeconds = deficit.mul(rule.windowSeconds).div(previousCount);
    retryAfterSeconds = Math.max(1, waitSeconds.ceil().toNumber());
  } else if (currentCount.gt(ZERO)) {
    const waitToBoundarySec = new Decimal(remainingInWindowMs).div(ONE_THOUSAND);
    const overflowInNextWindow = currentCount.plus(weightDec).minus(limitDec);
    const extraDecaySec = overflowInNextWindow.gt(ZERO)
      ? overflowInNextWindow.mul(rule.windowSeconds).div(currentCount)
      : ZERO;
    retryAfterSeconds = Math.max(
      1,
      waitToBoundarySec.plus(extraDecaySec).ceil().toNumber(),
    );
  } else {
    retryAfterSeconds = resetAfterSeconds;
  }

  const remainingInt = Math.max(
    0,
    limitDec.minus(effectiveBefore).floor().toNumber(),
  );

  auditEntries.push({
    step: 'QUOTA_DECISION',
    code: 'DENIED_SLIDING_LIMIT_EXCEEDED',
    message: `Sliding window effective count ${effectiveProjected.toDecimalPlaces(4).toString()} exceeds limit ${rule.limit}; retry after ${retryAfterSeconds}s.`,
    timestamp: evaluatedIso,
    metadata: {
      retryAfterSeconds,
      remaining: remainingInt,
    },
  });

  return {
    allowed: false,
    limit: rule.limit,
    remaining: remainingInt,
    resetAtMs,
    resetAfterSeconds,
    retryAfterSeconds,
    nextPartitionState: {
      algorithm: 'SLIDING_WINDOW_COUNTER',
      currentWindowStartMs,
      currentCount: currentCount.toFixed(),
      previousCount: previousCount.toFixed(),
    },
    auditEntries,
  };
}

const STRATEGY_REGISTRY: Readonly<Record<RateLimitAlgorithm, AlgorithmStrategy>> =
  {
    TOKEN_BUCKET: evaluateTokenBucket,
    FIXED_WINDOW: evaluateFixedWindow,
    SLIDING_WINDOW_COUNTER: evaluateSlidingWindowCounter,
  };

export class QuotaEvaluator {
  public evaluate(
    rule: QuotaRule,
    previousState: PartitionRateLimitState | undefined,
    nowMs: number,
    weight: number,
  ): EvaluationOutcome {
    validateRule(rule);
    const strategy = STRATEGY_REGISTRY[rule.algorithm];
    if (!strategy) {
      throw new DomainValidationError(
        'UNSUPPORTED_ALGORITHM',
        `Unsupported rate-limit algorithm: ${String(rule.algorithm)}.`,
        'algorithm',
      );
    }
    if (previousState && previousState.algorithm !== rule.algorithm) {
      const migrated = migrateState(previousState, rule, nowMs);
      const outcome = strategy(rule, migrated.state, nowMs, weight);
      return {
        ...outcome,
        auditEntries: [migrated.audit, ...outcome.auditEntries],
      };
    }
    return strategy(rule, previousState, nowMs, weight);
  }
}

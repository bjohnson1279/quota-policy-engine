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
        tokens: nextTokens.toString(),
        lastRefillMs: Math.max(lastRefillMs, nowMs),
      },
      auditEntries,
    };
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
      tokens: available.toString(),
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
  const currentWindowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const resetAtMs = currentWindowStartMs + windowMs;
  const resetAfterSeconds = Math.max(
    1,
    Math.ceil((resetAtMs - nowMs) / 1000),
  );
  const limitDec = new Decimal(rule.limit);
  const weightDec = new Decimal(weight);
  const evaluatedIso = formatUtcIsoTimestamp(nowMs);

  const prior: FixedWindowState | undefined =
    previousState?.algorithm === 'FIXED_WINDOW' ? previousState : undefined;

  const sameWindow =
    prior !== undefined && prior.windowStartMs === currentWindowStartMs;
  const currentCount = sameWindow ? new Decimal(prior.count) : ZERO;
  const projectedCount = currentCount.plus(weightDec);

  const auditEntries: AuditEntry[] = [
    {
      step: 'FIXED_WINDOW_EVALUATION',
      code: sameWindow ? 'WINDOW_CONTINUED' : 'WINDOW_ROTATED',
      message: sameWindow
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
        count: projectedCount.toString(),
      },
      auditEntries,
    };
  }

  const remainingInt = Math.max(
    0,
    limitDec.minus(currentCount).floor().toNumber(),
  );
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
      count: currentCount.toString(),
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
        currentCount: nextCurrent.toString(),
        previousCount: previousCount.toString(),
      },
      auditEntries,
    };
  }

  // Compute exact Retry-After using linear decay of previousCount (and currentCount across boundary if needed)
  let retryAfterSeconds: number;
  if (weightDec.gt(limitDec)) {
    retryAfterSeconds = rule.windowSeconds;
  } else if (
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
      currentCount: currentCount.toString(),
      previousCount: previousCount.toString(),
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
    return strategy(rule, previousState, nowMs, weight);
  }
}

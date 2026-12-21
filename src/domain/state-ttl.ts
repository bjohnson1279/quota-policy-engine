import type { QuotaRule } from './types.js';

/** Slack added on top of the reset horizon so clock skew between instances never drops live state. */
const IDLE_TTL_SLACK_MS = 1000;

/**
 * How long a partition's state can sit untouched before it is indistinguishable from
 * no state at all. A store may expire idle partitions after this long without changing
 * any future decision:
 *
 * - TOKEN_BUCKET: the time an empty bucket takes to refill to burstCapacity.
 * - FIXED_WINDOW: one window; after it the count resets.
 * - SLIDING_WINDOW_COUNTER: two windows; after them both counts have aged out.
 */
export function idleStateTtlMs(rule: QuotaRule): number {
  const windowMs = rule.windowSeconds * 1000;
  let horizonMs: number;
  switch (rule.algorithm) {
    case 'TOKEN_BUCKET': {
      const rate =
        rule.refillRatePerSecond !== undefined
          ? Number(rule.refillRatePerSecond)
          : rule.limit / rule.windowSeconds;
      horizonMs = (rule.burstCapacity / rate) * 1000;
      break;
    }
    case 'FIXED_WINDOW':
      horizonMs = windowMs;
      break;
    case 'SLIDING_WINDOW_COUNTER':
      horizonMs = 2 * windowMs;
      break;
  }
  return Math.ceil(horizonMs) + IDLE_TTL_SLACK_MS;
}

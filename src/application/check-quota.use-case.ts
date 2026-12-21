import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  DEFAULT_POLICY_CONFIG,
  QuotaPolicyEngine,
  formatUtcIsoTimestamp,
  idleStateTtlMs,
} from '../domain/index.js';
import type {
  QuotaDecision,
  QuotaPolicyConfig,
  QuotaRequest,
  RateLimitStateSnapshot,
} from '../domain/index.js';
import type { QuotaStateStore } from './ports/index.js';
import {
  QuotaPolicyInputSchema,
  QuotaRequestSchema,
  resolvePolicyInput,
} from './schemas.js';

/** A live check: the server supplies the time and the state, so the caller sends neither. */
export const CheckQuotaInputSchema = z.object({
  request: QuotaRequestSchema.omit({ timestamp: true }),
  policy: QuotaPolicyInputSchema.optional(),
});

export type CheckQuotaInput = z.infer<typeof CheckQuotaInputSchema>;

export const DEFAULT_MAX_CAS_ATTEMPTS = 8;

/** Raised when another writer kept winning the compare-and-swap for a partition. */
export class QuotaStateConflictError extends Error {
  public readonly partitionKey: string;
  public readonly attempts: number;

  constructor(partitionKey: string, attempts: number) {
    super(
      `Gave up after ${attempts} conflicting writes to the quota state for "${partitionKey}".`,
    );
    this.name = 'QuotaStateConflictError';
    this.partitionKey = partitionKey;
    this.attempts = attempts;
  }
}

/** Serializes work per key inside one process, so local callers queue instead of racing. */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  public async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}

export interface CheckQuotaUseCaseOptions {
  readonly store: QuotaStateStore;
  readonly basePolicy?: QuotaPolicyConfig;
  readonly engine?: QuotaPolicyEngine;
  /** Epoch milliseconds. Defaults to Date.now. */
  readonly clock?: () => number;
  readonly maxAttempts?: number;
}

/**
 * Evaluates one request against server-owned state.
 *
 * Within a process, requests for the same partition queue on a mutex. Across
 * processes sharing a store, each attempt reads the partition, evaluates, and writes
 * back with compare-and-swap; a lost race re-reads and re-evaluates, so no two
 * requests are ever granted the same tokens.
 */
export class CheckQuotaUseCase {
  private readonly store: QuotaStateStore;
  private readonly basePolicy: QuotaPolicyConfig;
  private readonly engine: QuotaPolicyEngine;
  private readonly clock: () => number;
  private readonly maxAttempts: number;
  private readonly locks = new KeyedMutex();

  constructor(options: CheckQuotaUseCaseOptions) {
    this.store = options.store;
    this.basePolicy = options.basePolicy ?? DEFAULT_POLICY_CONFIG;
    this.engine = options.engine ?? new QuotaPolicyEngine();
    this.clock = options.clock ?? Date.now;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_CAS_ATTEMPTS;
  }

  public async execute(rawInput: CheckQuotaInput): Promise<QuotaDecision> {
    const parsed = CheckQuotaInputSchema.parse(rawInput);
    const policy = resolvePolicyInput(parsed.policy, this.basePolicy);
    const stamp = (): QuotaRequest => ({
      ...parsed.request,
      timestamp: formatUtcIsoTimestamp(this.clock()),
    });
    const { rule, partitionKey } = this.engine.resolveRule(stamp(), policy);
    const ttlMs = idleStateTtlMs(rule);

    return this.locks.run(partitionKey, async () => {
      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        const stored = await this.store.get(partitionKey);
        const snapshot: RateLimitStateSnapshot = {
          partitions: stored ? { [partitionKey]: stored.state } : {},
        };
        const decision = this.engine.evaluate(stamp(), policy, snapshot);

        // A denial consumes nothing, so there is nothing to write: the decision
        // already reflects a consistent read.
        if (!decision.allowed) {
          return decision;
        }

        const next = decision.nextState.partitions[partitionKey]!;
        const written = await this.store.compareAndSet(
          partitionKey,
          stored?.version ?? null,
          next,
          ttlMs,
        );
        if (written !== null) {
          return decision;
        }
        if (attempt < this.maxAttempts) {
          await sleep(Math.floor(Math.random() * 2 * attempt));
        }
      }
      throw new QuotaStateConflictError(partitionKey, this.maxAttempts);
    });
  }
}

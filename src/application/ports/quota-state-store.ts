import type { PartitionRateLimitState } from '../../domain/index.js';

export interface StoredPartitionState {
  readonly state: PartitionRateLimitState;
  /** Opaque, monotonically increasing per key. Pass it back to compareAndSet. */
  readonly version: number;
}

/**
 * Server-owned rate-limit state, one entry per partition key.
 *
 * Implementations must make compareAndSet atomic: two writers that read the same
 * version can never both succeed. That is what keeps two concurrent requests from
 * spending the same tokens, across processes as well as within one.
 */
export interface QuotaStateStore {
  /** The live state for a key, or null when it is absent or has expired. */
  get(key: string): Promise<StoredPartitionState | null>;

  /**
   * Writes `next` only if the key's current version is still `expectedVersion`
   * (null: the key must be absent or expired). On success the key expires after
   * `ttlMs` of idleness and the new version is returned; on conflict returns null
   * and writes nothing.
   */
  compareAndSet(
    key: string,
    expectedVersion: number | null,
    next: PartitionRateLimitState,
    ttlMs: number,
  ): Promise<number | null>;

  /** Releases connections or timers. Safe to call more than once. */
  close(): Promise<void>;
}

import type {
  QuotaStateStore,
  StoredPartitionState,
} from '../../application/index.js';
import type { PartitionRateLimitState } from '../../domain/index.js';

interface Entry {
  readonly state: PartitionRateLimitState;
  readonly version: number;
  readonly expiresAtMs: number;
}

export interface InMemoryQuotaStateStoreOptions {
  /** Epoch milliseconds. Defaults to Date.now. */
  readonly clock?: () => number;
  /** How often, at most, a write also sweeps out expired entries. Default 60s. */
  readonly sweepIntervalMs?: number;
}

/**
 * Single-process store. Correct for one server instance; with several instances
 * each keeps its own state, so use a shared store (Redis) there.
 *
 * Reads and compare-and-set run synchronously inside one tick, so they are atomic.
 * Expired entries are hidden on read and swept out during writes.
 */
export class InMemoryQuotaStateStore implements QuotaStateStore {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly sweepIntervalMs: number;
  private lastSweepMs: number;
  private nextVersion = 1;

  constructor(options: InMemoryQuotaStateStoreOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    this.lastSweepMs = this.clock();
  }

  public get size(): number {
    return this.entries.size;
  }

  private live(key: string, nowMs: number): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  public async get(key: string): Promise<StoredPartitionState | null> {
    const entry = this.live(key, this.clock());
    return entry ? { state: entry.state, version: entry.version } : null;
  }

  public async compareAndSet(
    key: string,
    expectedVersion: number | null,
    next: PartitionRateLimitState,
    ttlMs: number,
  ): Promise<number | null> {
    const nowMs = this.clock();
    const current = this.live(key, nowMs);
    if ((current?.version ?? null) !== expectedVersion) {
      return null;
    }
    const version = this.nextVersion++;
    this.entries.set(key, { state: next, version, expiresAtMs: nowMs + ttlMs });
    this.maybeSweep(nowMs);
    return version;
  }

  /** Drops every expired entry. Runs on its own during writes; exposed for tests. */
  public sweep(nowMs = this.clock()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.entries.delete(key);
      }
    }
    this.lastSweepMs = nowMs;
  }

  private maybeSweep(nowMs: number): void {
    if (nowMs - this.lastSweepMs >= this.sweepIntervalMs) {
      this.sweep(nowMs);
    }
  }

  public async close(): Promise<void> {
    this.entries.clear();
  }
}

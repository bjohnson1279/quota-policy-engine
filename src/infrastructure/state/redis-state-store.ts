import { Redis } from 'ioredis';
import type { RedisOptions } from 'ioredis';
import type {
  QuotaStateStore,
  StoredPartitionState,
} from '../../application/index.js';
import { PartitionRateLimitStateSchema } from '../../application/index.js';
import type { PartitionRateLimitState } from '../../domain/index.js';

/**
 * Each partition is a hash { v: version, s: JSON state }. The script compares the
 * version and writes in one step, which Redis runs atomically.
 *
 * KEYS[1] key; ARGV[1] expected version ("" = absent); ARGV[2] JSON state; ARGV[3] TTL ms.
 * Returns the new version, or 0 on conflict.
 */
const COMPARE_AND_SET_SCRIPT = `
local current = redis.call('HGET', KEYS[1], 'v')
if (current or '') ~= ARGV[1] then
  return 0
end
local nextVersion = (tonumber(current) or 0) + 1
redis.call('HSET', KEYS[1], 'v', nextVersion, 's', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return nextVersion
`;

type CasClient = Redis & {
  qpeCompareAndSet(
    key: string,
    expectedVersion: string,
    state: string,
    ttlMs: string,
  ): Promise<number>;
};

export interface RedisQuotaStateStoreOptions {
  /** redis:// or rediss:// URL. Ignored when `client` is given. */
  readonly url?: string;
  /** An existing client. The store then leaves closing it to the caller. */
  readonly client?: Redis;
  /** Prefix for every key. Default "qpe:state:". */
  readonly keyPrefix?: string;
  readonly redisOptions?: RedisOptions;
}

/** Shared store for several server instances, backed by Redis. */
export class RedisQuotaStateStore implements QuotaStateStore {
  private readonly client: CasClient;
  private readonly ownsClient: boolean;
  private readonly keyPrefix: string;
  private closed = false;

  constructor(options: RedisQuotaStateStoreOptions) {
    if (!options.client && !options.url) {
      throw new Error('RedisQuotaStateStore needs a url or a client.');
    }
    const client =
      options.client ??
      new Redis(options.url!, {
        maxRetriesPerRequest: 2,
        ...options.redisOptions,
      });
    client.defineCommand('qpeCompareAndSet', {
      numberOfKeys: 1,
      lua: COMPARE_AND_SET_SCRIPT,
    });
    this.client = client as CasClient;
    this.ownsClient = options.client === undefined;
    this.keyPrefix = options.keyPrefix ?? 'qpe:state:';
  }

  private redisKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  public async get(key: string): Promise<StoredPartitionState | null> {
    const [version, json] = await this.client.hmget(this.redisKey(key), 'v', 's');
    if (version == null || json == null) {
      return null;
    }
    return {
      version: Number(version),
      state: PartitionRateLimitStateSchema.parse(JSON.parse(json)),
    };
  }

  public async compareAndSet(
    key: string,
    expectedVersion: number | null,
    next: PartitionRateLimitState,
    ttlMs: number,
  ): Promise<number | null> {
    const version = await this.client.qpeCompareAndSet(
      this.redisKey(key),
      expectedVersion === null ? '' : String(expectedVersion),
      JSON.stringify(next),
      String(Math.max(1, Math.ceil(ttlMs))),
    );
    return version === 0 ? null : version;
  }

  public async close(): Promise<void> {
    if (this.closed || !this.ownsClient) {
      return;
    }
    this.closed = true;
    await this.client.quit();
  }
}

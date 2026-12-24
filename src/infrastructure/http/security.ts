import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  QuotaPolicyConfigSchema,
  QuotaTierSchema,
} from '../../application/index.js';
import { DEFAULT_POLICY_CONFIG } from '../../domain/index.js';
import type { QuotaPolicyConfig, QuotaTier } from '../../domain/index.js';
import { buildProblemDetails } from './problem-details.js';
import type { ProblemDetails } from './problem-details.js';

export const DEFAULT_MAX_BATCH_SIZE = 1000;
const HARD_MAX_BATCH_SIZE = 100_000;

export const ApiKeyConfigSchema = z.object({
  /** Stable, non-secret identifier used in logs and audit trails. */
  id: z.string().min(1),
  /** Lowercase hex SHA-256 of the raw API key. The raw key is never stored. */
  keySha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/, 'keySha256 must be a lowercase hex SHA-256 digest'),
  /** When set, the key may only evaluate requests for this tenant. */
  tenantId: z.string().min(1).optional(),
  /**
   * Allows the caller to send a `policy` patch, a `baselinePolicy`, per-request
   * `override` objects, or an `initialState` to the simulation endpoints (/batch and
   * /replay-diff). Never applies to /check, which always runs the server policy.
   */
  allowPolicyOverrides: z.boolean().optional(),
});

export const StateStoreConfigSchema = z.discriminatedUnion('driver', [
  /** Per-process state. Fine for one instance; each instance keeps its own counts. */
  z.object({ driver: z.literal('memory') }),
  /** Shared state in Redis. The URL comes from the REDIS_URL environment variable. */
  z.object({
    driver: z.literal('redis'),
    keyPrefix: z.string().min(1).optional(),
  }),
]);

export const HttpServerConfigSchema = z
  .object({
    /** Server-owned policy. Defaults to the built-in tier presets. */
    policy: QuotaPolicyConfigSchema.optional(),
    /** Server-owned tenant → tier assignments. A request claiming another tier is refused. */
    tenantTiers: z.record(z.string().min(1), QuotaTierSchema).optional(),
    apiKeys: z.array(ApiKeyConfigSchema),
    /** Maximum number of requests accepted by /batch and /replay-diff. */
    maxBatchSize: z.number().int().positive().max(HARD_MAX_BATCH_SIZE).optional(),
    /** Where /v1/quotas/check keeps rate-limit state. Defaults to memory. */
    stateStore: StateStoreConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    cfg.apiKeys.forEach((key, i) => {
      if (ids.has(key.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['apiKeys', i, 'id'],
          message: `duplicate api key id "${key.id}"`,
        });
      }
      if (hashes.has(key.keySha256)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['apiKeys', i, 'keySha256'],
          message: 'duplicate api key hash',
        });
      }
      ids.add(key.id);
      hashes.add(key.keySha256);
    });

    const { tiers } = cfg.policy ?? DEFAULT_POLICY_CONFIG;
    for (const [tenantId, tier] of Object.entries(cfg.tenantTiers ?? {})) {
      if (!Object.hasOwn(tiers, tier)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tenantTiers', tenantId],
          message: `tenant "${tenantId}" is assigned tier "${tier}", which the policy does not define`,
        });
      }
    }
  });

export type ApiKeyConfig = z.infer<typeof ApiKeyConfigSchema>;
export type StateStoreConfig = z.infer<typeof StateStoreConfigSchema>;
export type HttpServerConfig = z.input<typeof HttpServerConfigSchema>;

export interface ResolvedHttpServerConfig {
  readonly policy: QuotaPolicyConfig | undefined;
  readonly tenantTiers: Readonly<Record<string, QuotaTier>>;
  readonly apiKeys: readonly ApiKeyConfig[];
  readonly maxBatchSize: number;
  readonly stateStore: StateStoreConfig;
}

export function resolveHttpServerConfig(
  raw: HttpServerConfig | undefined,
): ResolvedHttpServerConfig {
  const parsed = HttpServerConfigSchema.parse(raw ?? { apiKeys: [] });
  return {
    policy: parsed.policy,
    tenantTiers: parsed.tenantTiers ?? {},
    apiKeys: parsed.apiKeys,
    maxBatchSize: parsed.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
    stateStore: parsed.stateStore ?? { driver: 'memory' },
  };
}

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export interface Principal {
  readonly keyId: string;
  readonly tenantId: string | undefined;
  readonly allowPolicyOverrides: boolean;
}

/** Reads `Authorization: Bearer <key>` or `X-Api-Key: <key>`. */
export function extractApiKey(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): string | undefined {
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (match) {
      return match[1];
    }
  }
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    return apiKey;
  }
  return undefined;
}

/**
 * Compares the presented key's digest against every configured digest with a
 * constant-time comparison, and does not stop at the first match.
 */
export function authenticate(
  rawKey: string | undefined,
  apiKeys: readonly ApiKeyConfig[],
): Principal | null {
  if (rawKey === undefined) {
    return null;
  }
  const presented = Buffer.from(hashApiKey(rawKey), 'hex');
  let found: ApiKeyConfig | null = null;
  for (const key of apiKeys) {
    const candidate = Buffer.from(key.keySha256, 'hex');
    if (timingSafeEqual(presented, candidate) && found === null) {
      found = key;
    }
  }
  if (!found) {
    return null;
  }
  return {
    keyId: found.id,
    tenantId: found.tenantId,
    allowPolicyOverrides: found.allowPolicyOverrides === true,
  };
}

export type QuotaEndpoint = 'check' | 'batch' | 'replay-diff';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function forbidden(instance: string, detail: string, path: string): ProblemDetails {
  return buildProblemDetails(403, 'Forbidden', detail, instance, 'forbidden', [
    { path, code: 'forbidden', message: detail },
  ]);
}

/**
 * Enforces the trust boundary on a quota request body before it reaches the use cases.
 * Shape problems are left to schema validation; this only refuses what the caller is
 * not allowed to ask for. Returns null when the body may proceed.
 */
export function authorizeQuotaBody(
  endpoint: QuotaEndpoint,
  body: unknown,
  principal: Principal,
  config: ResolvedHttpServerConfig,
  instance: string,
): ProblemDetails | null {
  if (!isObject(body)) {
    return null;
  }

  let requests: unknown[] = [];
  let requestsPath = 'requests';
  if (endpoint === 'check') {
    requests = [body.request];
    requestsPath = 'request';
  } else if (Array.isArray(body.requests)) {
    requests = body.requests;
  }

  if (endpoint !== 'check' && requests.length > config.maxBatchSize) {
    return buildProblemDetails(
      413,
      'Batch Too Large',
      `requests holds ${requests.length} entries; the limit is ${config.maxBatchSize}.`,
      instance,
      'batch-too-large',
      [
        {
          path: 'requests',
          code: 'too_big',
          message: `at most ${config.maxBatchSize} requests per call`,
        },
      ],
    );
  }

  // /check runs against server-owned state at server time; the caller may send neither.
  if (endpoint === 'check') {
    if (body.state !== undefined) {
      return forbidden(
        instance,
        'Rate-limit state is server-owned; send the request without state.',
        'state',
      );
    }
    if (isObject(body.request) && body.request.timestamp !== undefined) {
      return forbidden(
        instance,
        'The server stamps live checks with its own clock; send the request without timestamp.',
        'request.timestamp',
      );
    }
  } else if (
    !principal.allowPolicyOverrides &&
    body.initialState !== undefined
  ) {
    return forbidden(
      instance,
      'initialState is only accepted from keys with allowPolicyOverrides.',
      'initialState',
    );
  }

  // Live checks always run under the server policy. Policy patches and inline
  // overrides are a simulation feature, even for allowPolicyOverrides keys.
  const liveCheck = endpoint === 'check';
  const mayOverride = principal.allowPolicyOverrides && !liveCheck;

  if (!mayOverride) {
    const policyField =
      endpoint === 'replay-diff' ? 'baselinePolicy' : 'policy';
    if (body[policyField] !== undefined) {
      return forbidden(
        instance,
        liveCheck
          ? 'policy is server-owned on live checks; use /batch or /replay-diff to simulate a policy.'
          : `${policyField} is server-owned; this API key may not supply it.`,
        policyField,
      );
    }
  }

  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    if (!isObject(req)) {
      continue;
    }
    const at = endpoint === 'check' ? requestsPath : `${requestsPath}.${i}`;

    if (!mayOverride && req.override !== undefined) {
      return forbidden(
        instance,
        liveCheck
          ? 'Inline overrides are not accepted on live checks; use /batch or /replay-diff to simulate one.'
          : 'Inline overrides are disabled for this API key.',
        `${at}.override`,
      );
    }

    if (
      principal.tenantId !== undefined &&
      req.tenantId !== principal.tenantId
    ) {
      return forbidden(
        instance,
        'This API key may not evaluate quotas for that tenant.',
        `${at}.tenantId`,
      );
    }

    if (typeof req.tenantId === 'string') {
      const assigned = Object.prototype.hasOwnProperty.call(
        config.tenantTiers,
        req.tenantId,
      )
        ? config.tenantTiers[req.tenantId]
        : undefined;
      if (assigned !== undefined && req.tier !== assigned) {
        return forbidden(
          instance,
          `Tenant is assigned tier ${assigned}; the request claimed ${String(req.tier)}.`,
          `${at}.tier`,
        );
      }
    }
  }

  return null;
}

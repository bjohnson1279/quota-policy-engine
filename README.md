# quota-policy-engine

Pure, deterministic, clock-injected rate-limiting and quota policy engine built with TypeScript, Domain-Driven Design (DDD), and strict Test-Driven Development (TDD).

## Architecture

- **`src/domain/`**: Pure domain model with zero I/O, timer, HTTP, or database imports.
  - Value objects & types: `QuotaPolicyConfig`, `RateLimitStateSnapshot`, `QuotaRequest`, `QuotaDecision`, `AuditEntry`.
  - Evaluators: `QuotaEvaluator` using data-driven strategy dispatch for `TOKEN_BUCKET`, `FIXED_WINDOW`, and `SLIDING_WINDOW_COUNTER` with `decimal.js` precision.
  - Engine: `QuotaPolicyEngine` (`evaluate`, `evaluateSequence`, `replayDiff`, canonical SHA-256 `policyDigest`).
- **`src/application/`**: Zod-validated use cases (`EvaluateQuotaUseCase`, `ReplayQuotaDiffUseCase`, and the stateful `CheckQuotaUseCase`) and the `QuotaStateStore` port.
- **`src/infrastructure/state/`**: `InMemoryQuotaStateStore` and `RedisQuotaStateStore`, both with atomic compare-and-swap and idle expiry.
- **`src/index.ts`**: In-process library exports (`evaluateQuota`, `evaluateQuotaSequence`, `replayQuotaDiff`, `listQuotaTiers`, schemas, and types).
- **`src/infrastructure/http/`**: Fastify + Zod + OpenAPI Swagger UI (`/docs`) with RFC 7807 `application/problem+json` errors and `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` headers.
- **`src/infrastructure/mcp/`**: Read-only MCP `stdio` server exposing `list_quota_tiers`, `simulate_rate_limit_trace`, and `diff_quota_policies`.

## Quick Start

```bash
npm install
npm run typecheck
npm test
npm run build
```

## Library Usage

```ts
import { evaluateQuota, replayQuotaDiff } from 'quota-policy-engine';

const decision = evaluateQuota({
  request: {
    tenantId: 'acme',
    route: 'POST /v1/jobs',
    tier: 'FREE',
    timestamp: '2026-04-01T00:00:00.000Z',
    weight: 2,
  },
});

console.log(decision.statusCode, decision.remaining, decision.policyDigest);
```

## HTTP Endpoints

- `GET /health`
- `GET /tiers`
- `GET /docs` (Swagger UI) & `GET /docs/json` (OpenAPI 3.1 spec)
- `POST /v1/quotas/check`
- `POST /v1/quotas/batch`
- `POST /v1/quotas/replay-diff`

### Security model

The three `/v1/quotas/*` routes require an API key (`Authorization: Bearer <key>` or `X-Api-Key: <key>`); `/health`, `/tiers` and `/docs` stay open. With no keys configured every `/v1` route answers `401`.

Policy is server-owned. `/check` always runs the policy in the config file and refuses (`403`) a `policy` patch or a per-request `override` from every key. On the simulation endpoints, `/batch` and `/replay-diff`, a key with `allowPolicyOverrides: true` may send a `policy` patch, a replay `baselinePolicy`, per-request `override`s and an `initialState`; other keys get `403`. `candidatePolicy` on `/replay-diff` is always allowed, since that route only projects what a candidate would do.

A key may be bound to one `tenantId`; it is then refused for any other tenant. `tenantTiers` assigns tenants to tiers on the server; a request claiming a different tier for a listed tenant is refused.

`/batch` and `/replay-diff` accept at most `maxBatchSize` requests (default 1000) and answer `413` above that.

Each decision in a batch or replay result carries `nextPartitionState`, the state of the one partition it touched, rather than a full `nextState` snapshot. For a batch, the complete snapshot after the last request is `finalState`. A single `evaluateQuota` call still returns `nextState`.

### Server-owned state

`/v1/quotas/check` is the live endpoint. The server keeps each partition's state (`tenantId::route`) in its state store and stamps the check with its own clock, so a caller cannot reset or rewind its own limit. A `/check` body that carries `state`, or a `request.timestamp`, is refused with `403` whatever the key, and the response no longer includes `nextState`.

Each check reads the partition, evaluates it, and writes it back with compare-and-swap. If another instance wrote in between, the check re-reads and evaluates again, so two concurrent requests can never spend the same tokens. Within one instance, checks on the same partition also queue behind each other. After repeated lost races (8 by default) the server answers `503` with `Retry-After: 1`. A denied check writes nothing.

Idle partitions expire once they would have fully reset: the full refill time for a token bucket, one window for a fixed window, two windows for a sliding window, plus one second. Expiring them never changes a decision.

Two stores ship:

- `memory` (default): per process, lost on restart. Correct for a single instance only.
- `redis`: shared by every instance. Set `"stateStore": { "driver": "redis", "keyPrefix": "qpe:state:" }` and put the URL in `REDIS_URL`. Each partition is a Redis hash, and the compare-and-swap is one Lua script.

`/batch` and `/replay-diff` remain stateless simulations: they never read or write the store, they still take caller timestamps, and their decisions consume no live quota. Only a key with `allowPolicyOverrides` may seed them with `initialState`.

To use another backend, implement `QuotaStateStore` (`get`, `compareAndSet`, `close`) and pass it to `buildHttpServer({ stateStore })`.

Start the server with `QPE_CONFIG_FILE` pointing at a JSON file:

```json
{
  "policy": {
    "policyId": "prod",
    "version": "1",
    "tiers": {
      "FREE": { "algorithm": "TOKEN_BUCKET", "limit": 10, "windowSeconds": 60, "burstCapacity": 5 },
      "GOLD": { "algorithm": "TOKEN_BUCKET", "limit": 300, "windowSeconds": 60, "burstCapacity": 50 }
    }
  },
  "tenantTiers": { "acme": "FREE", "bigco": "GOLD" },
  "maxBatchSize": 1000,
  "stateStore": { "driver": "redis" },
  "apiKeys": [
    { "id": "edge-gateway", "keySha256": "<sha256 hex of the key>" },
    { "id": "acme-direct", "keySha256": "<sha256 hex>", "tenantId": "acme" },
    { "id": "policy-ops", "keySha256": "<sha256 hex>", "allowPolicyOverrides": true }
  ]
}
```

`policy` is optional and defaults to the built-in tier presets.

### Defining tiers

The keys of `policy.tiers` are the tiers that exist; add, rename or drop them without a code change. The list is complete as written: the built-in `FREE`, `PRO` and `ENTERPRISE` are not added to it, so include them if callers still use them. Names are case-sensitive, 1-64 letters, digits, `.`, `_` or `-`, starting with a letter or digit.

- A request for a tier the policy does not define gets `400` with code `UNKNOWN_TIER`.
- The server refuses to start if `tenantTiers` names a tier the policy does not define.
- `GET /tiers` lists the configured tiers and their limits. It needs no API key, so keep confidential names out of tier names.

A policy patch (`policy`, `baselinePolicy` or `candidatePolicy` in a request, and the library's `policy`) merges by tier name instead. It can adjust some fields of an existing tier or add a tier with a complete rule, but it cannot remove one. A partial rule for a tier that does not exist gets `400` with code `INCOMPLETE_TIER_RULE`.

Only key hashes are stored; to hash a key:

```bash
node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" "$API_KEY"
```

The in-process library (`evaluateQuota` and friends) and the read-only MCP server are unchanged: they run inside a trusted process and still accept a caller-supplied policy.

## MCP Server (`stdio`)

```bash
npm run build
npm run start:mcp
```

See [POLICY_NOTES.md](./POLICY_NOTES.md) for tier preset modeling assumptions.

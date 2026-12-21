# quota-policy-engine

Pure, deterministic, clock-injected rate-limiting and quota policy engine built with TypeScript, Domain-Driven Design (DDD), and strict Test-Driven Development (TDD).

## Architecture

- **`src/domain/`**: Pure domain model with zero I/O, timer, HTTP, or database imports.
  - Value objects & types: `QuotaPolicyConfig`, `RateLimitStateSnapshot`, `QuotaRequest`, `QuotaDecision`, `AuditEntry`.
  - Evaluators: `QuotaEvaluator` using data-driven strategy dispatch for `TOKEN_BUCKET`, `FIXED_WINDOW`, and `SLIDING_WINDOW_COUNTER` with `decimal.js` precision.
  - Engine: `QuotaPolicyEngine` (`evaluate`, `evaluateSequence`, `replayDiff`, canonical SHA-256 `policyDigest`).
- **`src/application/`**: Zod-validated use cases (`EvaluateQuotaUseCase`, `ReplayQuotaDiffUseCase`).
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

Policy is server-owned. The server evaluates against the policy in its config file, and by default refuses (`403`) a request that brings its own `policy`, a replay `baselinePolicy`, or a per-request `override`. Only a key with `allowPolicyOverrides: true` may send those. `candidatePolicy` on `/replay-diff` is always allowed, since that route only projects what a candidate would do.

A key may be bound to one `tenantId`; it is then refused for any other tenant. `tenantTiers` assigns tenants to tiers on the server; a request claiming a different tier for a listed tenant is refused.

`/batch` and `/replay-diff` accept at most `maxBatchSize` requests (default 1000) and answer `413` above that.

Rate-limit state is still passed in by the caller, so a caller can reset its own state by sending an empty snapshot. A server-side state store is planned and will close that gap.

Start the server with `QPE_CONFIG_FILE` pointing at a JSON file:

```json
{
  "policy": { "policyId": "prod", "version": "1", "tiers": { "FREE": { "...": "..." }, "PRO": {}, "ENTERPRISE": {} } },
  "tenantTiers": { "acme": "FREE", "bigco": "ENTERPRISE" },
  "maxBatchSize": 1000,
  "apiKeys": [
    { "id": "edge-gateway", "keySha256": "<sha256 hex of the key>" },
    { "id": "acme-direct", "keySha256": "<sha256 hex>", "tenantId": "acme" },
    { "id": "policy-ops", "keySha256": "<sha256 hex>", "allowPolicyOverrides": true }
  ]
}
```

`policy` is optional and defaults to the built-in tier presets. Only key hashes are stored; to hash a key:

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

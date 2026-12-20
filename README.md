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

## MCP Server (`stdio`)

```bash
npm run build
npm run start:mcp
```

See [POLICY_NOTES.md](./POLICY_NOTES.md) for tier preset modeling assumptions.

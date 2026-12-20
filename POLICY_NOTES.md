# Policy Notes & Modeling Assumptions

## Illustrative Tier Presets

The built-in `FREE`, `PRO`, and `ENTERPRISE` tier presets in `src/domain/presets.ts` are **illustrative engineering models** intended for deterministic testing, capacity simulation, and reference architecture demonstrations—not production SLA commitments or commercial pricing schedules.

| Tier | Algorithm | Limit | Window | Burst Capacity | Effective Refill Rate |
| --- | --- | ---: | ---: | ---: | ---: |
| `FREE` | `TOKEN_BUCKET` | 10 | 60s | 5 | `1/6` tokens/sec (1 token every 6s) |
| `PRO` | `TOKEN_BUCKET` | 60 | 60s | 20 | `1` token/sec |
| `ENTERPRISE` | `TOKEN_BUCKET` | 600 | 60s | 100 | `10` tokens/sec |

## Design & Arithmetic Guarantees

- **Clock Injection & Timezone Strictness**: Every evaluation requires an explicit UTC ISO-8601 timestamp with a timezone offset (`Z` or `±HH:MM`). Offset-less timestamps (e.g., `2026-01-01T00:00:00`) are rejected to prevent ambiguous local-time drift.
- **Exact Fractional Arithmetic**: Fractional refill rates (such as `FREE`'s `10 / 60` tokens/sec) and sliding-window overlap weights are computed with `decimal.js` rather than IEEE-754 floating-point math to avoid boundary rounding errors.
- **Override Precedence**: Policy rules resolve deterministically in the following order (later overrides win):
  1. Base tier rule (`tiers[tier]`)
  2. Route override (`routeOverrides[route]`)
  3. Tenant override (`tenantOverrides[tenantId]`)
  4. Tenant + Route override (`tenantRouteOverrides["${tenantId}::${route}"]`)
  5. Inline request override (`request.override`)
- **Stateless Purity**: `src/domain/` contains zero I/O, timer, HTTP, database, or ambient clock (`Date.now()`) calls. Callers pass immutable `RateLimitStateSnapshot` values in and receive updated snapshots plus deterministic `AuditEntry[]` traces out.

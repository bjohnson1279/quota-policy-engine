# Policy Notes & Modeling Assumptions

## Illustrative Tier Presets

The built-in `FREE`, `PRO`, and `ENTERPRISE` tier presets in `src/domain/presets.ts` are **illustrative engineering models** intended for deterministic testing, capacity simulation, and reference architecture demonstrations—not production SLA commitments or commercial pricing schedules.

| Tier | Algorithm | Limit | Window | Burst Capacity | Effective Refill Rate |
| --- | --- | ---: | ---: | ---: | ---: |
| `FREE` | `TOKEN_BUCKET` | 10 | 60s | 5 | `1/6` tokens/sec (1 token every 6s) |
| `PRO` | `TOKEN_BUCKET` | 60 | 60s | 20 | `1` token/sec |
| `ENTERPRISE` | `TOKEN_BUCKET` | 600 | 60s | 100 | `10` tokens/sec |

These are defaults, not a fixed list: a policy's `tiers` map may define any tier names (see "Defining tiers" in the README).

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
- **Partition Keys**: State is partitioned by `${tenantId}::${route}`. To keep keys unambiguous, a `tenantId` must not contain `::` or end with `:` (rejected with `INVALID_TENANT_ID`). Routes may contain `::`.
- **Late Requests**: A request timestamped before the stored window is charged to the newer stored window (`WINDOW_OUT_OF_ORDER`) rather than rotating the window backwards. Token buckets never refill backwards; sliding windows keep their newer counts.
- **Oversize Requests**: A request whose weight exceeds the rule's capacity (`burstCapacity` for `TOKEN_BUCKET`, `limit` for window algorithms) is denied with `DENIED_COST_EXCEEDS_CAPACITY`, `retryAfterSeconds: null` (no `Retry-After` header), and no change to state, since it can never be admitted under that rule.
- **Algorithm Changes**: When the resolved rule's algorithm differs from the stored partition state, consumed units are carried over into the new algorithm's state (`STATE_MIGRATED` audit entry). Token-bucket usage is measured against the new rule's capacity and ignores elapsed refill, so the carry-over errs toward denying.
- **State Encoding**: Decimal strings in state snapshots are always written in plain notation (e.g. `0.0000001`, never `1e-7`). Exponent notation from older versions is still accepted on input.

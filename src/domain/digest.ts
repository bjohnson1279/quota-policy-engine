import { createHash } from 'node:crypto';
import type { QuotaPolicyConfig } from './types.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function computePolicyDigest(policy: QuotaPolicyConfig): string {
  const canonicalJson = JSON.stringify(canonicalize(policy));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

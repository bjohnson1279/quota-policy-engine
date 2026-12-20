import { DomainValidationError } from './errors.js';

/**
 * Matches strict ISO-8601 timestamps that include an explicit timezone designator
 * (`Z` or `±HH:MM`). Offset-less strings are rejected.
 */
const STRICT_ISO_8601_WITH_OFFSET_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export interface ParsedTimestamp {
  readonly epochMs: number;
  readonly normalizedUtc: string;
}

export function parseUtcIsoTimestamp(
  value: string,
  field = 'timestamp',
): ParsedTimestamp {
  if (typeof value !== 'string') {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `Expected ISO-8601 UTC timestamp string for ${field}.`,
      field,
    );
  }

  const match = STRICT_ISO_8601_WITH_OFFSET_REGEX.exec(value);
  if (!match) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `Timestamp "${value}" must be a valid ISO-8601 string with an explicit timezone offset (Z or ±HH:MM). Offset-less timestamps are rejected.`,
      field,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionalRaw = match[7] ?? '';
  const tzPart = match[8]!;
  const tzSign = match[9];
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `Timestamp "${value}" contains out-of-range calendar or time components.`,
      field,
    );
  }

  // Validate exact calendar date (e.g. rejects 2026-02-30)
  const checkDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `Timestamp "${value}" is not a valid calendar date.`,
      field,
    );
  }

  const milliseconds =
    fractionalRaw.length > 0
      ? Number(fractionalRaw.slice(0, 3).padEnd(3, '0'))
      : 0;

  let epochMs = Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second,
    milliseconds,
  );

  if (tzPart !== 'Z') {
    const offsetMs = (tzHour * 60 + tzMinute) * 60_000;
    epochMs = tzSign === '+' ? epochMs - offsetMs : epochMs + offsetMs;
  }

  return {
    epochMs,
    normalizedUtc: new Date(epochMs).toISOString(),
  };
}

export function formatUtcIsoTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function validateRequestWeight(
  weight: number,
  field = 'weight',
): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
    throw new DomainValidationError(
      'INVALID_WEIGHT',
      `Request weight must be a positive finite number, received ${String(weight)}.`,
      field,
    );
  }
  return weight;
}

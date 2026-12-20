import { describe, expect, it } from 'vitest';
import {
  parseUtcIsoTimestamp,
  validateRequestWeight,
} from '../../src/domain/timestamp.js';
import { DomainValidationError } from '../../src/domain/errors.js';

describe('parseUtcIsoTimestamp', () => {
  it('parses valid UTC Z timestamps and normalizes to ISO-8601 UTC', () => {
    const parsed = parseUtcIsoTimestamp('2026-06-15T12:30:45.123Z');
    expect(parsed.epochMs).toBe(Date.UTC(2026, 5, 15, 12, 30, 45, 123));
    expect(parsed.normalizedUtc).toBe('2026-06-15T12:30:45.123Z');
  });

  it('parses valid timestamps with explicit numeric timezone offsets', () => {
    const parsed = parseUtcIsoTimestamp('2026-06-15T14:30:00+02:00');
    expect(parsed.epochMs).toBe(Date.UTC(2026, 5, 15, 12, 30, 0, 0));
    expect(parsed.normalizedUtc).toBe('2026-06-15T12:30:00.000Z');

    const negative = parseUtcIsoTimestamp('2026-06-15T05:30:00-07:00');
    expect(negative.epochMs).toBe(Date.UTC(2026, 5, 15, 12, 30, 0, 0));
  });

  it('rejects offset-less ISO-8601 timestamps', () => {
    expect(() => parseUtcIsoTimestamp('2026-06-15T12:30:00')).toThrow(
      DomainValidationError,
    );
    expect(() => parseUtcIsoTimestamp('2026-06-15T12:30:00.000')).toThrow(
      DomainValidationError,
    );
  });

  it('rejects date-only, space-separated, and invalid calendar dates', () => {
    expect(() => parseUtcIsoTimestamp('2026-06-15')).toThrow(
      DomainValidationError,
    );
    expect(() => parseUtcIsoTimestamp('2026-06-15 12:30:00Z')).toThrow(
      DomainValidationError,
    );
    expect(() => parseUtcIsoTimestamp('2026-02-30T12:00:00Z')).toThrow(
      DomainValidationError,
    );
    expect(() => parseUtcIsoTimestamp('not-a-timestamp')).toThrow(
      DomainValidationError,
    );
  });
});

describe('validateRequestWeight', () => {
  it('accepts positive finite weights', () => {
    expect(validateRequestWeight(1)).toBe(1);
    expect(validateRequestWeight(5)).toBe(5);
    expect(validateRequestWeight(0.5)).toBe(0.5);
  });

  it('rejects zero, negative, NaN, Infinity, and non-numeric weights', () => {
    expect(() => validateRequestWeight(0)).toThrow(DomainValidationError);
    expect(() => validateRequestWeight(-3)).toThrow(DomainValidationError);
    expect(() => validateRequestWeight(Number.NaN)).toThrow(
      DomainValidationError,
    );
    expect(() => validateRequestWeight(Number.POSITIVE_INFINITY)).toThrow(
      DomainValidationError,
    );
    expect(() =>
      validateRequestWeight('2' as unknown as number),
    ).toThrow(DomainValidationError);
  });
});

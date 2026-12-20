import {
  EvaluateQuotaUseCase,
  ReplayQuotaDiffUseCase,
} from './application/index.js';
import type {
  EvaluateQuotaBatchInput,
  EvaluateQuotaInput,
  ListTiersResult,
  ReplayQuotaDiffInput,
} from './application/index.js';
import type {
  QuotaDecision,
  QuotaReplayDiffResult,
  QuotaSequenceResult,
} from './domain/index.js';

const defaultEvaluateUseCase = new EvaluateQuotaUseCase();
const defaultReplayDiffUseCase = new ReplayQuotaDiffUseCase();

/**
 * Pure in-process helper to evaluate a single quota check request.
 */
export function evaluateQuota(input: EvaluateQuotaInput): QuotaDecision {
  return defaultEvaluateUseCase.execute(input);
}

/**
 * Pure in-process helper to evaluate a sequence of quota requests deterministically.
 */
export function evaluateQuotaSequence(
  input: EvaluateQuotaBatchInput,
): QuotaSequenceResult {
  return defaultEvaluateUseCase.executeBatch(input);
}

/**
 * Pure in-process helper to compare two quota policies over an identical request trace.
 */
export function replayQuotaDiff(
  input: ReplayQuotaDiffInput,
): QuotaReplayDiffResult {
  return defaultReplayDiffUseCase.execute(input);
}

/**
 * Returns the built-in illustrative tier presets and default policy digest.
 */
export function listQuotaTiers(): ListTiersResult {
  return defaultEvaluateUseCase.listTiers();
}

export * from './domain/index.js';
export * from './application/index.js';

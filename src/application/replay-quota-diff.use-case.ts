import {
  DEFAULT_POLICY_CONFIG,
  EMPTY_STATE_SNAPSHOT,
  QuotaPolicyEngine,
} from '../domain/index.js';
import type { QuotaReplayDiffResult } from '../domain/index.js';
import {
  ReplayQuotaDiffInputSchema,
  resolvePolicyInput,
} from './schemas.js';
import type { ReplayQuotaDiffInput } from './schemas.js';

export class ReplayQuotaDiffUseCase {
  private readonly engine: QuotaPolicyEngine;

  constructor(engine = new QuotaPolicyEngine()) {
    this.engine = engine;
  }

  public execute(rawInput: ReplayQuotaDiffInput): QuotaReplayDiffResult {
    const parsed = ReplayQuotaDiffInputSchema.parse(rawInput);
    const baselinePolicy = resolvePolicyInput(
      parsed.baselinePolicy,
      DEFAULT_POLICY_CONFIG,
    );
    const candidatePolicy = resolvePolicyInput(
      parsed.candidatePolicy,
      baselinePolicy,
    );
    const initialState = parsed.initialState ?? EMPTY_STATE_SNAPSHOT;

    return this.engine.replayDiff(
      parsed.requests,
      baselinePolicy,
      candidatePolicy,
      initialState,
    );
  }
}

import {
  DEFAULT_POLICY_CONFIG,
  EMPTY_STATE_SNAPSHOT,
  QuotaPolicyEngine,
} from '../domain/index.js';
import type {
  QuotaPolicyConfig,
  QuotaReplayDiffResult,
} from '../domain/index.js';
import {
  ReplayQuotaDiffInputSchema,
  resolvePolicyInput,
} from './schemas.js';
import type { ReplayQuotaDiffInput } from './schemas.js';

export class ReplayQuotaDiffUseCase {
  private readonly engine: QuotaPolicyEngine;
  private readonly basePolicy: QuotaPolicyConfig;

  constructor(
    engine = new QuotaPolicyEngine(),
    basePolicy: QuotaPolicyConfig = DEFAULT_POLICY_CONFIG,
  ) {
    this.engine = engine;
    this.basePolicy = basePolicy;
  }

  public execute(rawInput: ReplayQuotaDiffInput): QuotaReplayDiffResult {
    const parsed = ReplayQuotaDiffInputSchema.parse(rawInput);
    const baselinePolicy = resolvePolicyInput(
      parsed.baselinePolicy,
      this.basePolicy,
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

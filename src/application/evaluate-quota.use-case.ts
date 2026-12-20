import {
  DEFAULT_POLICY_CONFIG,
  EMPTY_STATE_SNAPSHOT,
  QuotaPolicyEngine,
  TIER_PRESET_LIST,
} from '../domain/index.js';
import type {
  QuotaDecision,
  QuotaSequenceResult,
  TierPreset,
} from '../domain/index.js';
import {
  EvaluateQuotaBatchInputSchema,
  EvaluateQuotaInputSchema,
  resolvePolicyInput,
} from './schemas.js';
import type {
  EvaluateQuotaBatchInput,
  EvaluateQuotaInput,
} from './schemas.js';

export interface ListTiersResult {
  readonly policyId: string;
  readonly version: string;
  readonly policyDigest: string;
  readonly tiers: readonly TierPreset[];
}

export class EvaluateQuotaUseCase {
  private readonly engine: QuotaPolicyEngine;

  constructor(engine = new QuotaPolicyEngine()) {
    this.engine = engine;
  }

  public execute(rawInput: EvaluateQuotaInput): QuotaDecision {
    const parsed = EvaluateQuotaInputSchema.parse(rawInput);
    const policy = resolvePolicyInput(parsed.policy, DEFAULT_POLICY_CONFIG);
    const state = parsed.state ?? EMPTY_STATE_SNAPSHOT;
    return this.engine.evaluate(parsed.request, policy, state);
  }

  public executeBatch(rawInput: EvaluateQuotaBatchInput): QuotaSequenceResult {
    const parsed = EvaluateQuotaBatchInputSchema.parse(rawInput);
    const policy = resolvePolicyInput(parsed.policy, DEFAULT_POLICY_CONFIG);
    const initialState = parsed.initialState ?? EMPTY_STATE_SNAPSHOT;
    return this.engine.evaluateSequence(parsed.requests, policy, initialState);
  }

  public listTiers(): ListTiersResult {
    return {
      policyId: DEFAULT_POLICY_CONFIG.policyId,
      version: DEFAULT_POLICY_CONFIG.version,
      policyDigest: this.engine.computePolicyDigest(DEFAULT_POLICY_CONFIG),
      tiers: TIER_PRESET_LIST,
    };
  }
}

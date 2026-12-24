import {
  DEFAULT_POLICY_CONFIG,
  EMPTY_STATE_SNAPSHOT,
  QuotaPolicyEngine,
  TIER_PRESETS,
} from '../domain/index.js';
import type {
  QuotaDecision,
  QuotaPolicyConfig,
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

const PRESET_TEXT = new Map<string, Pick<TierPreset, 'label' | 'description'>>(
  Object.values(TIER_PRESETS).map(({ tier, label, description }) => [
    tier,
    { label, description },
  ]),
);

export interface ListTiersResult {
  readonly policyId: string;
  readonly version: string;
  readonly policyDigest: string;
  readonly tiers: readonly TierPreset[];
}

export class EvaluateQuotaUseCase {
  private readonly engine: QuotaPolicyEngine;
  private readonly basePolicy: QuotaPolicyConfig;

  /**
   * @param basePolicy The policy every evaluation starts from. Callers that supply a
   * `policy` patch are merged on top of it; the HTTP layer forbids that by default.
   */
  constructor(
    engine = new QuotaPolicyEngine(),
    basePolicy: QuotaPolicyConfig = DEFAULT_POLICY_CONFIG,
  ) {
    this.engine = engine;
    this.basePolicy = basePolicy;
  }

  public execute(rawInput: EvaluateQuotaInput): QuotaDecision {
    const parsed = EvaluateQuotaInputSchema.parse(rawInput);
    const policy = resolvePolicyInput(parsed.policy, this.basePolicy);
    const state = parsed.state ?? EMPTY_STATE_SNAPSHOT;
    return this.engine.evaluate(parsed.request, policy, state);
  }

  public executeBatch(rawInput: EvaluateQuotaBatchInput): QuotaSequenceResult {
    const parsed = EvaluateQuotaBatchInputSchema.parse(rawInput);
    const policy = resolvePolicyInput(parsed.policy, this.basePolicy);
    const initialState = parsed.initialState ?? EMPTY_STATE_SNAPSHOT;
    return this.engine.evaluateSequence(parsed.requests, policy, initialState);
  }

  public listTiers(): ListTiersResult {
    const policy = this.basePolicy;
    return {
      policyId: policy.policyId,
      version: policy.version,
      policyDigest: this.engine.computePolicyDigest(policy),
      // Keep preset labels for built-in names, but report the rules actually in force.
      tiers: Object.entries(policy.tiers).map(([tier, rule]) => ({
        tier,
        ...(PRESET_TEXT.get(tier) ?? {
          label: tier,
          description: 'Operator-defined tier.',
        }),
        rule,
      })),
    };
  }
}

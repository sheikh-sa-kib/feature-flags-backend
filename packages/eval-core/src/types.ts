export type FlagType = 'boolean' | 'string' | 'number' | 'json';

export interface Variation {
  id: number;
  value: unknown;
  name: string;
}

export type ConditionOp =
  | 'in'
  | 'notIn'
  | 'equals'
  | 'notEquals'
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  | 'matchesRegex'
  | 'greaterThan'
  | 'lessThan'
  | 'before'
  | 'after'
  | 'semverGreaterThan'
  | 'semverLessThan'
  | 'exists'
  | 'notExists';

/** Matches against a value on the evaluation context's `attributes`. */
export interface AttributeCondition {
  attribute: string;
  op: ConditionOp;
  /** Used by `in` / `notIn`. */
  values?: unknown[];
  /** Used by every other operator. Unused (and ignored) by `exists` / `notExists`. */
  value?: unknown;
}

/** Matches when the context is a member of the named segment. */
export interface SegmentCondition {
  segment: string;
}

export type Condition = AttributeCondition | SegmentCondition;

export function isSegmentCondition(c: Condition): c is SegmentCondition {
  return 'segment' in c;
}

export interface RolloutWeight {
  variation: number;
  /** Integer basis points; a rollout's weights array must sum to exactly 100000. */
  weight: number;
}

export interface Rollout {
  /** `'key'` (the context key) or an attribute name to bucket by instead. */
  bucketBy: string;
  /** Order is significant and must never be reordered on save — see bucket.ts and Rules §2. */
  weights: RolloutWeight[];
}

export interface Rule {
  id: string;
  conditions: Condition[];
  /** Exactly one of `variation` or `rollout` is set. */
  variation?: number;
  rollout?: Rollout;
}

export interface IndividualTarget {
  variation: number;
  keys: string[];
}

export interface Fallthrough {
  variation?: number;
  rollout?: Rollout;
}

export interface FlagConfig {
  key: string;
  type: FlagType;
  on: boolean;
  /** Stable per-flag bucketing salt. Changing it is an explicit, audited re-randomisation. */
  salt: string;
  variations: Variation[];
  offVariation: number;
  individualTargets?: IndividualTarget[];
  rules?: Rule[];
  fallthrough: Fallthrough;
  clientVisible?: boolean;
}

export interface SegmentDefinition {
  key: string;
  salt: string;
  conditions: AttributeCondition[];
  /** 100000 = every context that matches the conditions is a member. */
  rolloutPercent: number;
}

export type SegmentMap = Record<string, SegmentDefinition>;

export interface ConfigPayload {
  version: number;
  environment: string;
  generatedAt: string;
  segments: SegmentMap;
  flags: Record<string, FlagConfig>;
}

export interface EvalContext {
  key: string;
  attributes?: Record<string, unknown>;
  /**
   * ISO-8601 "current time" for `before`/`after` conditions. Always passed in by the caller —
   * the evaluator itself never calls `Date.now()` or `new Date()`, because that would make
   * evaluation non-deterministic (Rules §1, Law 3). Defaults to the real current time only at
   * the SDK boundary, never inside eval-core.
   */
  now?: string;
}

export type EvalReason = 'off' | 'target' | 'rule' | 'fallthrough' | 'error';

export interface EvalResult<T = unknown> {
  value: T;
  variationId: number | null;
  reason: EvalReason;
  ruleId?: string;
  bucket?: number;
}

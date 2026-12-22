import { allConditionsMatch } from './conditions.js';
import { bucketFor } from './bucket.js';
import type {
  ConfigPayload,
  EvalContext,
  EvalReason,
  EvalResult,
  FlagConfig,
  Rollout,
  SegmentMap,
  Variation,
} from './types.js';

function findVariation(flag: FlagConfig, id: number): Variation | undefined {
  return flag.variations.find((v) => v.id === id);
}

function toResult(
  flag: FlagConfig,
  variationId: number,
  reason: EvalReason,
  fallback: unknown,
  ruleId?: string,
  bucket?: number,
): EvalResult {
  const variation = findVariation(flag, variationId);
  if (!variation) {
    // A config referencing a variation id that does not exist is malformed. The server and the
    // zod schema are supposed to make this impossible, but the evaluator's own guarantee (Rules
    // §1, Law 2) does not get to depend on that — it must still never throw.
    return { value: fallback, variationId: null, reason: 'error' };
  }
  return { value: variation.value, variationId: variation.id, reason, ruleId, bucket };
}

function resolveRollout(
  flag: FlagConfig,
  rollout: Rollout,
  ctx: EvalContext,
  reasonKind: 'rule' | 'fallthrough',
  fallback: unknown,
  ruleId?: string,
): EvalResult {
  // Documented fallback: bucketing by a missing attribute falls back to the context key rather
  // than throwing or producing an undefined bucket (TechSpec §6, resolveRollout).
  const bucketKey =
    rollout.bucketBy === 'key' ? ctx.key : String(ctx.attributes?.[rollout.bucketBy] ?? ctx.key);
  const bucket = bucketFor(flag.key, flag.salt, bucketKey);

  let cursor = 0;
  for (const w of rollout.weights) {
    cursor += w.weight;
    if (bucket < cursor) {
      return toResult(flag, w.variation, reasonKind, fallback, ruleId, bucket);
    }
  }

  // Unreachable when weights sum to exactly 100000 (enforced by the DB CHECK and zod at write
  // time), but the evaluator does not get to assume its input is well-formed — fall back to the
  // last weight entry rather than ever throwing.
  const last = rollout.weights.at(-1);
  if (!last) return { value: fallback, variationId: null, reason: 'error' };
  return toResult(flag, last.variation, reasonKind, fallback, ruleId, bucket);
}

function evaluateInternal(
  flag: FlagConfig,
  ctx: EvalContext,
  segments: SegmentMap,
  fallback: unknown,
): EvalResult {
  // 1. Off — serves the off variation, full stop. No rule or target below is consulted.
  if (!flag.on) {
    return toResult(flag, flag.offVariation, 'off', fallback);
  }

  // 2. Individual targets — checked before rules. An explicit "this person always gets X"
  //    always wins over conditional targeting.
  for (const target of flag.individualTargets ?? []) {
    if (target.keys.includes(ctx.key)) {
      return toResult(flag, target.variation, 'target', fallback);
    }
  }

  // 3. Rules, in array order. First match wins; evaluation stops there.
  for (const rule of flag.rules ?? []) {
    if (!allConditionsMatch(rule.conditions, ctx, segments)) continue;
    if (rule.variation !== undefined) {
      return toResult(flag, rule.variation, 'rule', fallback, rule.id);
    }
    if (rule.rollout) {
      return resolveRollout(flag, rule.rollout, ctx, 'rule', fallback, rule.id);
    }
    // A rule with neither `variation` nor `rollout` is malformed — never throw, treat it as a
    // non-match and keep evaluating subsequent rules.
  }

  // 4. Fallthrough — the variation served when nothing above matched.
  if (flag.fallthrough.variation !== undefined) {
    return toResult(flag, flag.fallthrough.variation, 'fallthrough', fallback);
  }
  if (flag.fallthrough.rollout) {
    return resolveRollout(flag, flag.fallthrough.rollout, ctx, 'fallthrough', fallback);
  }

  return { value: fallback, variationId: null, reason: 'error' };
}

/**
 * The evaluator. Pure, synchronous, IO-free (Rules §1, Law 1) and guaranteed never to throw
 * (Law 2) — the outer try/catch is the backstop for any malformed input this function's own
 * defensive checks did not anticipate. This is the one evaluator used by the SDKs, the
 * delivery/management servers, the blast-radius endpoint, and the simulator (Rules §2): a
 * second implementation anywhere would be a bug waiting to happen.
 */
export function evaluate(
  flag: FlagConfig,
  ctx: EvalContext,
  segments: SegmentMap,
  fallback: unknown,
): EvalResult {
  try {
    return evaluateInternal(flag, ctx, segments, fallback);
  } catch {
    return { value: fallback, variationId: null, reason: 'error' };
  }
}

/**
 * Looks up a flag by key in a whole config payload and evaluates it — what every SDK's
 * variation methods actually do (they hold a `ConfigPayload` in memory, not a loose
 * `FlagConfig`). An unknown flag key is exactly as "never throws" as a malformed one: it
 * returns the fallback with `reason: 'error'`. Shared here so the fixture runner exercises the
 * same lookup path the SDKs use, instead of only the lower-level `evaluate()`.
 */
export function evaluateInConfig(
  config: ConfigPayload,
  flagKey: string,
  ctx: EvalContext,
  fallback: unknown,
): EvalResult {
  const flag = config.flags[flagKey];
  if (!flag) return { value: fallback, variationId: null, reason: 'error' };
  return evaluate(flag, ctx, config.segments, fallback);
}

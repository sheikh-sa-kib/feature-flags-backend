import type {
  AttributeCondition,
  Condition,
  FlagConfig,
  Rollout,
  SegmentMap,
} from './types.js';
import { isSegmentCondition } from './types.js';

/**
 * Generates the plain-English targeting sentence shown in the flag list, the flag detail
 * header, and any SDK debug output (AppFlow §4). It lives here — not in the dashboard — so the
 * server, the dashboard, and the SDK's debug output produce identical wording for identical
 * configs, the same way the evaluator itself is shared.
 */
export function summarise(flag: FlagConfig, segments: SegmentMap = {}): string {
  if (!flag.on) return 'Off';

  const clauses: string[] = [];

  for (const target of flag.individualTargets ?? []) {
    if (target.keys.length === 0) continue;
    const name = variationName(flag, target.variation);
    const keys =
      target.keys.length <= 3
        ? target.keys.join(', ')
        : `${target.keys.slice(0, 3).join(', ')} +${target.keys.length - 3} more`;
    clauses.push(`${keys} always get ${name}`);
  }

  for (const rule of flag.rules ?? []) {
    const condition = describeConditions(rule.conditions, segments);
    const outcome =
      rule.variation !== undefined
        ? `serve ${variationName(flag, rule.variation)}`
        : rule.rollout
          ? describeRollout(flag, rule.rollout)
          : 'serve the default';
    clauses.push(`if ${condition}, ${outcome}`);
  }

  const fallthroughOutcome =
    flag.fallthrough.variation !== undefined
      ? variationName(flag, flag.fallthrough.variation)
      : flag.fallthrough.rollout
        ? describeRollout(flag, flag.fallthrough.rollout)
        : 'the default';
  clauses.push(`everyone else gets ${fallthroughOutcome}`);

  return `On · ${clauses.join('; ')}`;
}

function variationName(flag: FlagConfig, id: number): string {
  return flag.variations.find((v) => v.id === id)?.name ?? `variation ${id}`;
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(', ');
  return String(value);
}

function describeAttributeCondition(c: AttributeCondition): string {
  switch (c.op) {
    case 'in':
      return `${c.attribute} is in ${formatValue(c.values)}`;
    case 'notIn':
      return `${c.attribute} is not in ${formatValue(c.values)}`;
    case 'equals':
      return `${c.attribute} is ${formatValue(c.value)}`;
    case 'notEquals':
      return `${c.attribute} is not ${formatValue(c.value)}`;
    case 'contains':
      return `${c.attribute} contains ${formatValue(c.value)}`;
    case 'startsWith':
      return `${c.attribute} starts with ${formatValue(c.value)}`;
    case 'endsWith':
      return `${c.attribute} ends with ${formatValue(c.value)}`;
    case 'matchesRegex':
      return `${c.attribute} matches ${formatValue(c.value)}`;
    case 'greaterThan':
      return `${c.attribute} is greater than ${formatValue(c.value)}`;
    case 'lessThan':
      return `${c.attribute} is less than ${formatValue(c.value)}`;
    case 'before':
      return `${c.attribute} is before ${formatValue(c.value)}`;
    case 'after':
      return `${c.attribute} is after ${formatValue(c.value)}`;
    case 'semverGreaterThan':
      return `${c.attribute} version is above ${formatValue(c.value)}`;
    case 'semverLessThan':
      return `${c.attribute} version is below ${formatValue(c.value)}`;
    case 'exists':
      return `${c.attribute} is set`;
    case 'notExists':
      return `${c.attribute} is not set`;
    default:
      return `${c.attribute} matches an unknown condition`;
  }
}

function describeCondition(c: Condition, segments: SegmentMap): string {
  if (isSegmentCondition(c)) {
    const segment = segments[c.segment];
    if (segment && segment.rolloutPercent < 100_000) {
      return `is in ${(segment.rolloutPercent / 1000).toFixed(0)}% of segment ${c.segment}`;
    }
    return `is in segment ${c.segment}`;
  }
  return describeAttributeCondition(c);
}

function describeConditions(conditions: Condition[], segments: SegmentMap): string {
  if (conditions.length === 0) return 'always';
  return conditions.map((c) => describeCondition(c, segments)).join(' and ');
}

function formatPercent(weight: number): string {
  const pct = weight / 1000;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function describeRollout(flag: FlagConfig, rollout: Rollout): string {
  const active = rollout.weights.filter((w) => w.weight > 0);
  if (active.length === 2 && active[0]!.weight === 50_000 && active[1]!.weight === 50_000) {
    return `split 50/50 between ${variationName(flag, active[0]!.variation)} and ${variationName(flag, active[1]!.variation)}`;
  }
  return active
    .map((w) => `${formatPercent(w.weight)} ${variationName(flag, w.variation)}`)
    .join(', ');
}

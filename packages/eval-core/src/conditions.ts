import { bucketFor } from './bucket.js';
import type { AttributeCondition, Condition, EvalContext, SegmentMap } from './types.js';
import { isSegmentCondition } from './types.js';

/**
 * Every operator below follows the same contract (Rules §1, Law 2 — evaluation never throws):
 *  - it returns a boolean, always;
 *  - a missing attribute is `false` (handled by the caller, `matchAttributeCondition`, before
 *    reaching most of these — the exception is `notExists`);
 *  - type coercion is explicit, documented, and never silently `==`-coerces a string to a
 *    number or vice versa.
 */

function looseEquals(a: unknown, b: unknown): boolean {
  if (typeof a === typeof b) return a === b;
  if (a == null || b == null) return a === b;
  // Deliberate, explicit coercion for the common "attribute arrived as a different JSON
  // primitive than the rule was written against" case (e.g. plan: 1 vs values: ["1"]).
  return String(a) === String(b);
}

export function opIn(attr: unknown, values: unknown[] | undefined): boolean {
  if (!values) return false;
  return values.some((v) => looseEquals(attr, v));
}

export function opNotIn(attr: unknown, values: unknown[] | undefined): boolean {
  if (!values) return false;
  return !opIn(attr, values);
}

export function opEquals(attr: unknown, value: unknown): boolean {
  return looseEquals(attr, value);
}

export function opNotEquals(attr: unknown, value: unknown): boolean {
  return !looseEquals(attr, value);
}

export function opContains(attr: unknown, value: unknown): boolean {
  if (attr == null || value == null) return false;
  return String(attr).includes(String(value));
}

export function opStartsWith(attr: unknown, value: unknown): boolean {
  if (attr == null || value == null) return false;
  return String(attr).startsWith(String(value));
}

export function opEndsWith(attr: unknown, value: unknown): boolean {
  if (attr == null || value == null) return false;
  return String(attr).endsWith(String(value));
}

export function opGreaterThan(attr: unknown, value: unknown): boolean {
  // Explicit: never coerces "10" > 9. Both sides must already be numbers.
  if (typeof attr !== 'number' || typeof value !== 'number') return false;
  if (Number.isNaN(attr) || Number.isNaN(value)) return false;
  return attr > value;
}

export function opLessThan(attr: unknown, value: unknown): boolean {
  if (typeof attr !== 'number' || typeof value !== 'number') return false;
  if (Number.isNaN(attr) || Number.isNaN(value)) return false;
  return attr < value;
}

function parseIso(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

export function opBefore(attr: unknown, value: unknown): boolean {
  const a = parseIso(attr);
  const b = parseIso(value);
  if (a === null || b === null) return false;
  return a < b;
}

export function opAfter(attr: unknown, value: unknown): boolean {
  const a = parseIso(attr);
  const b = parseIso(value);
  if (a === null || b === null) return false;
  return a > b;
}

// --- Hand-written semver comparison (no dependency — Rules §10 bans adding one for this). ---

interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

function parseSemver(input: unknown): Semver | null {
  if (typeof input !== 'string') return null;
  const m = SEMVER_RE.exec(input.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ?? null,
  };
}

/**
 * SemVer §11 pre-release precedence: dot-separated identifiers compared left to right, numeric
 * ones numerically and below alphanumeric ones, and a shorter list first when all shared
 * identifiers are equal. (A plain string compare put beta.10 below beta.9.)
 */
function comparePrerelease(a: string, b: string): number {
  const as = a.split('.');
  const bs = b.split('.');
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i];
    const y = bs[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) - Number(y);
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Returns <0, 0, >0, or null if either side fails to parse. A pre-release sorts below its release. */
function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1; // release > pre-release of the same major.minor.patch
  if (b.pre === null) return -1;
  return comparePrerelease(a.pre, b.pre);
}

export function opSemverGreaterThan(attr: unknown, value: unknown): boolean {
  const a = parseSemver(attr);
  const b = parseSemver(value);
  if (!a || !b) return false;
  return compareSemver(a, b) > 0;
}

export function opSemverLessThan(attr: unknown, value: unknown): boolean {
  const a = parseSemver(attr);
  const b = parseSemver(value);
  if (!a || !b) return false;
  return compareSemver(a, b) < 0;
}

export function opExists(attr: unknown): boolean {
  return attr !== undefined;
}

export function opNotExists(attr: unknown): boolean {
  return attr === undefined;
}

// --- Regex, with an explicit, honest bound (Rules §2: length-capped, compiled once, bounded). ---

const MAX_PATTERN_LENGTH = 200;
const MAX_TEST_STRING_LENGTH = 1000;
const MAX_COMPILED_REGEX_CACHE = 500;

// Compiled once per distinct pattern text and reused across every evaluation that references
// it — not recompiled per call. Capped so a stream of unique attacker-supplied patterns cannot
// grow this unboundedly; eviction is oldest-first, which is a Map's natural insertion order.
const regexCache = new Map<string, RegExp | null>();

/**
 * Rejects the single most common catastrophic-backtracking shape: a quantified group that
 * itself contains a quantifier, e.g. `(a+)+`, `(a*)*`, `(\d+)+$`. Measured directly (see
 * conditions.test.ts): `(a+)+$` against a 60-character non-matching string took over five
 * minutes with V8's backtracking engine — length caps alone do not bound that, because the
 * blowup is exponential in the *input* length, not the pattern length. This is a static,
 * syntactic check, not a full analysis of the regex's match complexity: it catches nested
 * quantifiers (the shape this project's own test exercises and the shape that shows up in
 * practice from copy-pasted "validation" regexes) but does not catch every ReDoS-capable
 * pattern (alternation-based blowups like `(a|a)*` are a known gap). A complete guarantee needs
 * a linear-time engine (RE2), which is out of scope per TechSpec §3 — documented here rather
 * than silently assumed complete, the same honesty standard the schema's trigger comments use.
 */
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*]/;

function isDangerousPattern(pattern: string): boolean {
  return NESTED_QUANTIFIER_RE.test(pattern);
}

function getCompiledRegex(pattern: string): RegExp | null {
  const cached = regexCache.get(pattern);
  if (cached !== undefined) return cached;

  let compiled: RegExp | null;
  if (pattern.length > MAX_PATTERN_LENGTH || isDangerousPattern(pattern)) {
    compiled = null;
  } else {
    try {
      compiled = new RegExp(pattern);
    } catch {
      compiled = null;
    }
  }

  if (regexCache.size >= MAX_COMPILED_REGEX_CACHE) {
    const oldestKey = regexCache.keys().next().value;
    if (oldestKey !== undefined) regexCache.delete(oldestKey);
  }
  regexCache.set(pattern, compiled);
  return compiled;
}

/**
 * Bounded regex match: pattern length is capped, the tested string is truncated, and the
 * pattern is rejected outright if it matches the nested-quantifier ReDoS shape above. Still not
 * a complete ReDoS proof — see `isDangerousPattern`.
 */
export function opMatchesRegex(attr: unknown, pattern: unknown): boolean {
  if (typeof pattern !== 'string' || attr == null) return false;
  const compiled = getCompiledRegex(pattern);
  if (!compiled) return false;
  const subject = String(attr).slice(0, MAX_TEST_STRING_LENGTH);
  try {
    return compiled.test(subject);
  } catch {
    return false;
  }
}

/** Matches one attribute condition against the context. Never throws (Rules §1, Law 2). */
export function matchAttributeCondition(condition: AttributeCondition, ctx: EvalContext): boolean {
  const attr = ctx.attributes?.[condition.attribute];

  if (condition.op === 'notExists') return opNotExists(attr);
  if (condition.op === 'exists') return opExists(attr);

  // Every operator below requires the attribute to be present; a missing attribute means the
  // condition does not match (Rules §2, TechSpec §6.2).
  if (attr === undefined) return false;

  switch (condition.op) {
    case 'in':
      return opIn(attr, condition.values);
    case 'notIn':
      return opNotIn(attr, condition.values);
    case 'equals':
      return opEquals(attr, condition.value);
    case 'notEquals':
      return opNotEquals(attr, condition.value);
    case 'contains':
      return opContains(attr, condition.value);
    case 'startsWith':
      return opStartsWith(attr, condition.value);
    case 'endsWith':
      return opEndsWith(attr, condition.value);
    case 'matchesRegex':
      return opMatchesRegex(attr, condition.value);
    case 'greaterThan':
      return opGreaterThan(attr, condition.value);
    case 'lessThan':
      return opLessThan(attr, condition.value);
    case 'before':
      return opBefore(attr, condition.value);
    case 'after':
      return opAfter(attr, condition.value);
    case 'semverGreaterThan':
      return opSemverGreaterThan(attr, condition.value);
    case 'semverLessThan':
      return opSemverLessThan(attr, condition.value);
    default:
      return false;
  }
}

/**
 * A segment matches when all of its own conditions match AND, if `rolloutPercent < 100000`,
 * the context buckets into it. The `'segment:'` prefix on the bucketing input is deliberate:
 * without it, a segment and a flag that happen to share a key would correlate their bucket
 * assignments, which would silently bias "30% of beta-customers" toward whatever a flag named
 * `beta-customers` also rolled out to.
 */
export function matchSegmentCondition(
  condition: { segment: string },
  ctx: EvalContext,
  segments: SegmentMap,
): boolean {
  const segment = segments[condition.segment];
  if (!segment) return false; // referencing a since-deleted segment must never throw

  for (const c of segment.conditions) {
    if (!matchAttributeCondition(c, ctx)) return false;
  }

  if (segment.rolloutPercent >= 100_000) return true;
  const bucket = bucketFor(`segment:${segment.key}`, segment.salt, ctx.key);
  return bucket < segment.rolloutPercent;
}

export function matchCondition(condition: Condition, ctx: EvalContext, segments: SegmentMap): boolean {
  if (isSegmentCondition(condition)) return matchSegmentCondition(condition, ctx, segments);
  return matchAttributeCondition(condition, ctx);
}

/** AND — all conditions in the array must match. Use multiple rules for OR (TechSpec §6.2). */
export function allConditionsMatch(conditions: Condition[], ctx: EvalContext, segments: SegmentMap): boolean {
  for (const condition of conditions) {
    if (!matchCondition(condition, ctx, segments)) return false;
  }
  return true;
}

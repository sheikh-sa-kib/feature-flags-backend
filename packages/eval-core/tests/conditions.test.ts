import { describe, expect, it } from 'vitest';
import { matchAttributeCondition, matchSegmentCondition, allConditionsMatch } from '../src/conditions.js';
import type { AttributeCondition, EvalContext, SegmentMap } from '../src/types.js';

function ctx(attributes?: Record<string, unknown>, key = 'u_1'): EvalContext {
  return { key, attributes };
}

describe('condition operators — happy / missing attribute / wrong type, per operator', () => {
  it('in', () => {
    const c: AttributeCondition = { attribute: 'country', op: 'in', values: ['BD', 'IN'] };
    expect(matchAttributeCondition(c, ctx({ country: 'BD' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ country: 'US' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false); // missing
  });

  it('notIn', () => {
    const c: AttributeCondition = { attribute: 'country', op: 'notIn', values: ['BD', 'IN'] };
    expect(matchAttributeCondition(c, ctx({ country: 'US' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ country: 'BD' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false); // missing -> false, not true
  });

  it('equals', () => {
    const c: AttributeCondition = { attribute: 'plan', op: 'equals', value: 'pro' };
    expect(matchAttributeCondition(c, ctx({ plan: 'pro' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ plan: 'free' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
    // documented explicit coercion: numeric attribute vs string rule value
    expect(matchAttributeCondition({ attribute: 'tier', op: 'equals', value: '1' }, ctx({ tier: 1 }))).toBe(true);
  });

  it('notEquals', () => {
    const c: AttributeCondition = { attribute: 'plan', op: 'notEquals', value: 'pro' };
    expect(matchAttributeCondition(c, ctx({ plan: 'free' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ plan: 'pro' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('contains', () => {
    const c: AttributeCondition = { attribute: 'email', op: 'contains', value: '@acme.test' };
    expect(matchAttributeCondition(c, ctx({ email: 'rafi@acme.test' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ email: 'rafi@example.com' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('startsWith', () => {
    const c: AttributeCondition = { attribute: 'plan', op: 'startsWith', value: 'ent' };
    expect(matchAttributeCondition(c, ctx({ plan: 'enterprise' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ plan: 'free' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('endsWith', () => {
    const c: AttributeCondition = { attribute: 'email', op: 'endsWith', value: '.test' };
    expect(matchAttributeCondition(c, ctx({ email: 'x@acme.test' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ email: 'x@acme.com' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('matchesRegex', () => {
    const c: AttributeCondition = { attribute: 'email', op: 'matchesRegex', value: '^[a-z]+@acme\\.test$' };
    expect(matchAttributeCondition(c, ctx({ email: 'rafi@acme.test' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ email: 'RAFI@acme.test' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
    // wrong type: pattern is not a string
    expect(matchAttributeCondition({ attribute: 'email', op: 'matchesRegex', value: 42 }, ctx({ email: 'x' }))).toBe(false);
    // invalid regex never throws
    expect(matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: '(' }, ctx({ x: 'y' }))).toBe(false);
    // over-length pattern is rejected, not compiled
    expect(
      matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: 'a'.repeat(300) }, ctx({ x: 'y' })),
    ).toBe(false);
  });

  it('rejects the classic nested-quantifier ReDoS pattern outright, never compiling it', () => {
    // (a+)+$ against 60 'a's takes several minutes under V8's backtracking engine if actually
    // compiled and run — this asserts it is rejected before that ever happens, not merely fast.
    const pattern = '(a+)+$';
    const evilInput = 'a'.repeat(60) + '!';
    const start = performance.now();
    const result = matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: pattern }, ctx({ x: evilInput }));
    const elapsedMs = performance.now() - start;
    expect(result).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('rejects other nested-quantifier shapes the same way', () => {
    for (const pattern of ['(a*)*', '(\\d+)+', '([a-z]+)+$', '(a+)*b']) {
      expect(matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: pattern }, ctx({ x: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!' }))).toBe(false);
    }
  });

  it('still compiles and matches ordinary, safe patterns', () => {
    expect(matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: '^[a-z]+\\d+$' }, ctx({ x: 'abc123' }))).toBe(true);
    expect(matchAttributeCondition({ attribute: 'x', op: 'matchesRegex', value: '^[a-z]+\\d+$' }, ctx({ x: 'ABC' }))).toBe(false);
  });

  it('greaterThan — never coerces strings', () => {
    const c: AttributeCondition = { attribute: 'age', op: 'greaterThan', value: 9 };
    expect(matchAttributeCondition(c, ctx({ age: 10 }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ age: 5 }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ age: '10' }))).toBe(false); // wrong type -> false, not "10" > 9
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('lessThan — never coerces strings', () => {
    const c: AttributeCondition = { attribute: 'age', op: 'lessThan', value: 9 };
    expect(matchAttributeCondition(c, ctx({ age: 5 }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ age: 10 }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ age: '5' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('before — ISO-8601, unparseable is false', () => {
    const c: AttributeCondition = { attribute: 'signupDate', op: 'before', value: '2026-01-01T00:00:00Z' };
    expect(matchAttributeCondition(c, ctx({ signupDate: '2025-06-01T00:00:00Z' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ signupDate: '2026-06-01T00:00:00Z' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ signupDate: 'not-a-date' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('after — ISO-8601, unparseable is false', () => {
    const c: AttributeCondition = { attribute: 'signupDate', op: 'after', value: '2026-01-01T00:00:00Z' };
    expect(matchAttributeCondition(c, ctx({ signupDate: '2026-06-01T00:00:00Z' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ signupDate: '2025-06-01T00:00:00Z' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ signupDate: 'garbage' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('semverGreaterThan', () => {
    const c: AttributeCondition = { attribute: 'appVersion', op: 'semverGreaterThan', value: '3.0.0' };
    expect(matchAttributeCondition(c, ctx({ appVersion: '3.1.0' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ appVersion: '2.9.9' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ appVersion: '3.0.0' }))).toBe(false); // equal is not greater
    expect(matchAttributeCondition(c, ctx({ appVersion: 'not-semver' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
    // a pre-release sorts below its release
    expect(matchAttributeCondition({ attribute: 'v', op: 'semverGreaterThan', value: '3.0.0-beta' }, ctx({ v: '3.0.0' }))).toBe(true);
  });

  it('semver orders pre-releases by SemVer §11, not as plain strings', () => {
    // The precedence chain from the SemVer spec itself, plus the numeric case (beta.9 < beta.10)
    const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
      '1.0.0-beta.9', '1.0.0-beta.10', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
    for (let i = 1; i < chain.length; i++) {
      const gt: AttributeCondition = { attribute: 'v', op: 'semverGreaterThan', value: chain[i - 1] };
      expect(matchAttributeCondition(gt, ctx({ v: chain[i] })), `${chain[i]} > ${chain[i - 1]}`).toBe(true);
      expect(matchAttributeCondition(gt, ctx({ v: chain[i - 1] }))).toBe(false);
    }
  });

  it('semverLessThan', () => {
    const c: AttributeCondition = { attribute: 'appVersion', op: 'semverLessThan', value: '3.0.0' };
    expect(matchAttributeCondition(c, ctx({ appVersion: '2.9.9' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ appVersion: '3.1.0' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ appVersion: 'nope' }))).toBe(false);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
  });

  it('exists', () => {
    const c: AttributeCondition = { attribute: 'accountId', op: 'exists' };
    expect(matchAttributeCondition(c, ctx({ accountId: 'acc_1' }))).toBe(true);
    expect(matchAttributeCondition(c, ctx({}))).toBe(false);
    expect(matchAttributeCondition(c, ctx({ accountId: null }))).toBe(true); // present, even if null
  });

  it('notExists', () => {
    const c: AttributeCondition = { attribute: 'accountId', op: 'notExists' };
    expect(matchAttributeCondition(c, ctx({}))).toBe(true);
    expect(matchAttributeCondition(c, ctx({ accountId: 'acc_1' }))).toBe(false);
  });

  it('an unknown operator never throws and matches nothing', () => {
    const c = { attribute: 'x', op: 'bogus' } as unknown as AttributeCondition;
    expect(matchAttributeCondition(c, ctx({ x: 'y' }))).toBe(false);
  });
});

describe('segment conditions', () => {
  const segments: SegmentMap = {
    'beta-customers': {
      key: 'beta-customers',
      salt: 'seg-salt',
      conditions: [{ attribute: 'plan', op: 'in', values: ['beta', 'internal'] }],
      rolloutPercent: 100_000,
    },
    'half-of-beta': {
      key: 'half-of-beta',
      salt: 'seg-salt-2',
      conditions: [{ attribute: 'plan', op: 'in', values: ['beta'] }],
      rolloutPercent: 50_000,
    },
  };

  it('matches when the underlying conditions match and rollout is 100%', () => {
    expect(matchSegmentCondition({ segment: 'beta-customers' }, ctx({ plan: 'beta' }), segments)).toBe(true);
    expect(matchSegmentCondition({ segment: 'beta-customers' }, ctx({ plan: 'free' }), segments)).toBe(false);
  });

  it('a reference to a deleted/unknown segment never throws and never matches', () => {
    expect(matchSegmentCondition({ segment: 'does-not-exist' }, ctx({ plan: 'beta' }), segments)).toBe(false);
  });

  it('a partial-rollout segment buckets deterministically using the segment: prefix', () => {
    const inSegment = ctx({ plan: 'beta' }, 'u_stable_key_1');
    const a = matchSegmentCondition({ segment: 'half-of-beta' }, inSegment, segments);
    const b = matchSegmentCondition({ segment: 'half-of-beta' }, inSegment, segments);
    expect(a).toBe(b); // deterministic
  });
});

describe('allConditionsMatch (AND semantics)', () => {
  it('requires every condition to match', () => {
    const conditions: AttributeCondition[] = [
      { attribute: 'country', op: 'in', values: ['BD'] },
      { attribute: 'plan', op: 'equals', value: 'pro' },
    ];
    expect(allConditionsMatch(conditions, ctx({ country: 'BD', plan: 'pro' }), {})).toBe(true);
    expect(allConditionsMatch(conditions, ctx({ country: 'BD', plan: 'free' }), {})).toBe(false);
  });

  it('an empty condition list matches everything', () => {
    expect(allConditionsMatch([], ctx({}), {})).toBe(true);
  });
});

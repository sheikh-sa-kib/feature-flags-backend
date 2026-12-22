import { describe, expect, it } from 'vitest';
import { evaluate } from '../src/evaluate.js';
import type { FlagConfig, Rule } from '../src/types.js';

const validFlag: FlagConfig = {
  key: 'robustness-flag',
  type: 'boolean',
  on: true,
  salt: 's',
  variations: [
    { id: 0, value: false, name: 'off' },
    { id: 1, value: true, name: 'on' },
  ],
  offVariation: 0,
  fallthrough: { variation: 1 },
};

describe('evaluate — never throws (Rules §1, Law 2)', () => {
  it('a rule referencing a non-existent variation id returns the fallback, not a crash', () => {
    const flag: FlagConfig = { ...validFlag, rules: [{ id: 'r1', conditions: [], variation: 999 }] };
    const result = evaluate(flag, { key: 'u_1' }, {}, 'fallback');
    expect(result).toEqual({ value: 'fallback', variationId: null, reason: 'error' });
  });

  it('offVariation pointing nowhere returns the fallback, not a crash', () => {
    const flag: FlagConfig = { ...validFlag, on: false, offVariation: 999 };
    const result = evaluate(flag, { key: 'u_1' }, {}, 'fallback');
    expect(result.reason).toBe('error');
    expect(result.value).toBe('fallback');
  });

  it('a rule with neither variation nor rollout is skipped, not thrown on', () => {
    const malformedRule = { id: 'r1', conditions: [] } as unknown as Rule;
    const flag: FlagConfig = { ...validFlag, rules: [malformedRule] };
    expect(() => evaluate(flag, { key: 'u_1' }, {}, false)).not.toThrow();
  });

  it('a condition referencing a missing attributes object never throws', () => {
    const flag: FlagConfig = {
      ...validFlag,
      rules: [{ id: 'r1', conditions: [{ attribute: 'plan', op: 'equals', value: 'pro' }], variation: 1 }],
    };
    expect(() => evaluate(flag, { key: 'u_1' }, {}, false)).not.toThrow();
    expect(evaluate(flag, { key: 'u_1' }, {}, false).reason).toBe('fallthrough');
  });

  it('a rollout with an empty weights array returns the fallback, not a crash', () => {
    const flag: FlagConfig = {
      ...validFlag,
      fallthrough: { rollout: { bucketBy: 'key', weights: [] } },
    };
    const result = evaluate(flag, { key: 'u_1' }, {}, 'fallback');
    expect(result.value).toBe('fallback');
    expect(result.reason).toBe('error');
  });

  it('a completely garbage flag object never throws, across many shapes', () => {
    const garbageFlags = [
      {},
      { on: true },
      { on: true, variations: [] },
      { on: true, variations: null },
      { on: 'yes', fallthrough: null },
      null,
      undefined,
    ];
    for (const garbage of garbageFlags) {
      expect(() => evaluate(garbage as unknown as FlagConfig, { key: 'u_1' }, {}, 'fb')).not.toThrow();
    }
  });

  it('1,000 evaluations of a moderately complex flag never throw', () => {
    const flag: FlagConfig = {
      ...validFlag,
      individualTargets: [{ variation: 1, keys: ['u_1', 'u_2'] }],
      rules: [
        { id: 'r1', conditions: [{ attribute: 'country', op: 'in', values: ['BD'] }], variation: 0 },
        {
          id: 'r2',
          conditions: [{ attribute: 'plan', op: 'equals', value: 'pro' }],
          rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 50_000 }, { variation: 1, weight: 50_000 }] },
        },
      ],
    };
    for (let i = 0; i < 1000; i++) {
      expect(() =>
        evaluate(flag, { key: `u_${i}`, attributes: { country: i % 2 === 0 ? 'BD' : 'US', plan: 'pro' } }, {}, false),
      ).not.toThrow();
    }
  });

  it('evaluation is pure: identical inputs produce identical results, repeatedly', () => {
    const flag: FlagConfig = {
      ...validFlag,
      fallthrough: {
        rollout: { bucketBy: 'key', weights: [{ variation: 1, weight: 30_000 }, { variation: 0, weight: 70_000 }] },
      },
    };
    const ctx = { key: 'u_purity_check' };
    const first = evaluate(flag, ctx, {}, false);
    for (let i = 0; i < 100; i++) {
      expect(evaluate(flag, ctx, {}, false)).toEqual(first);
    }
  });
});

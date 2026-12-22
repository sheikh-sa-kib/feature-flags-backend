import { describe, expect, it } from 'vitest';
import { summarise } from '../src/summarise.js';
import type { FlagConfig, SegmentMap } from '../src/types.js';

const bool: FlagConfig['variations'] = [
  { id: 0, value: false, name: 'off' },
  { id: 1, value: true, name: 'on' },
];

function flag(overrides: Partial<FlagConfig>): FlagConfig {
  return {
    key: 'test-flag',
    type: 'boolean',
    on: true,
    salt: 's',
    variations: bool,
    offVariation: 0,
    fallthrough: { variation: 0 },
    ...overrides,
  };
}

describe('summarise — the generated targeting sentence (15 configs, AppFlow §4)', () => {
  it('1. off flag', () => {
    expect(summarise(flag({ on: false }))).toBe('Off');
  });

  it('2. on, plain fallthrough variation', () => {
    const s = summarise(flag({ fallthrough: { variation: 1 } }));
    expect(s).toContain('On ·');
    expect(s).toContain('everyone else gets on');
  });

  it('3. on, percentage-only rollout', () => {
    const s = summarise(
      flag({
        fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 1, weight: 25_000 }, { variation: 0, weight: 75_000 }] } },
      }),
    );
    expect(s).toContain('25%');
    expect(s).toContain('on');
  });

  it('4. 50/50 split gets the dedicated phrasing', () => {
    const s = summarise(
      flag({
        fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 50_000 }, { variation: 1, weight: 50_000 }] } },
      }),
    );
    expect(s).toContain('50/50');
  });

  it('5. individual targets are named', () => {
    const s = summarise(flag({ individualTargets: [{ variation: 1, keys: ['u_42', 'u_77'] }] }));
    expect(s).toContain('u_42, u_77 always get on');
  });

  it('6. many individual targets are truncated with a +N more', () => {
    const s = summarise(flag({ individualTargets: [{ variation: 1, keys: ['u_1', 'u_2', 'u_3', 'u_4', 'u_5'] }] }));
    expect(s).toContain('+2 more');
  });

  it('7. a single rule with an attribute condition', () => {
    const s = summarise(
      flag({ rules: [{ id: 'r1', conditions: [{ attribute: 'country', op: 'in', values: ['BD', 'IN'] }], variation: 0 }] }),
    );
    expect(s).toContain('country is in BD, IN');
  });

  it('8. multiple AND-ed conditions in one rule', () => {
    const s = summarise(
      flag({
        rules: [
          {
            id: 'r1',
            conditions: [
              { attribute: 'country', op: 'equals', value: 'BD' },
              { attribute: 'plan', op: 'equals', value: 'pro' },
            ],
            variation: 1,
          },
        ],
      }),
    );
    expect(s).toContain(' and ');
  });

  it('9. multiple rules appear in order', () => {
    const s = summarise(
      flag({
        rules: [
          { id: 'r1', conditions: [{ attribute: 'a', op: 'equals', value: 1 }], variation: 0 },
          { id: 'r2', conditions: [{ attribute: 'b', op: 'equals', value: 2 }], variation: 1 },
        ],
      }),
    );
    expect(s.indexOf('a is 1')).toBeLessThan(s.indexOf('b is 2'));
  });

  it('10. a segment condition names the segment', () => {
    const s = summarise(flag({ rules: [{ id: 'r1', conditions: [{ segment: 'beta-customers' }], variation: 1 }] }));
    expect(s).toContain('segment beta-customers');
  });

  it('11. a partial-rollout segment reports its percentage', () => {
    const segments: SegmentMap = {
      'half-beta': { key: 'half-beta', salt: 's', conditions: [], rolloutPercent: 30_000 },
    };
    const s = summarise(flag({ rules: [{ id: 'r1', conditions: [{ segment: 'half-beta' }], variation: 1 }] }), segments);
    expect(s).toContain('30%');
  });

  it('12. a multivariate flag names each variation', () => {
    const s = summarise(
      flag({
        variations: [
          { id: 0, value: 'grey', name: 'grey' },
          { id: 1, value: 'blue', name: 'blue' },
          { id: 2, value: 'green', name: 'green' },
        ],
        fallthrough: {
          rollout: {
            bucketBy: 'key',
            weights: [
              { variation: 0, weight: 33_000 },
              { variation: 1, weight: 33_000 },
              { variation: 2, weight: 34_000 },
            ],
          },
        },
      }),
    );
    expect(s).toContain('grey');
    expect(s).toContain('blue');
    expect(s).toContain('green');
  });

  it('13. rules with a rollout describe the split, not just "serve X"', () => {
    const s = summarise(
      flag({
        rules: [
          {
            id: 'r1',
            conditions: [{ segment: 'beta-customers' }],
            rollout: { bucketBy: 'key', weights: [{ variation: 0, weight: 50_000 }, { variation: 1, weight: 50_000 }] },
          },
        ],
      }),
    );
    expect(s).toContain('50/50');
  });

  it('14. is a pure function — same config, same sentence', () => {
    const f = flag({ fallthrough: { variation: 1 } });
    expect(summarise(f)).toBe(summarise(f));
  });

  it('15. never throws on an empty rules array and no individual targets', () => {
    expect(() => summarise(flag({ rules: [], individualTargets: [] }))).not.toThrow();
  });
});

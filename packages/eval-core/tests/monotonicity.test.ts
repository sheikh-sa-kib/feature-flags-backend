import { describe, expect, it } from 'vitest';
import { evaluate } from '../src/evaluate.js';
import type { FlagConfig, SegmentMap } from '../src/types.js';

/**
 * M2 — monotonicity. This is the project's thesis (Rules §9): raising a rollout percentage
 * must never turn an already-on context off. Default N keeps `npm run test:monotonic` fast;
 * `npm run test:monotonic:full` runs the full 100,000-key version required by NFR-7 and
 * ImplementationPlan T1.5. This test must never be weakened, skipped, or deleted — only made
 * faster (Rules §9).
 */
const N = Number(process.env.SWITCHBOARD_MONOTONIC_N ?? 20_000);

function configWithRollout(onWeight: number): FlagConfig {
  return {
    key: 'monotonic-test-flag',
    type: 'boolean',
    on: true,
    salt: 'fixed-salt-for-monotonicity-test',
    variations: [
      { id: 0, value: false, name: 'off' },
      { id: 1, value: true, name: 'on' },
    ],
    offVariation: 0,
    fallthrough: {
      rollout: {
        bucketBy: 'key',
        // The enabled variation's range is first and grows from the left — see bucket.ts and
        // TechSpec §6.1 for why that ordering is what makes monotonicity hold at all.
        weights: [
          { variation: 1, weight: onWeight },
          { variation: 0, weight: 100_000 - onWeight },
        ],
      },
    },
  };
}

describe('M2 — monotonicity (the project thesis)', () => {
  it(`increasing a rollout weight never removes a key from "on" (${N} keys x 101 steps)`, () => {
    const keys = Array.from({ length: N }, (_, i) => `u_${i}`);
    const segments: SegmentMap = {};
    let previouslyOn = new Set<string>();

    for (let pct = 0; pct <= 100; pct++) {
      const cfg = configWithRollout(pct * 1000);
      const nowOn = new Set<string>();

      for (const key of keys) {
        const result = evaluate(cfg, { key }, segments, false);
        if (result.value === true) nowOn.add(key);
      }

      for (const key of previouslyOn) {
        expect(nowOn.has(key)).toBe(true); // nobody turns off as the percentage grows
      }
      previouslyOn = nowOn;
    }

    expect(previouslyOn.size).toBe(N); // at 100%, everyone is on
  }, 180_000);

  it('a flicker check: 10% -> 25% -> 10% only ever loses keys on the way back down', () => {
    const keys = Array.from({ length: 5_000 }, (_, i) => `flicker_${i}`);
    const segments: SegmentMap = {};

    const onAt = (pct: number) => {
      const cfg = configWithRollout(pct * 1000);
      return new Set(
        keys.filter((key) => evaluate(cfg, { key }, segments, false).value === true),
      );
    };

    const at10 = onAt(10);
    const at25 = onAt(25);
    const backTo10 = onAt(10);

    for (const key of at10) expect(at25.has(key)).toBe(true); // 10% -> 25% only gains
    expect(backTo10.size).toBeLessThanOrEqual(at25.size); // 25% -> 10% only loses
    for (const key of backTo10) expect(at10.has(key)).toBe(true); // and lands back exactly on the 10% set
  });
});

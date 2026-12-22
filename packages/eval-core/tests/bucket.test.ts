import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bucketFor, BUCKET_SPACE } from '../src/bucket.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * M1 golden table — 20 known (flag, salt, key) -> bucket pairs, computed once via
 * bucketFor('new-checkout', '7f3a91c2', key) and committed. These values must never change
 * (Rules §11 item 3): if a refactor changes one, every user in production has just been
 * re-bucketed, and the failing test below is the alarm, not a nuisance.
 */
const GOLDEN_BUCKETS: Record<string, number> = {
  u_known_0: 91430,
  u_known_1: 31252,
  u_known_2: 45534,
  u_known_3: 70487,
  u_known_4: 71120,
  u_known_5: 72044,
  u_known_6: 78856,
  u_known_7: 89082,
  u_known_8: 59746,
  u_known_9: 16785,
  u_known_10: 16569,
  u_known_11: 88610,
  u_known_12: 59869,
  u_known_13: 94242,
  u_known_14: 90937,
  u_known_15: 77375,
  u_known_16: 85106,
  u_known_17: 16720,
  u_known_18: 48708,
  u_known_19: 51036,
};

describe('bucketFor', () => {
  it('M1 — matches the committed golden table for 20 known keys', () => {
    for (const [key, expected] of Object.entries(GOLDEN_BUCKETS)) {
      expect(bucketFor('new-checkout', '7f3a91c2', key)).toBe(expected);
    }
  });

  it('M1 — is deterministic across two separate process invocations', () => {
    const keys = Object.keys(GOLDEN_BUCKETS);
    const helper = path.join(__dirname, 'helpers', 'print-buckets.ts');
    const output = execFileSync('npx', ['tsx', helper, 'new-checkout', '7f3a91c2', ...keys], {
      encoding: 'utf8',
      cwd: path.join(__dirname, '..'),
    });
    const fromChildProcess = new Map(
      output
        .trim()
        .split('\n')
        .map((line) => {
          const [key, bucket] = line.split(':');
          return [key!, Number(bucket)] as const;
        }),
    );

    for (const key of keys) {
      expect(fromChildProcess.get(key)).toBe(bucketFor('new-checkout', '7f3a91c2', key));
      expect(fromChildProcess.get(key)).toBe(GOLDEN_BUCKETS[key]);
    }
  });

  it('is stable for the same inputs called repeatedly', () => {
    for (let i = 0; i < 500; i++) {
      expect(bucketFor('flag-a', 'salt-1', 'u_7')).toBe(bucketFor('flag-a', 'salt-1', 'u_7'));
    }
  });

  it('changes when the flag key changes (so one flag being unlucky does not doom every flag)', () => {
    const a = bucketFor('flag-a', 'same-salt', 'u_7');
    const b = bucketFor('flag-b', 'same-salt', 'u_7');
    expect(a).not.toBe(b);
  });

  it('changes when the salt changes (re-randomisation)', () => {
    const a = bucketFor('flag-a', 'salt-1', 'u_7');
    const b = bucketFor('flag-a', 'salt-2', 'u_7');
    expect(a).not.toBe(b);
  });

  it('always returns a value in [0, 100000)', () => {
    for (let i = 0; i < 5000; i++) {
      const b = bucketFor('flag', 'salt', `u_${i}`);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(BUCKET_SPACE);
    }
  });

  it('T1.3 — distribution is uniform within tolerance (chi-square over 100 bins)', () => {
    // Default N keeps this fast enough for every CI run; docs/PROOFS.md records a 1,000,000-key
    // run (SWITCHBOARD_DISTRIBUTION_N=1000000) done once by hand, per T1.3.
    const n = Number(process.env.SWITCHBOARD_DISTRIBUTION_N ?? 100_000);
    const bins = 100;
    const binSize = BUCKET_SPACE / bins; // 1,000 buckets per bin
    const counts = new Array(bins).fill(0);

    for (let i = 0; i < n; i++) {
      const bucket = bucketFor('distribution-check', 'fixed-salt', `synthetic_user_${i}`);
      counts[Math.floor(bucket / binSize)] += 1;
    }

    const expected = n / bins;
    const chiSquare = counts.reduce((sum, observed) => sum + (observed - expected) ** 2 / expected, 0);

    // 99 degrees of freedom; a uniform hash should land near 99 on average. A generous
    // threshold (chi-square < 200, roughly p > 1e-6) tolerates normal sampling noise while
    // still catching a hash that visibly clusters or has periodic bias.
    expect(chiSquare).toBeLessThan(200);
  });
});

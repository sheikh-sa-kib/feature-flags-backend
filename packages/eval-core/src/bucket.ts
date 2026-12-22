import { murmur3_32 } from './murmur3.js';

export const BUCKET_SPACE = 100_000;

/**
 * Maps a (flag, salt, key) triple to a stable integer in [0, 100000).
 *
 * Each input to the hash exists for a specific reason:
 * - `bucketKey`  — identifies the thing being bucketed (usually the end user). The same
 *                  bucketKey always lands in the same bucket for a given flag+salt, forever.
 * - `flagKey`    — included so a user who is unlucky on one flag's rollout is not unlucky on
 *                  every flag's rollout. Without this, the same ~10% of users would land in
 *                  every early rollout ever run, which both skews experiment data and means
 *                  the same people always get the new thing (or never do).
 * - `salt`       — an explicit re-randomisation lever, stored per flag. Changing it is a
 *                  deliberate, audited action (`salt_change`) that invalidates any running
 *                  rollout/experiment by reassigning everyone to new buckets.
 *
 * Determinism (M1) and monotonicity (M2) both depend on this function being pure: no clock,
 * no randomness, no ambient state. Same three inputs, same output, forever.
 */
export function bucketFor(flagKey: string, salt: string, bucketKey: string): number {
  const hash = murmur3_32(`${flagKey}:${salt}:${bucketKey}`, 0);
  return hash % BUCKET_SPACE;
}

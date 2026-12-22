import { describe, expect, it } from 'vitest';
import { murmur3_32 } from '../src/murmur3.js';

/**
 * Verified against an independent MurmurHash3 x86_32 implementation
 * (murmurhash3js-revisited@3.0.0), not recalled from memory or self-referential. The "a" (seed
 * 0) -> 1009084850 vector also matches the published value cited in
 * docs/ImplementationPlan.md T1.1. If any of these ever needs to change, every bucket in the
 * system is wrong — see Rules §11 item 3.
 */
const VECTORS_SEED_0: Array<[string, number]> = [
  ['', 0],
  ['a', 1009084850],
  ['ab', 2613040991],
  ['abc', 3017643002],
  ['abcd', 1139631978],
  ['abcde', 3902511862],
  ['The quick brown fox jumps over the lazy dog', 776992547],
  ['u_1', 3230119381],
  ['u_42', 1968722957],
  ['new-checkout:7f3a91c2:u_1', 2217771222],
  ['hello world', 1586663183],
  ['1234567890', 839148365],
  ['switchboard', 3763700775],
];

const VECTORS_SEED_42: Array<[string, number]> = [
  ['', 142593372],
  ['a', 3001393763],
  ['ab', 3610054215],
  ['abc', 1313807976],
  ['abcd', 3898664396],
  ['switchboard', 2471739199],
];

describe('murmur3_32', () => {
  it.each(VECTORS_SEED_0)('hashes %j to %i with seed 0', (input, expected) => {
    expect(murmur3_32(input, 0)).toBe(expected);
  });

  it.each(VECTORS_SEED_42)('hashes %j to %i with seed 42', (input, expected) => {
    expect(murmur3_32(input, 42)).toBe(expected);
  });

  it('always returns an unsigned 32-bit integer', () => {
    for (let i = 0; i < 1000; i++) {
      const h = murmur3_32(`key-${i}`, 0);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(0xffffffff);
      expect(Number.isInteger(h)).toBe(true);
    }
  });

  it('is deterministic within a process', () => {
    for (let i = 0; i < 200; i++) {
      const input = `determinism-check-${i}`;
      expect(murmur3_32(input, 0)).toBe(murmur3_32(input, 0));
    }
  });

  it('handles multi-byte UTF-8 input without throwing', () => {
    expect(() => murmur3_32('héllo wörld 日本語 🎉', 0)).not.toThrow();
    expect(murmur3_32('héllo wörld 日本語 🎉', 0)).toBe(murmur3_32('héllo wörld 日本語 🎉', 0));
  });
});

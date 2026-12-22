/**
 * MurmurHash3 (x86, 32-bit), seed 0 by default.
 *
 * Reference algorithm (Austin Appleby, public domain). Verified against an independent
 * implementation for correctness — see tests/murmur3.test.ts for the vector list, including
 * the published "a" (seed 0) -> 1009084850 vector.
 *
 * Zero runtime dependencies: `TextEncoder` is a JS/DOM built-in in both Node 20+ and every
 * evergreen browser, not a package.
 */

const C1 = 0xcc9e2d51;
const C2 = 0x1b873593;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

export function murmur3_32(input: string, seed = 0): number {
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  const nblocks = len >>> 2;

  let h1 = seed >>> 0;

  for (let i = 0; i < nblocks; i++) {
    const offset = i * 4;
    let k1 =
      (bytes[offset]! |
        (bytes[offset + 1]! << 8) |
        (bytes[offset + 2]! << 16) |
        (bytes[offset + 3]! << 24)) >>> 0;

    k1 = Math.imul(k1, C1) >>> 0;
    k1 = rotl32(k1, 15) >>> 0;
    k1 = Math.imul(k1, C2) >>> 0;

    h1 ^= k1;
    h1 = rotl32(h1, 13) >>> 0;
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }

  // Tail — remaining 0..3 bytes after the last full block.
  let k1 = 0;
  const tailStart = nblocks * 4;
  const remainder = len & 3;
  if (remainder === 3) k1 ^= bytes[tailStart + 2]! << 16;
  if (remainder >= 2) k1 ^= bytes[tailStart + 1]! << 8;
  if (remainder >= 1) {
    k1 ^= bytes[tailStart]!;
    k1 = Math.imul(k1, C1) >>> 0;
    k1 = rotl32(k1, 15) >>> 0;
    k1 = Math.imul(k1, C2) >>> 0;
    h1 ^= k1;
  }

  // Finalization mix — force all bits of a hash block to avalanche.
  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}

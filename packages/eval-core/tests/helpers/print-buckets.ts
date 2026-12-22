// Run in a separate process (via tsx) so bucket.test.ts can prove M1's "same inputs, same
// bucket, across two separate process invocations" — not just within one Node process, where a
// bug could theoretically be masked by shared module state.
import { bucketFor } from '../../src/bucket.js';

const [, , flagKey, salt, ...keys] = process.argv;
if (!flagKey || !salt) {
  console.error('usage: print-buckets.ts <flagKey> <salt> <key...>');
  process.exit(1);
}

for (const key of keys) {
  console.log(`${key}:${bucketFor(flagKey, salt, key)}`);
}

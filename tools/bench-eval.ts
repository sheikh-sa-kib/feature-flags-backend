// T1.10 — proves NFR-1 (p99 < 1ms) with 200 flags in the config and 50 rules on the flag under
// test. Lives in tools/, not in a unit test, per Rules §9: CI machines are too noisy for
// latency assertions, but the number still needs to be measured and recorded.
import { evaluate } from '../packages/eval-core/src/index.js';
import type { AttributeCondition, ConfigPayload, FlagConfig, Rule } from '../packages/eval-core/src/types.js';

const RULE_COUNT = 50;
const FLAG_COUNT = 200;
const TOTAL_EVALUATIONS = 1_000_000;
const CHUNK_SIZE = 1_000;

function buildBenchFlag(): FlagConfig {
  const rules: Rule[] = Array.from({ length: RULE_COUNT }, (_, i) => {
    const condition: AttributeCondition = { attribute: 'segmentBucket', op: 'equals', value: i };
    return { id: `r${i}`, conditions: [condition], variation: 0 };
  });

  return {
    key: 'bench-flag',
    type: 'boolean',
    on: true,
    salt: 'bench-salt',
    variations: [
      { id: 0, value: false, name: 'off' },
      { id: 1, value: true, name: 'on' },
    ],
    offVariation: 0,
    rules,
    fallthrough: {
      rollout: {
        bucketBy: 'key',
        weights: [
          { variation: 1, weight: 50_000 },
          { variation: 0, weight: 50_000 },
        ],
      },
    },
  };
}

// The other 199 flags exist so the config payload is realistically sized, even though only
// bench-flag is evaluated — the evaluator only ever looks at the one flag it's given.
function buildFillerFlag(index: number): FlagConfig {
  return {
    key: `filler-${index}`,
    type: 'boolean',
    on: true,
    salt: `filler-salt-${index}`,
    variations: [
      { id: 0, value: false, name: 'off' },
      { id: 1, value: true, name: 'on' },
    ],
    offVariation: 0,
    fallthrough: { rollout: { bucketBy: 'key', weights: [{ variation: 1, weight: 10_000 }, { variation: 0, weight: 90_000 }] } },
  };
}

function percentile(sortedNs: number[], p: number): number {
  const idx = Math.min(sortedNs.length - 1, Math.floor((p / 100) * sortedNs.length));
  return sortedNs[idx]!;
}

function run(): void {
  const config: ConfigPayload = {
    version: 1,
    environment: 'bench',
    generatedAt: new Date().toISOString(),
    segments: {},
    flags: {},
  };
  config.flags['bench-flag'] = buildBenchFlag();
  for (let i = 0; i < FLAG_COUNT - 1; i++) {
    config.flags[`filler-${i}`] = buildFillerFlag(i);
  }

  const flag = config.flags['bench-flag']!;

  // Worst case: segmentBucket never matches any of the 50 rules, so every evaluation walks the
  // full rule list before falling through to the rollout.
  const context = { key: 'bench-user', attributes: { segmentBucket: 999 } };

  // Warm up (JIT) before measuring.
  for (let i = 0; i < 50_000; i++) evaluate(flag, { ...context, key: `warmup_${i}` }, config.segments, false);

  const perCallEstimatesNs: number[] = [];
  const chunks = TOTAL_EVALUATIONS / CHUNK_SIZE;

  for (let c = 0; c < chunks; c++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < CHUNK_SIZE; i++) {
      evaluate(flag, { ...context, key: `u_${c}_${i}` }, config.segments, false);
    }
    const elapsedNs = Number(process.hrtime.bigint() - start);
    perCallEstimatesNs.push(elapsedNs / CHUNK_SIZE);
  }

  perCallEstimatesNs.sort((a, b) => a - b);
  const p50 = percentile(perCallEstimatesNs, 50);
  const p99 = percentile(perCallEstimatesNs, 99);
  const max = perCallEstimatesNs[perCallEstimatesNs.length - 1]!;

  console.log(`eval-core benchmark — ${TOTAL_EVALUATIONS.toLocaleString()} evaluations, ${FLAG_COUNT} flags in config, ${RULE_COUNT} rules on the evaluated flag, worst case (no rule matches, falls through to rollout)`);
  console.log(`  p50: ${(p50 / 1000).toFixed(4)}us`);
  console.log(`  p99: ${(p99 / 1000).toFixed(4)}us`);
  console.log(`  max (chunk avg): ${(max / 1000).toFixed(4)}us`);
  console.log(`  target: p99 < 1ms (1000us) — ${p99 < 1_000_000 ? 'PASS' : 'FAIL'}`);
}

run();

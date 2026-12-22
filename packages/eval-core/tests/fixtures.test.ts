import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateInConfig } from '../src/evaluate.js';
import type { ConfigPayload, EvalContext, EvalReason } from '../src/types.js';

/**
 * A single runner drives fixtures/evaluation.json — THE CONTRACT (TechSpec §7). Adding a new
 * implementation (an SDK, a server-side evaluator) means adding a runner over this same file,
 * never a new fixture file (Rules §9).
 */

interface FixtureCase {
  name: string;
  config: string;
  flag: string;
  context: EvalContext;
  fallback: unknown;
  expect: {
    value: unknown;
    reason: EvalReason;
    ruleId?: string;
    bucket?: number;
  };
}

interface FixtureFile {
  configs: Record<string, ConfigPayload>;
  cases: FixtureCase[];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, '..', 'fixtures', 'evaluation.json');
const fixture: FixtureFile = JSON.parse(readFileSync(fixturePath, 'utf8'));

describe(`fixtures/evaluation.json (${fixture.cases.length} cases)`, () => {
  it.each(fixture.cases)('$name', (testCase) => {
    const config = fixture.configs[testCase.config];
    expect(config, `config "${testCase.config}" must exist in the fixture file`).toBeDefined();

    const result = evaluateInConfig(config!, testCase.flag, testCase.context, testCase.fallback);

    expect(result.value).toEqual(testCase.expect.value);
    expect(result.reason).toBe(testCase.expect.reason);
    if (testCase.expect.ruleId !== undefined) {
      expect(result.ruleId).toBe(testCase.expect.ruleId);
    }
    if (testCase.expect.bucket !== undefined) {
      expect(result.bucket).toBe(testCase.expect.bucket);
    }
  });

  it('covers every category required by TechSpec §7', () => {
    const names = fixture.cases.map((c) => c.name).join(' | ');
    expect(fixture.cases.length).toBeGreaterThanOrEqual(70);
    expect(names).toMatch(/off/);
    expect(names).toMatch(/target/);
    expect(names).toMatch(/rule ordering/);
    expect(names).toMatch(/segment/);
    expect(names).toMatch(/bucketBy/);
    expect(names).toMatch(/golden bucket/);
    expect(names).toMatch(/weights of 0/);
    expect(names).toMatch(/single-variation/);
    expect(names).toMatch(/unknown flag/);
    expect(names).toMatch(/malformed/);
  });
});

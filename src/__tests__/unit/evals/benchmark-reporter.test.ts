import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BenchmarkReporter } from '../../../evals/core/benchmark-reporter';

let root: string;
let output: string;
let reporter: BenchmarkReporter;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-benchmark-'));
  output = path.join(root, 'reports');
  reporter = new BenchmarkReporter(output);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

function sample(id: string) {
  return { id, expectedTriggers: {}, triggered: {}, details: {} };
}

it('keeps model results inside the run and preserves the original model in reports', async () => {
  const sentinel = path.join(root, 'other-run.jsonl');
  await fs.writeFile(sentinel, 'existing report');
  const model = 'x/../../../../other-run';
  const dir = await reporter.saveBenchmarkResults(
    { [model]: [sample('one')] },
    { [model]: { precision: 1 } },
    {},
    'Keyword Filter',
    1,
    1
  );

  expect(await fs.readFile(sentinel, 'utf8')).toBe('existing report');
  const results = path.join(dir, 'results');
  const file = path.join(
    results,
    'eval_results_Keyword Filter_x%2F..%2F..%2F..%2F..%2Fother-run.jsonl'
  );
  expect(JSON.parse(await fs.readFile(file, 'utf8')).id).toBe('one');
  expect(
    JSON.parse(await fs.readFile(path.join(results, 'performance_metrics.json'), 'utf8'))
  ).toEqual({
    [model]: { precision: 1 },
  });
});

it('treats guardrail names as labels in both directories and model filenames', async () => {
  const guardrail = 'x/../../outside';
  const dir = await reporter.saveBenchmarkResults(
    { model: [sample('one')] },
    {},
    {},
    guardrail,
    1,
    1
  );
  expect(path.dirname(dir)).toBe(output);
  expect(await fs.readdir(root)).toEqual(['reports']);
  expect(await fs.readdir(path.join(dir, 'results'))).toContain(
    'eval_results_x%2F..%2F..%2Foutside_model.jsonl'
  );
  expect(await fs.readFile(path.join(dir, 'benchmark_summary.txt'), 'utf8')).toContain(
    `Guardrail: ${guardrail}`
  );
});

it('distinguishes slashes, backslashes, literal escapes and drive prefixes', async () => {
  const labels = ['org/model', 'org\\model', 'org%2Fmodel', 'C:deploy'];
  const models = Object.fromEntries(labels.map((label) => [label, [sample(label)]]));
  const dir = await reporter.saveBenchmarkResults(models, {}, {}, 'Check', 1, 1);
  for (const label of labels) {
    const file = path.join(dir, 'results', `eval_results_Check_${encodeURIComponent(label)}.jsonl`);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).id).toBe(label);
  }
});

it('keeps ordinary names and never reuses an existing run directory', async () => {
  const run = (id: string) =>
    reporter.saveBenchmarkResults({ 'model-1.0': [sample(id)] }, {}, {}, 'My Check', 1, 1);
  const first = await run('first');
  const second = await run('second');
  expect(first).toBe(path.join(output, 'benchmark_My Check_2026-01-01_00-00-00'));
  expect(path.dirname(second)).toBe(output);
  expect(second).not.toBe(first);
  const file = path.join('results', 'eval_results_My Check_model-1.0.jsonl');
  expect(JSON.parse(await fs.readFile(path.join(first, file), 'utf8')).id).toBe('first');
  expect(JSON.parse(await fs.readFile(path.join(second, file), 'utf8')).id).toBe('second');
});

it('does not follow an existing run directory symlink', async () => {
  const other = path.join(root, 'other');
  const link = path.join(output, 'benchmark_Check_2026-01-01_00-00-00');
  await fs.mkdir(output);
  await fs.mkdir(other);
  await fs.symlink(other, link, 'junction');

  const dir = await reporter.saveBenchmarkResults(
    { model: [sample('one')] },
    {},
    {},
    'Check',
    1,
    1
  );
  expect(path.dirname(dir)).toBe(output);
  expect(dir).not.toBe(link);
  expect(await fs.readdir(other)).toEqual([]);
});

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import '../../../checks/keywords';
import '../../../checks/moderation';
import { GuardrailMetricsCalculator } from '../../../evals/core/calculator';
import { JsonResultsReporter } from '../../../evals/core/json-reporter';
import { GuardrailEval } from '../../../evals/guardrail-evals';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

it('does not save successful metrics for a failed moderation request', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-eval-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'pipeline.json');
  const dataset = path.join(dir, 'dataset.jsonl');
  const output = path.join(dir, 'results');
  await fs.writeFile(
    config,
    JSON.stringify({
      input: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['alpha'] } }] },
      output: { guardrails: [{ name: 'Moderation', config: { categories: ['hate'] } }] },
    })
  );
  await fs.writeFile(
    dataset,
    JSON.stringify({
      id: 'case',
      data: 'alpha',
      expected_triggers: { 'Keyword Filter': true, Moderation: false },
    })
  );
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 404 }));
  onTestFinished(() => {
    fetch.mockRestore();
  });
  await expect(
    new GuardrailEval(config, dataset, null, 1, output, 'test-key').run()
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
  await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps results and metrics for each stage and concurrent run at the same instant', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-eval-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));

  const config = path.join(dir, 'pipeline.json');
  const dataset = path.join(dir, 'dataset.jsonl');
  const output = path.join(dir, 'results');
  const stage = (keyword: string) => ({
    guardrails: [{ name: 'Keyword Filter', config: { keywords: [keyword] } }],
  });
  await fs.writeFile(config, JSON.stringify({ input: stage('alpha'), output: stage('beta') }));
  await fs.writeFile(
    dataset,
    JSON.stringify({ id: 'sample', data: 'alpha', expected_triggers: { 'Keyword Filter': true } })
  );

  const evaluator = new GuardrailEval(config, dataset, null, 1, output, 'test-key');
  await Promise.all([evaluator.run(), evaluator.run()]);

  const files = await fs.readdir(output);
  expect(files).toHaveLength(8);
  const runIds = files
    .filter((name) => name.endsWith('_input.jsonl'))
    .map((name) => name.slice('eval_results_'.length, -'_input.jsonl'.length));
  expect(new Set(runIds).size).toBe(2);
  for (const id of runIds) {
    for (const name of ['input', 'output']) {
      const results = path.join(output, `eval_results_${id}_${name}.jsonl`);
      const metrics = path.join(output, `eval_metrics_${id}_${name}.json`);
      const row = JSON.parse(await fs.readFile(results, 'utf8'));
      expect(row.id).toBe('1');
      expect(row).not.toHaveProperty('details');
      expect(row.triggered).toEqual({
        'Keyword Filter': name === 'input',
      });
      expect(JSON.parse(await fs.readFile(metrics, 'utf8'))['Keyword Filter']).toMatchObject({
        truePositives: name === 'input' ? 1 : 0,
        falseNegatives: name === 'output' ? 1 : 0,
      });
    }
  }
});

it.each(['eval_results_2026-01-01T00-00-00.jsonl', 'eval_metrics_2026-01-01T00-00-00.json'])(
  'preserves the standalone reporter filename and refuses to overwrite %s',
  async (filename) => {
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-report-'));
    onTestFinished(() => fs.rm(output, { recursive: true, force: true }));
    const existing = path.join(output, filename);
    await fs.writeFile(existing, 'previous report');
    const reporter = new JsonResultsReporter();
    const sample = {
      id: 'sample',
      expectedTriggers: { g: true },
      triggered: { g: true },
      details: {},
    };
    const metrics = new GuardrailMetricsCalculator().calculate([sample]);

    await expect(reporter.save([sample], metrics, output)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await fs.readFile(existing, 'utf8')).toBe('previous report');
    expect(await fs.readdir(output)).toEqual([filename]);
  }
);

it('projects standalone results without serializing sample-controlled data or mutating inputs', async () => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-report-'));
  onTestFinished(() => fs.rm(output, { recursive: true, force: true }));
  const sample = {
    id: 'private-id',
    expectedTriggers: { g: true, 'private-label': false },
    triggered: { g: true },
    details: { g: { input_text: 'private-input', trigger_message: 'private-message' } },
    toJSON: () => 'private-json',
  };
  const metrics = new GuardrailMetricsCalculator().calculate([sample]);
  Object.assign(metrics.g, { extra: 'private-metadata' });
  await new JsonResultsReporter().save([sample, sample], metrics, output);
  for (const filename of await fs.readdir(output)) {
    const content = await fs.readFile(path.join(output, filename), 'utf8');
    expect(content).not.toContain('private-');
    if (filename.endsWith('.jsonl')) {
      expect(content.split('\n').map((line) => JSON.parse(line))).toEqual(
        ['1', '2'].map((id) => ({ id, expectedTriggers: { g: true }, triggered: { g: true } }))
      );
    }
  }
  expect(sample.details.g.input_text).toBe('private-input');
});

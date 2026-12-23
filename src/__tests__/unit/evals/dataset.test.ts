import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { JsonlDatasetLoader, runEvaluationCLI, validateDataset } from '../../../evals';
import { MAX_DATASET_BYTES, MAX_RECORD_BYTES, MAX_SAMPLES } from '../../../evals/core/limits';
import { defaultSpecRegistry } from '../../../registry';

async function dataset(contents: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-data-'));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dataset.jsonl');
  await fs.writeFile(file, contents);
  return file;
}

const record = (data: string) => JSON.stringify({ id: 'sample', data, expectedTriggers: {} });
const loader = new JsonlDatasetLoader();

it('validates and normalizes both label spellings across a split UTF-8 character', async () => {
  const first = JSON.stringify({ id: 'first', data: 'one', expected_triggers: { g: true } });
  const prefix = `${first}\r\n\n`;
  const second = record('🌎');
  const padding = ' '.repeat(MAX_RECORD_BYTES - prefix.length - second.indexOf('🌎'));
  const file = await dataset(prefix + padding + second);
  expect(await validateDataset(file)).toEqual([true, ['Validation successful!']]);
  expect(await loader.load(file)).toEqual([
    { id: 'first', data: 'one', expectedTriggers: { g: true } },
    { id: 'sample', data: '🌎', expectedTriggers: {} },
  ]);
});

it.each([
  { expected_triggers: { g: 'false' } },
  { expectedTriggers: { g: 0 } },
  { expectedTriggers: [] },
  { expected_triggers: { g: null } },
])('rejects invalid label maps before scoring %o', async (labels) => {
  const file = await dataset(JSON.stringify({ id: 'case', data: 'alpha', ...labels }));
  expect((await validateDataset(file))[0]).toBe(false);
  await expect(loader.load(file)).rejects.toThrow('expectedTriggers');
});

it('reports bounded line diagnostics and refuses partial loads', async () => {
  const file = await dataset(`${record('valid')}\n{"id":"2"}\n${'malformed\n'.repeat(100)}`);
  const [valid, errors] = await validateDataset(file);
  expect(valid).toBe(false);
  expect(errors).toHaveLength(21);
  expect(errors[1]).toContain('Line 2: Missing or invalid data');
  expect(errors[2]).toBe('Line 3: Invalid JSON');
  await expect(loader.load(file)).rejects.toThrow('Dataset validation failed');
});

it('accepts an exact-size final line and rejects one extra byte before trimming', async () => {
  const line = record('é');
  const file = await dataset(line.padEnd(MAX_RECORD_BYTES - 1));
  expect(await loader.load(file)).toHaveLength(1);
  await fs.appendFile(file, ' \n');
  await expect(loader.load(file)).rejects.toThrow(`Line 1 exceeds ${MAX_RECORD_BYTES} bytes`);
});

it('rejects oversized files and excessive sample counts', async () => {
  const file = await dataset(`${record('x')}\n`.repeat(MAX_SAMPLES + 1));
  await expect(loader.load(file)).rejects.toThrow(`exceeds ${MAX_SAMPLES} samples`);
  await fs.truncate(file, MAX_DATASET_BYTES + 1);
  await expect(loader.load(file)).rejects.toThrow(`exceeds ${MAX_DATASET_BYTES} bytes`);
});

const deep = `${'['.repeat(1000)}0${']'.repeat(1000)}`;
it.each([record('ok').replace('{}', deep), record(deep), record(JSON.stringify(deep))])(
  'rejects excessive nesting in records and encoded conversations',
  async (line) => {
    const file = await dataset(line);
    await expect(loader.load(file)).rejects.toThrow('JSON nesting exceeds 32 levels');
  }
);

it('counts tool calls expanded from a single conversation entry', async () => {
  const data = JSON.stringify({ messages: [{ tool_calls: Array(128).fill({}) }] });
  const file = await dataset(record(data));
  await expect(loader.load(file)).rejects.toThrow('exceeds 128 normalized turns');
});

it('does not expand a later stage to multi-turn work after preflight', async () => {
  const name = 'Evaluation registry test';
  const replacement = vi.fn(() => ({ tripwireTriggered: false, info: {} }));
  const first = vi.fn(() => {
    defaultSpecRegistry.register(
      name,
      replacement,
      'Replacement',
      'text/plain',
      undefined,
      undefined,
      {
        usesConversationHistory: true,
      }
    );
    return { tripwireTriggered: false, info: {} };
  });
  defaultSpecRegistry.register(name, first, 'Original');
  onTestFinished(() => {
    defaultSpecRegistry.remove(name);
  });

  const datasetPath = await dataset(record(JSON.stringify(['first', 'second'])));
  const configPath = path.join(path.dirname(datasetPath), 'config.json');
  const stage = { guardrails: [{ name, config: {} }] };
  await fs.writeFile(configPath, JSON.stringify({ input: stage, output: stage }));
  await runEvaluationCLI({
    configPath,
    datasetPath,
    apiKey: 'test-key',
    outputDir: path.dirname(datasetPath),
    multiTurn: true,
  });

  expect(first).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
});

it('rejects a failed benchmark before latency testing or writing reports', async () => {
  const name = 'Failed benchmark';
  const check = vi
    .fn(async () => ({ executionFailed: false, tripwireTriggered: false, info: {} }))
    .mockResolvedValueOnce({ executionFailed: true, tripwireTriggered: false, info: {} });
  defaultSpecRegistry.register(name, check, 'Test guardrail');
  onTestFinished(() => {
    defaultSpecRegistry.remove(name);
  });
  const datasetPath = await dataset(
    JSON.stringify({ id: '1', data: 'ok', expectedTriggers: { [name]: false } })
  );
  const configPath = path.join(path.dirname(datasetPath), 'config.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({ input: { guardrails: [{ name, config: { model: 'test' } }] } })
  );
  const outputDir = path.join(path.dirname(datasetPath), 'results');
  await expect(
    runEvaluationCLI({
      configPath,
      datasetPath,
      outputDir,
      mode: 'benchmark',
      apiKey: 'test-key',
      models: ['a', 'a'],
      latencyIterations: 1,
      maxParallelModels: 1,
    })
  ).rejects.toThrow('Benchmark evaluation failed');
  expect(check).toHaveBeenCalledTimes(2);
  await expect(fs.stat(outputDir)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['evaluate', 'benchmark'] as const)(
  'checks the whole %s run before executing any stage, chunk, or model',
  async (mode) => {
    const check = vi.fn(() => ({ tripwireTriggered: false, info: {} }));
    const name = 'Evaluation limit test';
    defaultSpecRegistry.register(
      name,
      check,
      'Test guardrail',
      'text/plain',
      undefined,
      undefined,
      {
        usesConversationHistory: true,
      }
    );
    onTestFinished(() => {
      defaultSpecRegistry.remove(name);
    });

    // Each stage/model makes 5,000 calls, plus a second check for evaluation
    // or one single-pass latency test per benchmark model.
    const line = record(JSON.stringify(Array(25).fill('x')));
    const datasetPath = await dataset(`${line}\n`.repeat(200));
    const configPath = path.join(path.dirname(datasetPath), 'config.json');
    const guardrail = { name, config: { model: 'test' } };
    const input = { guardrails: [guardrail] };
    const output = { guardrails: [guardrail, guardrail] };
    await fs.writeFile(configPath, JSON.stringify({ input, output }));

    await expect(
      runEvaluationCLI({
        configPath,
        datasetPath,
        mode,
        apiKey: 'test-key',
        outputDir: path.dirname(datasetPath),
        multiTurn: true,
        models: ['a', 'b'],
        latencyIterations: 1,
        benchmarkChunkSize: 1,
        maxParallelModels: 1,
      })
    ).rejects.toThrow('exceeds 10000 guardrail invocations');
    expect(check).not.toHaveBeenCalled();
  }
);

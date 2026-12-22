import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GuardrailEval } from '../../../evals/guardrail-evals';

describe('evaluation provider credentials', () => {
  const provider = 'https://provider.invalid';
  function client(key: string | null, baseUrl: string | null = null, azure: string | null = null) {
    const evaluator = new GuardrailEval(
      'config.json',
      'test.jsonl',
      null,
      1,
      'results',
      key,
      baseUrl,
      azure
    );
    return evaluator['_createContext']().guardrailLlm;
  }

  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-test');
    vi.stubEnv('OPENAI_ADMIN_KEY', 'ambient-admin');
    vi.stubEnv('OPENAI_ORG_ID', 'ambient-org');
    vi.stubEnv('OPENAI_PROJECT_ID', 'ambient-project');
    vi.stubEnv('OPENAI_BASE_URL', undefined);
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('reserves OpenAI credentials for the default destination', () => {
    expect(client(null)).toMatchObject({
      apiKey: 'ambient-test',
      baseURL: 'https://api.openai.com/v1',
    });
    expect(client('explicit-test').apiKey).toBe('explicit-test');
    vi.stubEnv('GUARDRAILS_EVAL_API_KEY', 'cli-only');
    expect(() => client(null, provider)).toThrow('explicit');
    expect(() => client(null, null, provider)).toThrow('explicit');
    expect(() => client('   ', provider)).toThrow('explicit');
    expect(() => client('test', provider, provider)).toThrow('Choose');
    vi.stubEnv('OPENAI_BASE_URL', provider);
    expect(() => client(null)).toThrow('OPENAI_BASE_URL');
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Authorization: Bearer ambient-header');
    expect(() => client('test', provider)).toThrow('OPENAI_CUSTOM_HEADERS');
    expect(() => client('test', null, provider)).toThrow('OPENAI_CUSTOM_HEADERS');
  });

  it.each([true, false])(
    'sends only the explicit provider credential (Azure %s)',
    async (azure) => {
      vi.stubEnv('OPENAI_BASE_URL', 'https://other.invalid');
      vi.stubEnv('AZURE_OPENAI_API_KEY', 'ambient-azure');
      const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
        Response.json({ results: [] })
      );
      vi.stubGlobal('fetch', fetch);
      const sdk = azure ? client('test-key', null, provider) : client('test-key', provider);
      await sdk.moderations.create({ input: 'synthetic' });
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.calls[0];
      expect(new URL(url).origin).toBe(provider);
      expect(init.redirect).toBe(azure ? 'manual' : 'error');
      const headers = new Headers(init.headers);
      expect(headers.get(azure ? 'api-key' : 'authorization')).toBe(
        azure ? 'test-key' : 'Bearer test-key'
      );
      expect(Array.from(headers.values()).join(' ')).not.toContain('ambient-');
    }
  );
});

it.each([
  ['--api-key', 'private-value'],
  ['--api-key=private-value'],
  ['--base-url', 'https://provider.invalid'],
  ['--azure-endpoint', 'https://provider.invalid'],
])('rejects unsafe CLI configuration %s without echoing the secret', (...args) => {
  const result = spawnSync(
    process.execPath,
    ['dist/cli.js', 'eval', '--config-path', 'config', '--dataset-path', 'test', ...args],
    {
      encoding: 'utf8',
      env: { OPENAI_API_KEY: 'ambient-test' },
    }
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('GUARDRAILS_EVAL_API_KEY');
  expect(result.stdout + result.stderr).not.toMatch(/private-value|ambient-test/);
});

it.each([
  ['--batch-size', '--base-url', 'https://provider.invalid'],
  ['--azure-api-version', '--azure-endpoint', 'https://provider.invalid'],
  ['--output-dir', '--base-url=https://provider.invalid'],
])('rejects a missing value for %s before resolving the provider', (...args) => {
  const result = spawnSync(
    process.execPath,
    ['dist/cli.js', 'eval', '--config-path', 'config', '--dataset-path', 'test', ...args],
    {
      encoding: 'utf8',
      env: { OPENAI_API_KEY: 'ambient-test', GUARDRAILS_EVAL_API_KEY: 'alternate-test' },
    }
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Missing value for an option');
  expect(result.stdout + result.stderr).not.toMatch(
    /ambient-test|alternate-test|Evaluation failed/
  );
});

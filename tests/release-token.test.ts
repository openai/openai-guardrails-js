import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('node:crypto', () => ({
  sign: vi.fn(() => Buffer.from('test-signature')),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each(['version', 'publish'])(
  'limits the %s installation token to the repository and masks it',
  async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'release-app-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const output = join(directory, 'outputs');
    vi.stubEnv('GITHUB_REPOSITORY', 'openai/openai-guardrails-js');
    vi.stubEnv('GITHUB_OUTPUT', output);
    vi.stubEnv('CLIENT_ID', 'fixture');
    vi.stubEnv('PRIVATE_KEY', 'test-only');
    vi.stubEnv('MODE', mode);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 42 }))
      .mockResolvedValueOnce(Response.json({ token: 'fixture-token' }));
    vi.stubGlobal('fetch', fetch);

    await import('../scripts/release-token.mjs');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/openai/openai-guardrails-js/installation'
    );
    const [url, options] = fetch.mock.calls[1];
    expect(url).toBe('https://api.github.com/app/installations/42/access_tokens');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(options.body)).toEqual({
      repositories: ['openai-guardrails-js'],
      permissions:
        mode === 'version' ? { contents: 'write', pull_requests: 'write' } : { contents: 'write' },
    });
    expect(log.mock.calls).toEqual([['::add-mask::fixture-token']]);
    expect(readFileSync(output, 'utf8')).toBe('token=fixture-token\n');
  }
);

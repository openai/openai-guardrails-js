import { beforeEach, describe, expect, it, vi } from 'vitest';

const expectedOrder = [
  'Keyword Filter',
  'URL Filter',
  'Moderation',
  'Contains PII',
  'NSFW Text',
  'Hallucination Detection',
  'Competitors',
  'Jailbreak',
  'Secret Keys',
  'Off Topic Prompts',
  'Custom Prompt Check',
  'Prompt Injection Detection',
];

describe('built-in registration order', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('validates URL Filter settings at instantiation and keeps context independent', async () => {
    const { UrlsConfig, UrlsContext } = await import('../../checks/urls');
    const { defaultSpecRegistry } = await import('../../registry');
    const { instantiateGuardrails } = await import('../../runtime');
    const name = 'URL Filter';
    const spec = defaultSpecRegistry.get(name);
    expect(spec?.configSchema).toBe(UrlsConfig);
    expect(spec?.ctxRequirements).toBe(UrlsContext);

    for (const config of [
      { block_userinfo: 'false' },
      { allow_subdomains: 1 },
      { url_allow_list: 'example.test' },
      { allowed_schemes: [] },
    ]) {
      await expect(instantiateGuardrails({ guardrails: [{ name, config }] })).rejects.toThrow(
        "Failed to instantiate guardrail 'URL Filter'"
      );
    }

    const [defaults, custom] = await instantiateGuardrails({
      guardrails: [
        { name, config: {} },
        { name, config: { allowed_schemes: 'HTTP:', url_allow_list: ['example.test'] } },
      ],
    });
    expect(defaults.config).toEqual(UrlsConfig.parse({}));
    expect((await defaults.run({}, 'http://example.test')).tripwireTriggered).toBe(true);
    expect((await custom.run({}, 'http://example.test')).tripwireTriggered).toBe(false);
  });

  it.each([
    ['checks barrel', () => import('../../checks')],
    ['package entry point', () => import('../../index')],
  ] as const)('preserves catalog order through the %s', async (_name, load) => {
    await load();
    const { defaultSpecRegistry } = await import('../../registry');

    expect(defaultSpecRegistry.all().map((spec) => spec.name)).toEqual(expectedOrder);
    expect(defaultSpecRegistry.metadata().map((metadata) => metadata.name)).toEqual(expectedOrder);
    expect(defaultSpecRegistry.get_all().map((spec) => spec.name)).toEqual(expectedOrder);
    expect(defaultSpecRegistry.get_all_metadata().map((metadata) => metadata.name)).toEqual(
      expectedOrder
    );
  });
});

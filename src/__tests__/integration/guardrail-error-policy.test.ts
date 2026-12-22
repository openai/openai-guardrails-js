import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { GuardrailsAzureOpenAI, GuardrailsOpenAI, GuardrailTripwireTriggered } = createRequire(
  import.meta.url
)('../../..') as typeof import('../../index');

const model = 'protected-model';
const messages = [{ role: 'user' as const, content: 'hello' }];
const judge = { model: 'check-model', confidence_threshold: 1 };
const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
const completion = (content: string, finish_reason = 'stop') =>
  Response.json({ choices: [{ finish_reason, message: { role: 'assistant', content } }], usage });

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe.each(['openai', 'azure'])('%s guardrail error policy', (provider) => {
  async function setup(
    stage: 'pre_flight' | 'input' | 'output',
    judgeResponse: () => Response,
    strict?: boolean,
    name = 'NSFW Text'
  ) {
    const config = { [stage]: { guardrails: [{ name, config: judge }] } };
    const dispatch = vi.fn(() => completion('answer'));
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.model === judge.model ? judgeResponse() : dispatch();
    });
    const options = { apiKey: 'test-key', maxRetries: 0, fetch };
    const client =
      provider === 'azure'
        ? await GuardrailsAzureOpenAI.create(
            config,
            {
              ...options,
              endpoint: 'https://example.openai.azure.com',
              apiVersion: '2025-01-01-preview',
            },
            strict
          )
        : await GuardrailsOpenAI.create(config, options, strict);
    return { client, dispatch, fetch };
  }

  it.each(['pre_flight', 'input'] as const)(
    'stops guarded dispatch when %s fails even with suppressed tripwires',
    async (stage) => {
      const { client, dispatch, fetch } = await setup(stage, () => completion('invalid'));
      const guarded = client.withOptions({}).guardrails;
      await expect(
        guarded.chat.completions.create({ model, messages, suppressTripwire: true })
      ).rejects.toThrow('malformed JSON');
      await expect(
        guarded.responses.create({ model, input: 'hello', stream: true, suppressTripwire: true })
      ).rejects.toThrow('malformed JSON');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it('rejects failed output checks by default', async () => {
    const { client, dispatch } = await setup('output', () => completion('{}'));
    await expect(client.chat.completions.create({ model, messages })).rejects.toThrow(
      'LLM response validation failed'
    );
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('preserves explicit reporting mode on clones', async () => {
    const { client, dispatch } = await setup('input', () => completion('invalid'), false);
    const response = await client
      .withOptions({})
      .guardrails.chat.completions.create({ model, messages });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(response.guardrail_results.input).toMatchObject([
      { executionFailed: true, tripwireTriggered: false, info: { token_usage: usage } },
    ]);
  });

  it.each([undefined, false])(
    'keeps a provider filter code as a tripwire with raiseGuardrailErrors=%s',
    async (strict) => {
      const { client, dispatch } = await setup(
        'input',
        () =>
          Response.json(
            { error: { code: 'content_filter', message: 'Filtered' } },
            { status: 400 }
          ),
        strict
      );
      await expect(client.responses.create({ model, input: 'hello' })).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      expect(dispatch).not.toHaveBeenCalled();
      const response = await client.guardrails.chat.completions.create({
        model,
        messages,
        suppressTripwire: true,
      });
      expect(dispatch).toHaveBeenCalledOnce();
      const [result] = response.guardrail_results.input;
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info).toMatchObject({ flagged: true, confidence: 1, third_party_filter: true });
      expect(result.executionFailed).not.toBe(true);
      expect(result.originalException).toBeUndefined();
    }
  );

  it('prioritizes a filtered finish reason over a partial verdict', async () => {
    const { client, dispatch } = await setup(
      'input',
      () => completion('{"flagged":false,"confidence":1}', 'content_filter'),
      false,
      'Jailbreak'
    );
    await expect(client.chat.completions.create({ model, messages })).rejects.toMatchObject({
      name: 'GuardrailTripwireTriggered',
      guardrailResult: { info: { third_party_filter: true, token_usage: usage } },
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

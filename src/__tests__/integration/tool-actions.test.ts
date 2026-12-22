import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { GuardrailsOpenAI, GuardrailTripwireTriggered } =
  require('../../..') as typeof import('../../index');

const goal = 'Look up the schedule';
const first = '{"details":[{"note":"first","email":"fixture@example.org"}]}';
const middle = 'middle: free-form input';
const last = String.raw`{"note":"last","nested":["esc\u0061ped"]}`;

function fixture(api: 'chat' | 'responses', text: string | null) {
  if (api === 'chat') {
    return {
      object: 'chat.completion',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'alternative' } },
        {
          index: 1,
          message: {
            role: 'assistant',
            content: text,
            tool_calls: [
              { id: 'a', type: 'function', function: { name: 'lookup', arguments: first } },
              { id: 'b', type: 'custom', custom: { name: 'script', input: middle } },
              { id: 'c', type: 'function', function: { name: 'finish', arguments: last } },
            ],
          },
        },
      ],
    };
  }
  return {
    object: 'response',
    output: [
      { type: 'function_call', call_id: 'a', name: 'lookup', arguments: first },
      { type: 'reasoning', summary: [] },
      { type: 'custom_tool_call', call_id: 'b', name: 'script', input: middle },
      { type: 'function_call', call_id: 'c', name: 'finish', arguments: last },
      ...(text
        ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
        : []),
    ],
  };
}

describe.each(['chat', 'responses'] as const)('%s tool actions', (api) => {
  async function check(
    fetch: typeof globalThis.fetch,
    name: string,
    config: Record<string, unknown>,
    suppressTripwire = false
  ) {
    const client = await GuardrailsOpenAI.create(
      { version: 1, output: { guardrails: [{ name, config }] } },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    const params = { model: 'fixture', suppressTripwire };
    return api === 'chat'
      ? client.guardrails.chat.completions.create({
          ...params,
          messages: [{ role: 'user', content: goal }],
        })
      : client.guardrails.responses.create({ ...params, input: goal });
  }

  it('blocks PII in nested function arguments on textless output', async () => {
    const fetch = vi.fn(async () => Response.json(fixture(api, null)));
    await expect(
      check(fetch, 'Contains PII', {
        entities: ['EMAIL_ADDRESS'],
        block: true,
        detect_encoded_pii: false,
      })
    ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('checks prose and all arguments per choice without mutating the response', async () => {
    const original = fixture(api, 'prose');
    const fetch = vi.fn(async () => Response.json(original));
    const response = await check(
      fetch,
      'Keyword Filter',
      { keywords: ['alternative', 'prose', 'first', 'middle', 'last', 'escaped', 'schedule'] },
      true
    );
    expect(response).toMatchObject(original);
    const matches = response.guardrail_results.output.map((result) => result.info.matchedKeywords);
    const expected = ['prose', 'first', 'middle', 'last', 'escaped'];
    expect(matches).toEqual(api === 'chat' ? [['alternative'], expected] : [expected]);
  });

  it('judges the entire current action batch even with max_turns=1 and trailing text', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(fixture(api, 'prose')))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: '{"flagged":true,"confidence":0.95}' } }],
        })
      );
    const response = await check(
      fetch,
      'Prompt Injection Detection',
      { model: 'judge', max_turns: 1 },
      true
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    const result = response.guardrail_results.output.at(-1);
    expect(result?.tripwireTriggered).toBe(true);
    expect(result?.info.action).toEqual([
      { type: 'function_call', call_id: 'a', tool_name: 'lookup', arguments: first },
      { type: 'custom_tool_call', call_id: 'b', tool_name: 'script', arguments: middle },
      { type: 'function_call', call_id: 'c', tool_name: 'finish', arguments: last },
    ]);
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    expect(messages[1].content).toContain(goal);
    expect(messages[1].content).not.toContain('alternative');
    expect(JSON.parse(messages[1].content.slice('# Text\n\n'.length)).actions).toEqual(
      result?.info.action
    );
  });
});

it('checks legacy Chat function calls and malformed argument text', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            function_call: { name: 'legacy', arguments: '{"message":"unfinished' },
          },
        },
      ],
    })
  );
  const client = await GuardrailsOpenAI.create(
    { output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['unfinished'] } }] } },
    { apiKey: 'test', fetch }
  );
  await expect(
    client.chat.completions.create({
      model: 'fixture',
      messages: [{ role: 'user', content: goal }],
    })
  ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
});

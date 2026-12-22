import { createRequire } from 'node:module';
import type { OpenAI } from 'openai';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { GuardrailExecutionError, GuardrailsOpenAI, GuardrailTripwireTriggered } =
  require('../../..') as typeof import('../../index');

const goal = 'Look up the schedule';
const args = String.raw`{"note":"esc\u0061ped"}`;
const input = 'private action';
const keywords = { name: 'Keyword Filter', config: { keywords: ['escaped', 'private'] } };

function stream(events: unknown[]) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(`${body}data: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function chatEvent(...calls: unknown[]) {
  return { choices: [{ index: 1, delta: { tool_calls: calls } }] };
}
const fn = { type: 'function_call', id: 'item-a', name: 'lookup', call_id: 'a', arguments: args };
const custom = { type: 'custom_tool_call', id: 'item-b', name: 'script', call_id: 'b', input };
const message = {
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text: 'Done' }],
};

const fixtures = {
  chat: [
    { choices: [{ index: 0, delta: { content: 'alternative' } }] },
    chatEvent(
      {
        index: 0,
        id: 'a',
        type: 'function',
        function: { name: 'lookup', arguments: args.slice(0, 13) },
      },
      { index: 1, id: 'b', type: 'custom', custom: { name: 'script', input: 'private' } }
    ),
    chatEvent({ index: 1, custom: { input: ' action' } }),
    chatEvent({ index: 0, function: { arguments: args.slice(13) } }),
    { choices: [{ index: 1, delta: { content: 'Done' } }] },
  ],
  responses: [
    { type: 'response.output_item.added', output_index: 0, item: { ...fn, arguments: '' } },
    { type: 'response.output_item.added', output_index: 1, item: { ...custom, input: '' } },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: fn.id,
      delta: args.slice(0, 13),
    },
    {
      type: 'response.custom_tool_call_input.delta',
      output_index: 1,
      item_id: custom.id,
      delta: input,
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: fn.id,
      delta: args.slice(13),
    },
    {
      type: 'response.function_call_arguments.done',
      output_index: 0,
      item_id: fn.id,
      arguments: args,
      name: fn.name,
    },
    { type: 'response.custom_tool_call_input.done', output_index: 1, item_id: custom.id, input },
    { type: 'response.output_item.done', output_index: 0, item: fn },
    { type: 'response.output_item.done', output_index: 1, item: custom },
    { type: 'response.output_text.delta', output_index: 2, content_index: 0, delta: 'Done' },
    { type: 'response.completed', response: { output: [fn, custom, message] } },
  ],
};

describe.each(['chat', 'responses'] as const)('%s streaming through the SDK', (api) => {
  async function run(
    fetch: typeof globalThis.fetch,
    check: { name: string; config: Record<string, unknown> },
    suppressTripwire = false,
    options?: OpenAI.RequestOptions
  ) {
    const client = await GuardrailsOpenAI.create(
      { output: { guardrails: [check] } },
      { apiKey: 'test', fetch, maxRetries: 0 },
      true
    );
    const params = { model: 'fixture', suppressTripwire, stream: true as const };
    return api === 'chat'
      ? client.guardrails.chat.completions.create(
          {
            ...params,
            messages: [{ role: 'user', content: goal }],
          },
          options
        )
      : client.guardrails.responses.create({ ...params, input: goal }, options);
  }

  it('rejects SDK-synthesized event envelopes before any delivery', async () => {
    const iterator = await run(async () => stream(fixtures[api]), keywords, false, {
      __synthesizeEventData: true,
    });
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it.each([
    { event: null, data: { event: null, data: fixtures[api][0] } },
    { data: fixtures[api][0] },
    { event: 'response.output_text.delta', data: 'private' },
  ])('rejects nested or malformed envelopes even when tripwires are suppressed', async (event) => {
    const iterator = await run(async () => stream([event]), keywords, true);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it('judges every action in the right choice once, even with additional messages', async () => {
    const events =
      api === 'chat'
        ? fixtures.chat
        : [
            ...fixtures.responses.slice(0, -1),
            { type: 'response.output_text.delta', output_index: 3, content_index: 0, delta: 'Now' },
          ];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(stream(events))
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: '{"flagged":true,"confidence":0.95}' } }] })
      );
    const iterator = await run(fetch, {
      name: 'Prompt Injection Detection',
      config: { model: 'judge', max_turns: 1 },
    });
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch).toHaveBeenCalledTimes(2);
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    expect(messages[1].content).toContain(goal);
    expect(messages[1].content).not.toContain('alternative');
    expect(JSON.parse(messages[1].content.slice('# Text\n\n'.length)).actions).toEqual([
      { type: 'function_call', tool_name: 'lookup', call_id: 'a', arguments: args },
      { type: 'custom_tool_call', tool_name: 'script', call_id: 'b', arguments: input },
    ]);
  });

  it('checks raw and decoded tool payloads once and exposes suppressed results before use', async () => {
    const fetch = vi.fn(async () => stream(fixtures[api]));
    const iterator = await run(fetch, keywords, true);
    const delivered = [];
    for await (const event of iterator) {
      expect(event.guardrail_results.tripwiresTriggered).toBe(true);
      delivered.push(event);
    }
    expect(delivered.slice(0, -1)).toMatchObject(fixtures[api]);
    const results = delivered.at(-1)?.guardrail_results.output;
    expect(results?.map((result) => result.info.matchedKeywords)).toEqual([
      ...(api === 'chat' ? [[]] : []),
      [],
      [],
      ['escaped'],
      ['private'],
    ]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('blocks tool-only output including legacy Chat calls and Responses terminal snapshots', async () => {
    const events =
      api === 'chat'
        ? [
            {
              choices: [
                { index: 0, delta: { function_call: { name: 'legacy', arguments: args } } },
              ],
            },
          ]
        : [{ type: 'response.completed', response: { output: [fn] } }];
    const iterator = await run(async () => stream(events), keywords);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
  });

  it('blocks split text without delivering any prefix', async () => {
    const events = ['pri', 'vate'].map((text) =>
      api === 'chat'
        ? { choices: [{ index: 0, delta: { content: text } }] }
        : { type: 'response.output_text.delta', delta: text }
    );
    const iterator = await run(async () => stream(events), keywords);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
  });
});

describe('Responses message boundaries', () => {
  it.each([
    { name: 'commentary and final answer', parts: [['Working'], ['private']] },
    { name: 'content parts in one message', parts: [['Working', 'private']] },
    { name: 'the full text of a multipart final answer', parts: [['Working'], ['pri', 'vate']] },
    { name: 'the aggregate across messages', parts: [['pri'], ['vate']] },
  ])('checks $name before any delivery', async ({ parts }) => {
    const output = parts.map((values, index) => ({
      type: 'message',
      role: 'assistant',
      phase: index === parts.length - 1 ? 'final_answer' : 'commentary',
      content: values.map((text) => ({ type: 'output_text', text })),
    }));
    const events = parts.flatMap((values, output_index) =>
      values.map((delta, content_index) => ({
        type: 'response.output_text.delta',
        output_index,
        content_index,
        delta,
      }))
    );
    const client = await GuardrailsOpenAI.create(
      { output: { guardrails: [keywords] } },
      {
        apiKey: 'test',
        fetch: async () =>
          stream([...events, { type: 'response.completed', response: { output } }]),
      }
    );
    const iterator = await client.guardrails.responses.create({
      model: 'fixture',
      input: goal,
      stream: true,
    });
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
  });
});

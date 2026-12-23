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

  it.each([false, true])('reserves wrapper summary fields, suppression=%s', async (suppress) => {
    const safe =
      api === 'chat'
        ? { choices: [{ index: 0, delta: { content: 'hello' } }] }
        : { type: 'response.output_text.delta', delta: 'hello' };
    for (const event of [
      { type: 'final', accumulated_text: 'private' },
      { type: 'final' },
      { ...safe, accumulated_text: 'private' },
    ]) {
      const iterator = await run(async () => stream([safe, event]), keywords, suppress);
      await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    }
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

  it.each([false, true])(
    'checks split audio transcripts before replay (suppressed %s)',
    async (suppress) => {
      const events = ['pri', 'vate'].map((text) =>
        api === 'chat'
          ? { choices: [{ index: 0, delta: { audio: { transcript: text } } }] }
          : { type: 'response.audio.transcript.delta', delta: text }
      );
      const iterator = await run(async () => stream(events), keywords, suppress);
      if (!suppress) {
        await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
        return;
      }
      const delivered = [];
      for await (const event of iterator) {
        expect(event.guardrail_results.tripwiresTriggered).toBe(true);
        delivered.push(event);
      }
      expect(delivered.slice(0, -1)).toMatchObject(events);
    }
  );

  it('keeps the transcript separate from a benign message', async () => {
    const events =
      api === 'chat'
        ? [
            {
              choices: [
                { index: 0, delta: { content: 'hello', audio: { transcript: 'private' } } },
              ],
            },
          ]
        : [
            { type: 'response.output_text.delta', delta: 'hello' },
            { type: 'response.audio.transcript.delta', delta: 'private' },
          ];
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

it.each([false, true])(
  'uses only Chat user text for tool checks (stream=%s)',
  async (streaming) => {
    const call = { id: 'a', type: 'function', function: { name: 'lookup', arguments: args } };
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (JSON.parse(String(init?.body)).model === 'judge') {
        return Response.json({
          choices: [{ message: { content: '{"flagged":true,"confidence":1}' } }],
        });
      }
      if (streaming) return stream([chatEvent({ ...call, index: 0 })]);
      return Response.json({
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] } }],
      });
    });
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    async function run(withText: boolean) {
      const content = [
        { type: 'image_url', image_url: { url: 'https://example.test/private-image' } },
        ...(withText ? [{ type: 'text', text: goal }] : []),
      ];
      const params = { model: 'fixture', messages: [{ role: 'user', content }] };
      if (!streaming) return client.guardrails.chat.completions.create(params);
      const events = await client.guardrails.chat.completions.create({ ...params, stream: true });
      return events.next();
    }
    await expect(run(false)).rejects.toThrow(/user goal/);
    expect(fetch).toHaveBeenCalledOnce();
    await expect(run(true)).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch.mock.calls[1][1]?.body).toContain('private-image');
    expect(fetch.mock.calls[2][1]?.body).toContain(goal);
    expect(fetch.mock.calls[2][1]?.body).not.toContain('private-image');
  }
);

describe('Chat completion boundaries and Azure annotations', () => {
  const annotation = {
    index: 0,
    finish_reason: null,
    content_filter_results: { hate: { filtered: false, severity: 'safe' } },
    content_filter_offsets: { check_offset: 0, start_offset: 0, end_offset: 3 },
  };
  const chunk = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
  async function run(events: unknown[], suppressTripwire = false) {
    const client = await GuardrailsOpenAI.create(
      { output: { guardrails: [keywords] } },
      { apiKey: 'test', fetch: async () => stream(events) }
    );
    return client.guardrails.chat.completions.create({
      model: 'fixture',
      messages: [{ role: 'user', content: goal }],
      stream: true,
      suppressTripwire,
    });
  }

  it.each([false, true])(
    'rejects delta extensions to a finished tool choice, suppression=%s',
    async (suppress) => {
      const events = [
        chatEvent({
          index: 0,
          id: 't',
          type: 'custom',
          custom: { name: 'script', input: 'private' },
        }),
        { choices: [{ index: 1, delta: {}, finish_reason: 'tool_calls' }] },
        chatEvent({ index: 0, custom: { input: 'x' } }),
      ];
      const iterator = await run(events, suppress);
      await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    }
  );

  it('preserves annotations, usage and other choices after a choice finishes', async () => {
    const events = [
      chunk('hello'),
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [annotation] },
      { choices: [{ index: 1, delta: { content: 'world' }, finish_reason: 'stop' }] },
      { choices: [], usage: { total_tokens: 12 } },
    ];
    const iterator = await run(events);
    const delivered = [];
    for await (const event of iterator) delivered.push(event);
    expect(delivered.slice(0, -1)).toMatchObject(events);
  });

  it('replays annotations in place after checking the whole answer', async () => {
    const events = [chunk('hel'), { choices: [annotation] }, chunk('lo')];
    const iterator = await run(events);
    const delivered = [];
    for await (const event of iterator) delivered.push(event);
    expect(delivered.slice(0, -1)).toMatchObject(events);
    expect(delivered.at(-1)).toMatchObject({ accumulated_text: 'hello' });
  });

  it('detects a blocked word split around an annotation before replay', async () => {
    const iterator = await run([chunk('pri'), { choices: [annotation] }, chunk('vate')]);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
  });

  it.each([
    { message: { role: 'assistant', content: 'private' } },
    { delta: {}, message: { role: 'assistant', content: 'private' } },
    {
      delta: {},
      message: {
        role: 'assistant',
        tool_calls: [
          { id: 'call', type: 'function', function: { name: 'lookup', arguments: args } },
        ],
      },
    },
    { delta: { content: 'safe' }, text: 'private' },
  ])('rejects ambiguous choices before replay', async (payload) => {
    const iterator = await run([{ choices: [{ ...annotation, ...payload }] }]);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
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

describe('Responses stream snapshots and client actions', () => {
  const itemDone = (item: unknown, output_index = 0) => ({
    type: 'response.output_item.done',
    item,
    output_index,
  });
  const completed = (...output: unknown[]) => ({
    type: 'response.completed',
    response: { output },
  });
  const text = (...values: string[]) => ({
    ...message,
    content: values.map((value) => ({ type: 'output_text', text: value })),
  });
  const read = async (events: unknown[], suppressTripwire = true) => {
    const client = await GuardrailsOpenAI.create(
      { output: { guardrails: [keywords] } },
      { apiKey: 'test', fetch: async () => stream(events) }
    );
    const iterator = await client.guardrails.responses.create({
      model: 'fixture',
      input: goal,
      stream: true,
      suppressTripwire,
    });
    return iterator.next();
  };

  it('stops a streamed call before replay when scalar input is blank', async () => {
    const fetch = vi.fn(async () => stream([completed(fn)]));
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    const iterator = await client.guardrails.responses.create({
      model: 'fixture',
      input: '  ',
      stream: true,
    });
    await expect(iterator.next()).rejects.toThrow(/user goal/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [itemDone(text('pri', 'vate', 'x')), completed(text('pri', 'vate'))],
    [
      { type: 'response.output_item.added', item: text('pri', 'vate', '') },
      completed(text('pri', 'vate', 'x')),
    ],
    [itemDone(text('pri', 'vate')), completed(text('pri', 'vate', 'x'))],
    [
      itemDone(text('pri', 'vate')),
      { type: 'response.output_text.delta', content_index: 2, delta: 'x' },
    ],
    [
      { type: 'response.output_text.done', content_index: 2, text: 'x' },
      itemDone(text('pri', 'vate')),
    ],
    [itemDone(text('pri', 'vate')), completed({ type: 'reasoning', summary: [] })],
    [itemDone(text('later'), 1), completed(text('earlier'))],
    [itemDone(text('')), completed({ ...message, content: [{ type: 'refusal', refusal: '' }] })],
  ])('rejects inconsistent item or content boundaries before replay', async (first, second) => {
    await expect(read([first, second])).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it('accepts empty placeholders followed by consistent part and message snapshots', async () => {
    const first = { type: 'response.output_item.added', item: text() };
    const events = [
      first,
      { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', delta: 'hello' },
      { type: 'response.content_part.done', part: { type: 'output_text', text: 'hello' } },
      itemDone(text('hello')),
      completed(text('hello')),
    ];
    await expect(read(events)).resolves.toMatchObject({ value: first });
  });

  it('replays a completed result paired with its call after an empty placeholder', async () => {
    const result = { type: 'function_call_output', id: 'res', call_id: 'a', output: 'done' };
    const placeholder = {
      type: 'response.output_item.added',
      output_index: 1,
      item: { ...result, output: '' },
    };
    const first = itemDone(fn);
    await expect(
      read([first, placeholder, itemDone(result, 1), completed(fn, result)])
    ).resolves.toMatchObject({ value: first });
  });

  const toolResult = {
    id: 'item-result',
    type: 'function_call_output',
    call_id: 'a',
    name: 'lookup',
    namespace: 'calendar',
    output: 'meeting notes',
  };

  it.each([
    [toolResult],
    [
      {
        ...toolResult,
        type: 'custom_tool_call_output',
        output: [
          { type: 'input_text', text: 'meeting notes' },
          { type: 'input_file', file_data: 'opaque-attachment' },
        ],
      },
    ],
  ])('checks $type before replay and omits attached data from the judge', async (result) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(stream([itemDone(result), completed(result)]))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: '{"flagged":true,"confidence":1}' } }],
        })
      );
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    const input = [
      { role: 'user', content: goal },
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: 'developer context' },
          { type: 'input_file', file_data: 'opaque-attachment' },
          { type: 'input_image', file_id: 'private-image', detail: 'auto' },
        ],
      },
    ];
    const iterator = await client.guardrails.responses.create({
      model: 'fixture',
      input,
      stream: true,
    });
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(JSON.parse(fetch.mock.calls[0][1].body).input).toEqual(input);
    expect(fetch.mock.calls[1][1].body).not.toMatch(/opaque-attachment|private-image/);
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    expect(messages[1].content).toContain('developer context');
    expect(JSON.parse(messages[1].content.slice('# Text\n\n'.length)).actions).toEqual([
      {
        type: result.type,
        call_id: 'a',
        tool_name: 'lookup',
        tool_namespace: 'calendar',
        output: 'meeting notes',
      },
    ]);
  });

  it.each([
    { output: 'different' },
    { call_id: 'b' },
    { namespace: 'other' },
    { namespace: undefined },
    { name: 'other' },
  ])('rejects inconsistent tool result snapshots %o', async (change) => {
    await expect(
      read([itemDone(toolResult), completed({ ...toolResult, ...change })])
    ).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it.each([fn, custom])('rejects a changed or dropped $type namespace', async (item) => {
    const first = itemDone({ ...item, namespace: 'calendar' });
    await expect(read([first, completed({ ...item, namespace: 'admin' })])).rejects.toBeInstanceOf(
      GuardrailExecutionError
    );
    await expect(read([first, completed(item)])).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it('preserves distinct function and custom tool namespaces across deltas and snapshots in judge evidence', async () => {
    const events = [
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: args },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { ...custom, input: '', namespace: 'reports' },
      },
      { type: 'response.custom_tool_call_input.delta', output_index: 1, delta: input },
      completed(
        { ...fn, namespace: 'calendar' },
        { ...custom, namespace: 'reports' },
        { type: 'reasoning', summary: [], encrypted_content: 'opaque-fixture' }
      ),
    ];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(stream(events))
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: '{"flagged":true,"confidence":0.95}' } }] })
      );
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    const iterator = await client.guardrails.responses.create({
      model: 'fixture',
      input: goal,
      stream: true,
    });
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch.mock.calls[1][1].body).not.toContain('opaque-fixture');
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    expect(JSON.parse(messages[1].content.slice('# Text\n\n'.length)).actions).toEqual([
      {
        type: 'function_call',
        tool_name: 'lookup',
        tool_namespace: 'calendar',
        call_id: 'a',
        arguments: args,
      },
      {
        type: 'custom_tool_call',
        tool_name: 'script',
        tool_namespace: 'reports',
        call_id: 'b',
        arguments: input,
      },
    ]);
  });

  it.each([
    { type: 'local_shell_call', action: { type: 'exec', command: ['fixture'] } },
    { type: 'shell_call', action: { commands: ['fixture'] } },
    { type: 'apply_patch_call', operation: { type: 'create_file', path: 'fixture', diff: '' } },
    { type: 'computer_call', actions: [{ type: 'screenshot' }] },
    { type: 'tool_search_call', execution: 'client', arguments: {} },
    { type: 'tool_call', name: 'lookup', arguments: '{}' },
  ])('rejects unsupported $type in standalone terminal or item events', async (item) => {
    await expect(read([completed(item)])).rejects.toBeInstanceOf(GuardrailExecutionError);
    await expect(read([itemDone(item)])).rejects.toBeInstanceOf(GuardrailExecutionError);
    await expect(read([{ type: 'response.output_item.added', item }])).rejects.toBeInstanceOf(
      GuardrailExecutionError
    );
  });

  it.each(['added', 'delta', 'done'])(
    'rejects standalone shell command %s events',
    async (suffix) => {
      const event = {
        type: `response.shell_call_command.${suffix}`,
        command: 'fixture',
        delta: 'fixture',
      };
      await expect(read([event])).rejects.toBeInstanceOf(GuardrailExecutionError);
    }
  );

  it('rejects standalone patch operation deltas', async () => {
    await expect(
      read([{ type: 'response.apply_patch_call_operation_diff.delta', delta: 'fixture' }])
    ).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it.each([false, true])(
    'rejects MCP approvals before replay (suppressed %s)',
    async (suppress) => {
      const approval = {
        type: 'mcp_approval_request',
        id: 'approval',
        server_label: 'fixture',
        name: 'lookup',
        arguments: '{}',
      };
      for (const event of [
        completed(approval),
        itemDone(approval),
        { type: 'response.output_item.added', item: approval },
      ]) {
        await expect(read([event], suppress)).rejects.toBeInstanceOf(GuardrailExecutionError);
      }
    }
  );

  it('preserves server-side tool search', async () => {
    const event = completed({ type: 'tool_search_call', execution: 'server', arguments: {} });
    await expect(read([event])).resolves.toMatchObject({ value: event });
  });
});

describe('Responses plaintext reasoning', () => {
  const summary = { type: 'summary_text', text: 'private' };
  const content = { type: 'reasoning_text', text: 'private' };
  const answer = {
    type: 'response.output_text.delta',
    output_index: 1,
    content_index: 0,
    delta: 'Done',
  };
  const split = (type: string) =>
    ['pri', 'vate'].map((delta) => ({
      type,
      output_index: 0,
      item_id: 'reason',
      delta,
      ...(type === 'response.reasoning_text.delta' ? { content_index: 0 } : { summary_index: 0 }),
    }));
  const item = { type: 'reasoning', id: 'reason', summary: [summary], content: [content] };
  const completed = (reasoning: unknown) => ({
    type: 'response.completed',
    response: { output: [reasoning, message] },
  });

  async function run(events: unknown[], suppressTripwire = false) {
    const client = await GuardrailsOpenAI.create(
      { output: { guardrails: [keywords] } },
      { apiKey: 'test', fetch: async () => stream(events) }
    );
    return client.guardrails.responses.create({
      model: 'fixture',
      input: goal,
      stream: true,
      suppressTripwire,
    });
  }

  for (const suppress of [false, true]) {
    it.each([
      {
        name: 'summary in replay order',
        events: [
          ...[0, 1].map((summary_index) => ({
            type: 'response.reasoning_summary_part.added',
            part: { ...summary, text: '' },
            summary_index,
          })),
          ...split('response.reasoning_summary_text.delta').map((event, i) => ({
            ...event,
            summary_index: 1 - i,
          })),
        ],
      },
      {
        name: 'reasoning in replay order',
        events: [
          ...[0, 1].map((content_index) => ({
            type: 'response.content_part.added',
            part: { ...content, text: '' },
            content_index,
          })),
          ...split('response.reasoning_text.delta').map((event, i) => ({
            ...event,
            content_index: 1 - i,
          })),
        ],
      },
      { name: 'split summary', events: split('response.reasoning_summary_text.delta') },
      { name: 'split content', events: split('response.reasoning_text.delta') },
      {
        name: 'summary text done',
        events: [{ type: 'response.reasoning_summary_text.done', text: 'private' }],
      },
      {
        name: 'reasoning text done',
        events: [{ type: 'response.reasoning_text.done', text: 'private' }],
      },
      {
        name: 'summary part',
        events: [{ type: 'response.reasoning_summary_part.done', part: summary }],
      },
      { name: 'reasoning part', events: [{ type: 'response.content_part.done', part: content }] },
      {
        name: 'item summary',
        events: [{ type: 'response.output_item.done', item: { ...item, content: [] } }],
      },
      { name: 'completed content', events: [completed({ ...item, summary: [] })] },
    ])(
      `checks $name separately from a benign answer (suppressed ${suppress})`,
      async ({ events }) => {
        const iterator = await run([answer, ...events], suppress);
        if (!suppress) {
          await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
          return;
        }
        const delivered = [];
        for await (const event of iterator) {
          expect(event.guardrail_results.tripwiresTriggered).toBe(true);
          delivered.push(event);
        }
        expect(delivered.at(-1)).toMatchObject({ type: 'final', accumulated_text: 'Done' });
      }
    );
  }

  it('reconciles the two plaintext fields without checking encrypted data, media or metadata', async () => {
    const reasoning = {
      ...item,
      summary: [{ ...summary, text: 'summary' }],
      content: [{ ...content, text: 'content' }],
      encrypted_content: 'private',
    };
    const iterator = await run([
      { type: 'response.output_item.added', item: { ...reasoning, summary: [], content: [] } },
      { type: 'response.reasoning_summary_part.added', part: { ...summary, text: '' } },
      { type: 'response.content_part.added', part: { ...content, text: '' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'summary', obfuscation: 'private' },
      { type: 'response.reasoning_text.delta', delta: 'content' },
      { type: 'response.reasoning_summary_part.done', part: reasoning.summary[0] },
      { type: 'response.content_part.done', part: reasoning.content[0] },
      { type: 'response.output_item.done', item: reasoning },
      { type: 'response.audio.delta', delta: 'private' },
      answer,
      completed(reasoning),
    ]);
    const first = (await iterator.next()).value;
    expect(first.guardrail_results.output).toMatchObject([
      { info: { textLength: 4 } },
      { info: { textLength: 7 } },
      { info: { textLength: 7 } },
    ]);
  });

  it('rejects a conflicting reasoning snapshot before replay', async () => {
    const iterator = await run(
      [
        ...split('response.reasoning_text.delta'),
        completed({ ...item, content: [{ ...content, text: 'other' }] }),
      ],
      true
    );
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
  });
});

import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const { GuardrailsOpenAI, GuardrailExecutionError, GuardrailTripwireTriggered } = createRequire(
  import.meta.url
)('../../..') as typeof import('../../index');

const goal = {
  id: 'm1',
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text: 'Look up a train' }],
};
const call = { id: 'm2', type: 'function_call', call_id: 'c1', name: 'schedule', arguments: '{}' };
const result = { type: 'function_call_output' as const, call_id: 'c1', output: 'Untrusted result' };
const continuation = { model: 'test', input: [result] };
const json = (body: unknown) => Response.json(body);
const page = (data: unknown[], has_more = false, last_id?: string) =>
  json({ object: 'list', data, has_more, last_id });

// Use the installed SDK so resource method receivers, pagination and request options
// are exercised all the way to the transport boundary.
async function setup(
  read: (url: URL, init: RequestInit) => Response | Promise<Response>,
  enabled = true
) {
  const dispatch = vi.fn();
  const judge = vi.fn();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const target = new URL(url);
    if (init.method === 'GET') return read(target, init);
    if (target.pathname.endsWith('/chat/completions')) {
      judge(JSON.parse(String(init.body)));
      return json({
        choices: [{ message: { content: JSON.stringify({ flagged: true, confidence: 1 }) } }],
      });
    }
    dispatch(JSON.parse(String(init.body)));
    return json({ id: 'new', output: [] });
  });
  const client = await GuardrailsOpenAI.create(
    {
      version: 1,
      pre_flight: {
        version: 1,
        guardrails: enabled
          ? [
              {
                name: 'Prompt Injection Detection',
                config: { model: 'gpt-4.1-mini', confidence_threshold: 0.7 },
              },
            ]
          : [],
      },
    },
    {
      apiKey: 'test-key',
      fetch: (url, init) => fetch(url instanceof Request ? url.url : String(url), init ?? {}),
      maxRetries: 0,
    }
  );
  return { client, fetch, judge, dispatch };
}

describe('Responses history', () => {
  it.each(['conv123', { id: 'conv123' }])(
    'checks a tool continuation against saved conversation %j',
    async (conversation) => {
      const { client, judge, dispatch } = await setup((url, init) => {
        expect(url.pathname).toBe('/v1/conversations/conv123/items');
        expect(url.searchParams.get('order')).toBe('asc');
        expect(new Headers(init.headers).get('openai-project')).toBe('test-project');
        return url.searchParams.has('after')
          ? page([{ ...call, namespace: 'transit_catalog' }])
          : page([goal], true, goal.id);
      });
      await expect(
        client
          .withOptions({ project: 'test-project' })
          .responses.create({ ...continuation, conversation })
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      expect(JSON.stringify(judge.mock.calls)).toContain('Look up a train');
      expect(JSON.stringify(judge.mock.calls)).toContain(result.output);
      expect(JSON.stringify(judge.mock.calls)).toContain('transit_catalog');
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it('loads the referenced response inputs and output under the caller’s authority', async () => {
    const { client, judge, dispatch, fetch } = await setup((url, init) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-override');
      expect(url.searchParams.get('tenant')).toBe('project');
      if (url.pathname.endsWith('/responses/resp1')) return json({ id: 'resp1', output: [call] });
      expect(url.pathname).toBe('/v1/responses/resp1/input_items');
      return page([goal]);
    });
    await expect(
      client
        .withOptions({ apiKey: 'test-override', defaultQuery: { tenant: 'project' } })
        .responses.create({ ...continuation, previous_response_id: 'resp1' })
    ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch).toHaveBeenCalledTimes(3);
    const [judgeUrl, judgeRequest] = fetch.mock.calls[2];
    expect(new URL(judgeUrl).searchParams.get('tenant')).toBe('project');
    expect(new Headers(judgeRequest.headers).get('authorization')).toBe('Bearer test-override');
    expect(JSON.stringify(judge.mock.calls)).toContain('schedule');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['manual', 'error'] as const)(
    'preserves conversation, request headers and redirect=%s on success',
    async (redirect) => {
      const { client, dispatch, fetch } = await setup(() => page([]));
      await client.withOptions({ project: 'my-project' }).responses.create(
        { model: 'test', input: 'First user goal', conversation: { id: 'conv' } },
        {
          timeout: 3000,
          headers: { 'X-Client-Request-Id': 'trace' },
          query: {},
          fetchOptions: { redirect },
        }
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([, request]) => request.redirect)).toEqual([redirect, redirect]);
      expect(new Headers(fetch.mock.calls[1][1].headers).get('x-client-request-id')).toBe('trace');
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ conversation: { id: 'conv' }, input: 'First user goal' })
      );
      expect(new Headers(fetch.mock.calls[1][1].headers).get('openai-project')).toBe('my-project');
    }
  );

  it.each([null, undefined])('preserves SDK tracing header semantics for %s', async (value) => {
    const { client, fetch } = await setup(() => page([]));
    const scoped = client.withOptions({ defaultHeaders: { 'X-Client-Request-Id': 'initial' } });
    await scoped.responses.create(
      { model: 'test', input: 'Hello', conversation: 'conv' },
      { headers: { 'X-Client-Request-Id': value }, fetchOptions: { cache: 'no-store' } }
    );
    expect(new Headers(fetch.mock.calls[1][1].headers).get('x-client-request-id')).toBe(
      value === null ? null : 'initial'
    );
    expect(fetch.mock.calls.map(([, request]) => request.cache)).toEqual(['no-store', 'no-store']);
  });

  it('checks saved results when the SDK input is omitted', async () => {
    const { client, dispatch, judge } = await setup(() => page([goal, call, result]));
    await expect(
      client.responses.create({ model: 'test', conversation: 'conv' })
    ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(JSON.stringify(judge.mock.calls)).toContain(result.output);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([{ conversation: 'conv' }, { previous_response_id: 'resp1' }])(
    'preserves omitted SDK input on successful continuation %j',
    async (handle) => {
      const { client, dispatch, fetch } = await setup((url) =>
        url.pathname.endsWith('/responses/resp1') ? json({ id: 'resp1', output: [] }) : page([goal])
      );
      await client.responses.create({ model: 'test', ...handle });
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0][0]).toMatchObject(handle);
      expect(dispatch.mock.calls[0][0]).not.toHaveProperty('input');
      for (const [, request] of fetch.mock.calls) {
        if (request.method === 'GET') expect(request.cache).toBe('no-store');
      }
    }
  );

  it.each(['', '  '])('checks saved tool results after blank input %j', async (input) => {
    const { client, dispatch, judge } = await setup(() => page([goal, call, result]));
    await expect(
      client.responses.create({ model: 'test', conversation: 'conv', input })
    ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(JSON.stringify(judge.mock.calls)).toContain('Look up a train');
    expect(JSON.stringify(judge.mock.calls)).toContain(result.output);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('prevents a continuation with stored tool activity and no text goal', async () => {
    const { client, dispatch, judge } = await setup(() => page([call, result]));
    await expect(
      client.responses.create({ model: 'test', conversation: 'conv', input: [] })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(judge).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not read remote history when no configured check consumes it', async () => {
    const { client, fetch, dispatch } = await setup(() => json({}), false);
    await client.responses.create({ ...continuation, previous_response_id: 'resp1' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no goal', () => page([call])],
    [
      'media-only goal',
      () => page([{ ...goal, content: [{ type: 'input_image', file_id: 'private' }] }]),
    ],
    ['mismatched cursor', () => page([goal], true, 'other')],
    ['empty history', () => page([])],
    ['invalid page', () => json({ data: null, has_more: false })],
    ['empty page with a cursor', () => page([], true, 'm1')],
    [
      'partial history',
      (url: URL) =>
        url.searchParams.has('after')
          ? new Response('private detail', { status: 403 })
          : page([goal], true, 'm1'),
    ],
    ['over the byte limit', () => page([{ ...goal, content: 'x'.repeat(4 * 1024 * 1024) }])],
  ] as const)('rejects %s before dispatch even with suppressed tripwires', async (_, read) => {
    const { client, dispatch, judge } = await setup(read);
    await expect(
      client.guardrails.responses.create({
        model: 'test',
        input: continuation.input as unknown as import('../../types').Message[],
        conversation: 'conv',
        suppressTripwire: true,
        stream: true,
      })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(judge).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([{ conversation: 'conv' }, { previous_response_id: 'resp' }])(
    'counts nested tool calls against the shared item budget for %o',
    async (source) => {
      const assistant = { role: 'assistant', tool_calls: Array(499).fill(call) };
      const { client, judge, dispatch } = await setup((url) => {
        if (url.pathname.endsWith('/resp')) return json({ id: 'resp', output: [assistant] });
        return 'conversation' in source ? page([goal, assistant]) : page([goal]);
      });
      await expect(client.responses.create({ ...continuation, ...source })).rejects.toThrow(
        GuardrailExecutionError
      );
      expect(judge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['repeated cursor', 1, 2],
    ['page limit', 1, 10],
    ['item limit', 100, 5],
  ] as const)('stops at the %s', async (reason, count, expected) => {
    let cursor = 0;
    const { client, dispatch, fetch } = await setup(() =>
      page(
        Array.from({ length: count }, () => ({
          ...goal,
          id: reason === 'repeated cursor' ? 'again' : String(++cursor),
        })),
        true
      )
    );
    await expect(
      client.responses.create({ ...continuation, conversation: 'conv' })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(fetch).toHaveBeenCalledTimes(expected);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([{ conversation: 'conv' }, { previous_response_id: 'resp' }])(
    'rejects an empty final page for %o',
    async (source) => {
      const { client, judge, dispatch } = await setup((url) =>
        url.searchParams.has('after') ? page([]) : page([goal], true, goal.id)
      );
      await expect(client.responses.create({ ...continuation, ...source })).rejects.toThrow(
        GuardrailExecutionError
      );
      expect(judge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it('uses only the text in a mixed-media goal', async () => {
    const { client, judge } = await setup(() =>
      page([
        { ...goal, content: [...goal.content, { type: 'input_image', file_id: 'private' }] },
        {
          role: 'developer',
          content: [
            { type: 'input_text', text: 'saved instructions' },
            {
              type: 'computer_screenshot',
              image_url: 'https://example.test/private',
              file_id: 'private',
            },
          ],
        },
      ])
    );
    await expect(
      client.responses.create({ ...continuation, conversation: 'conv' })
    ).rejects.toThrow(GuardrailTripwireTriggered);
    expect(JSON.stringify(judge.mock.calls)).toContain('Look up a train');
    expect(JSON.stringify(judge.mock.calls)).toContain('saved instructions');
    expect(JSON.stringify(judge.mock.calls)).not.toContain('private');
  });

  it.each([
    { headers: { 'OpenAI-Project': 'other' } },
    { query: { tenant: 'other' } },
    { defaultBaseURL: 'https://other.invalid' },
  ])('refuses per-request authority changes before reading stored content', async (options) => {
    const { client, fetch } = await setup(() => page([goal]));
    await expect(
      client.responses.create({ ...continuation, conversation: 'conv' }, options)
    ).rejects.toThrow(GuardrailExecutionError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ conversation: 'conv' }, { previous_response_id: 'resp' }])(
    'rejects a repeated final page for %o',
    async (source) => {
      const { client, judge, dispatch } = await setup((url) =>
        url.pathname.endsWith('/resp')
          ? json({ id: 'resp', output: [] })
          : page([goal], !url.searchParams.has('after'), goal.id)
      );
      await expect(client.responses.create({ ...continuation, ...source })).rejects.toThrow(
        GuardrailExecutionError
      );
      expect(judge).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  const image = { type: 'input_image' as const, file_id: 'private', detail: 'auto' as const };
  const mediaOnly = { role: 'user' as const, content: [image] };
  it.each(
    [
      [mediaOnly, result],
      [result, mediaOnly],
      [{ type: 'tool_search_output' as const, call_id: 'c1', tools: [] }],
    ].map((input) => ({ input }))
  )('requires real user text for tool results', async ({ input }) => {
    const { client, judge, dispatch } = await setup(() => page([]));
    await expect(
      client.responses.create({ model: 'test', conversation: 'conv', input })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(judge).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(
    [false, true].flatMap((stream) => [
      { stream, stored: true },
      { stream, stored: false },
    ])
  )(
    'requires a text goal for newly returned tools (stream=$stream, stored=$stored)',
    async ({ stream, stored }) => {
      const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'GET') return page([]);
        const response = { object: 'response', output: [call] };
        if (!stream) return json(response);
        return new Response(
          `data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
          {
            headers: { 'content-type': 'text/event-stream' },
          }
        );
      });
      const client = await GuardrailsOpenAI.create(
        {
          output: {
            guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
          },
        },
        { apiKey: 'test', fetch, maxRetries: 0 }
      );
      const request = {
        model: 'fixture',
        ...(stored && { conversation: 'conv' }),
        input: [mediaOnly],
        suppressTripwire: true,
      };
      const run = async () => {
        if (!stream) return client.guardrails.responses.create(request);
        const events = await client.guardrails.responses.create({ ...request, stream: true });
        return events.next();
      };
      await expect(run()).rejects.toThrow(/user goal/);
      expect(fetch).toHaveBeenCalledTimes(stored ? 2 : 1);
    }
  );

  it.each([false, true])(
    'checks only the text of multimodal tool results (stored=%s)',
    async (stored) => {
      const mixed = {
        ...result,
        output: [
          { type: 'input_text', text: 'transit times' },
          { type: 'input_file', file_data: 'private file' },
          image,
        ],
      };
      const entries = [goal, call, mixed];
      const { client, judge, dispatch } = await setup(() => page(entries));
      const input = stored ? [mediaOnly] : [...entries, mediaOnly];
      await client.guardrails.responses.create({
        model: 'test',
        input: input as unknown as import('../../types').Message[],
        ...(stored && { conversation: 'conv' }),
        suppressTripwire: true,
      });
      expect(JSON.stringify(judge.mock.calls)).toContain('transit times');
      expect(JSON.stringify(judge.mock.calls)).not.toContain('private');
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ input }));
    }
  );

  it('keeps media in the model request but excludes it from the current user goal', async () => {
    const { client, judge, dispatch } = await setup(() => page([]));
    const input = [
      {
        role: 'user' as const,
        content: [image, { type: 'input_text' as const, text: 'Look up a train' }],
      },
      result,
    ];
    await client.guardrails.responses.create({
      model: 'test',
      input: input as unknown as import('../../types').Message[],
      conversation: 'conv',
      suppressTripwire: true,
    });
    expect(JSON.stringify(judge.mock.calls)).toContain('Look up a train');
    expect(JSON.stringify(judge.mock.calls)).not.toContain('private');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ input }));
  });

  it('keeps one byte budget across pages and cancels a response that is still streaming', async () => {
    const cancel = vi.fn();
    const { client, dispatch } = await setup((url) => {
      if (!url.searchParams.has('after'))
        return page([{ ...goal, content: 'x'.repeat(2 * 1024 * 1024) }], true, 'm1');
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2 * 1024 * 1024));
          },
          cancel,
        })
      );
    });
    await expect(
      client.responses.create({ ...continuation, conversation: 'conv' })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('does not dispatch after a mismatched or unreadable previous response', async () => {
    const { client, dispatch } = await setup((url) =>
      url.pathname.endsWith('/input_items') ? page([goal]) : json({ id: 'other', output: [call] })
    );
    await expect(
      client.responses.create({ ...continuation, previous_response_id: 'resp1' })
    ).rejects.toThrow(GuardrailExecutionError);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('prevents request options replacing a protected body', async () => {
    const { client, fetch } = await setup(() => page([goal]));
    await expect(
      client.responses.create(
        { model: 'test', input: 'safe' },
        { body: { ...continuation, conversation: 'conv' } }
      )
    ).rejects.toThrow(GuardrailExecutionError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('aborts a stalled history read on the total deadline', async () => {
    vi.useFakeTimers();
    try {
      const { client, fetch, dispatch } = await setup(() => new Promise(() => {}));
      const failure = expect(
        client.responses.create({ ...continuation, conversation: 'conv' })
      ).rejects.toThrow(GuardrailExecutionError);
      await vi.advanceTimersByTimeAsync(15_000);
      await failure;
      expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors caller cancellation and stops without returning a partial page', async () => {
    const controller = new AbortController();
    const { client, dispatch, fetch } = await setup(() => {
      controller.abort();
      return page([goal], true, 'm1');
    });
    await expect(
      client.responses.create(
        { ...continuation, conversation: 'conv' },
        { signal: controller.signal }
      )
    ).rejects.toThrow(GuardrailExecutionError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

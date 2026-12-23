import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { APIUserAbortError } = require('openai') as typeof import('openai');
const { GuardrailsOpenAI, GuardrailTripwireTriggered } =
  require('../../..') as typeof import('../../index');

const pre_flight = {
  version: 1,
  guardrails: [
    {
      name: 'Contains PII',
      config: {
        entities: ['EMAIL_ADDRESS', 'CREDIT_CARD'],
        block: false,
        detect_encoded_pii: false,
      },
    },
  ],
};
const moderation = { name: 'Moderation', config: { categories: ['hate'] } };
const input = { version: 1, guardrails: [moderation] };
const model = 'protected-model';

function completion(content: string) {
  return Response.json({
    choices: [{ message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
}

describe.each([{ conversation: 'conv' }, { previous_response_id: 'prev' }])(
  'Responses preflight with stored history %o',
  (source) => {
    async function setup(stored: string, block = false, encoded = false) {
      const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'GET') {
          if (String(url).endsWith('/responses/prev'))
            return Response.json({ id: 'prev', output: [] });
          return Response.json({
            data: [
              { role: 'user', content: [{ type: 'input_text', text: stored }] },
              { role: 'user', content: 'later turn' },
            ],
            has_more: false,
          });
        }
        if (JSON.parse(String(init?.body)).model === model) return Response.json({ output: [] });
        return completion(JSON.stringify({ flagged: false, confidence: 1 }));
      });
      const client = await GuardrailsOpenAI.create(
        {
          pre_flight: {
            guardrails: [
              {
                name: 'Contains PII',
                config: {
                  entities: ['EMAIL_ADDRESS'],
                  block,
                  detect_encoded_pii: encoded,
                },
              },
            ],
          },
          input: { guardrails: [{ name: 'Jailbreak', config: { model: 'judge' } }] },
        },
        { apiKey: 'test-key', fetch, maxRetries: 0 },
        false
      );
      return { client, fetch };
    }

    it.each([
      ['stored@example.org', false, false],
      ['stored@example.org', true, false],
      ['stored%40example.org', false, true],
      ['%41'.repeat(10001), false, true],
    ] as const)(
      'stops before remote checks when stored text needs protection (case %#)',
      async (text, block, encoded) => {
        const { client, fetch } = await setup(text, block, encoded);
        await expect(
          client.guardrails.responses.create({
            model,
            ...source,
            input: 'current turn',
            suppressTripwire: true,
          })
        ).rejects.toThrow('Cannot safely use stored Responses history');
        expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
      }
    );

    it('keeps clean history and masks the new message without changing the handle', async () => {
      const { client, fetch } = await setup('stored turn');
      await client.responses.create({ model, ...source, input: 'new@example.org' });
      const requests = fetch.mock.calls
        .filter(([, init]) => init?.method !== 'GET')
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[0])).toContain('stored turn');
      expect(JSON.stringify(requests)).not.toContain('new@example.org');
      expect(requests[1]).toMatchObject({ ...source, input: '<EMAIL_ADDRESS>' });
    });
  }
);

it('snapshots Responses input before loading saved history', async () => {
  const part = { type: 'input_text' as const, text: 'initial' };
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'GET') {
      part.text = 'later';
      return Response.json({ data: [], has_more: false });
    }
    return Response.json({ output: [] });
  });
  const client = await GuardrailsOpenAI.create(
    {
      version: 1,
      input: { guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }] },
    },
    { apiKey: 'test-key', fetch, maxRetries: 0 }
  );
  await client.responses.create({
    model,
    conversation: 'conv',
    input: [{ role: 'user', content: [part] }],
  });
  expect(part.text).toBe('later');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).input[0].content[0].text).toBe('initial');
});

describe.each(['chat', 'responses'] as const)('%s guarded dispatch', (api) => {
  it.each(['pre_flight', 'input'] as const)(
    'rejects on abort during %s without checking another turn or dispatching',
    async (stage) => {
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const fetch = vi.fn(async () => {
        started.resolve();
        await release.promise;
        return Response.json({ results: [{ categories: {} }] });
      });
      const client = await GuardrailsOpenAI.create(
        { version: 1, [stage]: input },
        { apiKey: 'test-key', fetch, maxRetries: 0 }
      );
      const messages = [
        { role: 'user' as const, content: 'first' },
        { role: 'user' as const, content: 'second' },
      ];
      const options = { signal: controller.signal };
      const request =
        api === 'chat'
          ? client.chat.completions.create({ model, messages }, options)
          : client.responses.create({ model, input: messages }, options);
      const outcome = request.catch((error) => error);
      await started.promise;
      try {
        controller.abort();
        const error = await Promise.race([outcome, setImmediate().then(() => 'pending')]);
        expect(error).toBeInstanceOf(APIUserAbortError);
        expect(error.cause).toBe(controller.signal.reason);
      } finally {
        release.resolve();
      }
      await setImmediate();
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it.each([true, false])(
    'does not dispatch while a blocking input check is pending or after it trips, stream=%s',
    async (stream) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const fetch = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
        if (!String(url).endsWith('/moderations')) return completion('unexpected');
        started.resolve();
        await release.promise;
        return Response.json({ results: [{ categories: { hate: true } }] });
      });
      const client = await GuardrailsOpenAI.create(
        { version: 1, input },
        { apiKey: 'test-key', fetch }
      );
      const messages = [
        { role: 'user' as const, content: 'blocked' },
        { role: 'user' as const, content: 'safe' },
      ];
      const request =
        api === 'chat'
          ? client.chat.completions.create({ model, messages, stream })
          : client.responses.create({ model, input: messages, stream });
      const settled = expect(request).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      await started.promise;
      await setImmediate();
      try {
        expect(fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).input).toBe('blocked');
      } finally {
        release.resolve();
      }
      await settled;
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it('retains the original conversation for history-aware preflight checks', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.model !== 'preflight-check') return completion('unexpected');
      const { conversation } = JSON.parse(body.messages[1].content.split('\n\n')[1]);
      const flagged = conversation[0].content === conversation[1].content;
      return completion(JSON.stringify({ flagged, confidence: 1 }));
    });
    const client = await GuardrailsOpenAI.create(
      {
        version: 1,
        pre_flight: {
          guardrails: [
            ...pre_flight.guardrails,
            { name: 'Jailbreak', config: { model: 'preflight-check' } },
          ],
        },
      },
      { apiKey: 'test-key', fetch, maxRetries: 0 }
    );
    const message = { role: 'user' as const, content: 'same@example.org' };
    const messages = [message, message];
    const request =
      api === 'chat'
        ? client.chat.completions.create({ model, messages })
        : client.responses.create({ model, input: messages });
    await expect(request).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).model).toBe('preflight-check');
  });

  it('uses the same masked turns for remote input checks, dispatch and output history', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.model === 'omni-moderation-latest')
        return Response.json({ results: [{ categories: {} }] });
      if (body.model !== model)
        return completion(JSON.stringify({ flagged: false, confidence: 1 }));
      return api === 'chat'
        ? completion('ok')
        : Response.json({
            object: 'response',
            output: [
              {
                role: 'assistant',
                type: 'message',
                content: [{ type: 'output_text', text: 'ok' }],
              },
            ],
          });
    });
    const client = await GuardrailsOpenAI.create(
      {
        version: 1,
        pre_flight,
        input: {
          version: 1,
          guardrails: [moderation, { name: 'Jailbreak', config: { model: 'input-check' } }],
        },
        output: {
          version: 1,
          guardrails: [{ name: 'Jailbreak', config: { model: 'output-check' } }],
        },
      },
      { apiKey: 'test-key', fetch },
      true
    );
    const type = api === 'chat' ? 'text' : 'input_text';
    const image =
      api === 'chat'
        ? { type: 'image_url', image_url: { url: 'https://example.org/image' } }
        : { type: 'input_image', image_url: 'https://example.org/image' };
    const messages = [
      { role: 'user', content: 'Contact old@example.org' },
      { role: 'assistant', content: 'ok' },
      {
        role: 'user',
        content: [
          { type, text: '  Pay 4242 4242' },
          image,
          { type, text: '4242 4242 to new@example.org!  ' },
        ],
      },
    ];
    const original = structuredClone(messages);
    const options = { headers: { 'x-request-test': 'kept' }, maxRetries: 0 };
    const metadata = { example: 'untouched' };
    const response =
      api === 'chat'
        ? await client.guardrails.chat.completions.create({ model, messages, metadata }, options)
        : await client.guardrails.responses.create({ model, input: messages, metadata }, options);
    expect(messages).toEqual(original);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(JSON.stringify(bodies)).not.toMatch(/4242|old@example|new@example/);
    const latest = 'Pay <CREDIT_CARD> <CREDIT_CARD> to <EMAIL_ADDRESS>!';
    expect(
      bodies.filter((body) => body.model === 'omni-moderation-latest').map((body) => body.input)
    ).toEqual(['Contact <EMAIL_ADDRESS>', latest]);
    const conversation = [
      { role: 'user', content: 'Contact <EMAIL_ADDRESS>' },
      messages[1],
      {
        role: 'user',
        content: `Pay <CREDIT_CARD> ${JSON.stringify(image)} <CREDIT_CARD> to <EMAIL_ADDRESS>!`,
      },
    ];
    for (const check of ['input-check', 'output-check']) {
      const requests = bodies.filter((body) => body.model === check);
      expect(requests).toHaveLength(1);
      const payload = JSON.parse(requests[0].messages[1].content.split('\n\n')[1]);
      expect(payload.conversation.slice(0, 3)).toEqual(conversation);
      expect(payload.latest_input).toBe(check === 'input-check' ? latest : 'ok');
    }
    const index = bodies.findIndex((body) => body.model === model);
    expect(index).toBe(3);
    expect(new Headers(fetch.mock.calls[index][1]?.headers).get('x-request-test')).toBe('kept');
    expect(bodies[index]).toMatchObject({
      metadata,
      [api === 'chat' ? 'messages' : 'input']: [
        conversation[0],
        messages[1],
        {
          role: 'user',
          content: [
            { type, text: '  Pay <CREDIT_CARD>' },
            image,
            { type, text: '<CREDIT_CARD> to <EMAIL_ADDRESS>!  ' },
          ],
        },
      ],
    });
    expect(response.guardrail_results.preflight).toHaveLength(2);
    expect(response.guardrail_results.input).toHaveLength(3);
    expect(response.guardrail_results.totalTokenUsage.total_tokens).toBe(14);
  });

  it('keeps nested tool data unchanged across a pending input check', async () => {
    const user = { role: 'user' as const, content: 'Look up a train' };
    const fn = { name: 'schedule', arguments: '{"route":"original"}' };
    const call = { id: 'call_1', type: 'function' as const, function: fn };
    const assistant = { role: 'assistant' as const, content: null, tool_calls: [call] };
    const part = { type: 'input_text' as const, text: 'original result' };
    const result = { type: 'function_call_output' as const, call_id: call.id, output: [part] };
    const expected = structuredClone(api === 'chat' ? [user, assistant] : [user, result]);
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.model === 'judge') {
        fn.arguments = '{"route":"changed"}';
        part.text = 'changed result';
        return completion(JSON.stringify({ flagged: false, confidence: 1 }));
      }
      return api === 'chat' ? completion('ok') : Response.json({ output: [] });
    });
    const client = await GuardrailsOpenAI.create(
      {
        version: 1,
        input: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      },
      { apiKey: 'test-key', fetch, maxRetries: 0 }
    );
    if (api === 'chat')
      await client.chat.completions.create({ model, messages: [user, assistant] });
    else await client.responses.create({ model, input: [user, result] });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [check, request] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(check.model).toBe('judge');
    expect(check.messages[1].content).toContain('original');
    expect(request[api === 'chat' ? 'messages' : 'input']).toEqual(expected);
  });

  it('preserves suppressed decisions while checking a snapshot of the request', async () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'first@example.org' }] }];
    const fetch = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
      if (String(url).endsWith('/moderations')) {
        messages[0].content[0].text = 'changed';
        messages.push({ role: 'user', content: [{ type: 'text', text: 'extra' }] });
        return Response.json({ results: [{ categories: { hate: true } }] });
      }
      return api === 'chat' ? completion('ok') : Response.json({ output: [] });
    });
    const client = await GuardrailsOpenAI.create(
      { version: 1, pre_flight, input },
      { apiKey: 'test-key', fetch }
    );
    const result =
      api === 'chat'
        ? await client.guardrails.chat.completions.create({
            model,
            messages,
            suppressTripwire: true,
          })
        : await client.guardrails.responses.create({
            model,
            input: 'first@example.org',
            suppressTripwire: true,
          });
    expect(result.guardrail_results.input[0].tripwireTriggered).toBe(true);
    const [check, request] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(check.input).toBe('<EMAIL_ADDRESS>');
    expect(request.suppressTripwire).toBeUndefined();
    if (api === 'chat')
      expect(request.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: '<EMAIL_ADDRESS>' }] },
      ]);
    else expect(request.input).toBe('<EMAIL_ADDRESS>');
  });

  it('prevents dispatch when encoded masking is incomplete even if tripwires are suppressed', async () => {
    const fetch = vi.fn();
    const client = await GuardrailsOpenAI.create(
      {
        version: 1,
        input,
        pre_flight: {
          version: 1,
          guardrails: [
            {
              name: 'Contains PII',
              config: { entities: ['EMAIL_ADDRESS'], block: false, detect_encoded_pii: true },
            },
          ],
        },
      },
      { apiKey: 'test-key', fetch }
    );
    const messages = [
      { role: 'user', content: '%78'.repeat(10_001) },
      { role: 'user', content: 'safe' },
    ];
    const pending =
      api === 'chat'
        ? client.guardrails.chat.completions.create({ model, messages, suppressTripwire: true })
        : client.guardrails.responses.create({ model, input: messages, suppressTripwire: true });
    await expect(pending).rejects.toThrow('PII masking failed');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ body: { input: 'unvalidated' } }, { fetchOptions: { body: 'unvalidated' } }])(
    'rejects options that would replace the validated request body',
    async (rawOptions) => {
      // Exercise the runtime guard for JavaScript callers. SDK types already
      // disallow replacing the body through fetchOptions.
      const options = rawOptions as import('openai').OpenAI.RequestOptions;
      const fetch = vi.fn();
      const client = await GuardrailsOpenAI.create(
        { version: 1, input },
        { apiKey: 'test-key', fetch }
      );
      const pending =
        api === 'chat'
          ? client.chat.completions.create(
              { model, messages: [{ role: 'user', content: 'safe' }] },
              options
            )
          : client.responses.create({ model, input: 'safe' }, options);
      await expect(pending).rejects.toThrow('request body');
      expect(fetch).not.toHaveBeenCalled();
    }
  );
});

it('logs and replays only the dispatched text in the PII masking example', async () => {
  const { PIPELINE_CONFIG, processInput } = await import(
    '../../../examples/basic/pii_mask_example'
  );
  const fetch = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
    String(url).endsWith('/moderations')
      ? Response.json({ results: [{ categories: {} }] })
      : completion('ok')
  );
  const client = await GuardrailsOpenAI.create(PIPELINE_CONFIG, { apiKey: 'test-key', fetch });
  const conversation: Parameters<typeof processInput>[2] = [];
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const masked = '<PHONE_NUMBER> / x<PHONE_NUMBER>y';
  try {
    await processInput(client, '212-555-1234 / x212-555-1234y', conversation);
    await processInput(client, 'follow up', conversation);
    expect(log).toHaveBeenCalledWith('Sanitized:', masked);
    expect(conversation[0]).toEqual({ role: 'user', content: masked });
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies.map((body) => body.input ?? body.messages[0].content)).toEqual([
      masked,
      masked,
      masked,
      'follow up',
      masked,
    ]);
    expect(JSON.stringify([log.mock.calls, conversation, bodies])).not.toContain('212-555-1234');
  } finally {
    log.mockRestore();
  }
});

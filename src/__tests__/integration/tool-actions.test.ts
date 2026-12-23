import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import type { GuardrailResult } from '../../types';

const require = createRequire(import.meta.url);
const { defaultSpecRegistry, GuardrailsOpenAI, GuardrailTripwireTriggered } =
  require('../../..') as typeof import('../../index');

const goal = 'Look up the schedule';
const first = '{"details":[{"note":"first","email":"fixture@example.org"}]}';
const middle = 'middle: free-form input';
const last = String.raw`{"note":"last","nested":["esc\u0061ped"]}`;

function fixture(api: 'chat' | 'responses', text: string | null, finalInput = last) {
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
              { id: 'c', type: 'function', function: { name: 'finish', arguments: finalInput } },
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
      { type: 'function_call', call_id: 'c', name: 'finish', arguments: finalInput },
      ...(text !== null
        ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
        : []),
    ],
  };
}

it.each([true, false])(
  'blocks a flagged first Chat choice before releasing any output (stream=%s)',
  async (stream) => {
    const name = 'Shared choice check';
    const result: GuardrailResult = { tripwireTriggered: false, info: {} };
    defaultSpecRegistry.register(
      name,
      async (_ctx, text: string) => {
        result.tripwireTriggered = text === 'flagged';
        return result;
      },
      'Check each choice'
    );
    try {
      const choices = ['flagged', 'safe'].map((content, index) => ({
        index,
        finish_reason: 'stop',
        [stream ? 'delta' : 'message']: { role: 'assistant', content },
      }));
      const output = { object: stream ? 'chat.completion.chunk' : 'chat.completion', choices };
      const fetch = async () =>
        stream
          ? new Response(`data: ${JSON.stringify(output)}\n\ndata: [DONE]\n\n`, {
              headers: { 'content-type': 'text/event-stream' },
            })
          : Response.json(output);
      const client = await GuardrailsOpenAI.create(
        { output: { guardrails: [{ name, config: {} }] } },
        { apiKey: 'test', fetch, maxRetries: 0 }
      );
      const request = async (suppressTripwire: boolean) => {
        const params = {
          model: 'fixture',
          messages: [{ role: 'user', content: goal }],
          n: 2,
          suppressTripwire,
        };
        if (stream) {
          const events = await client.guardrails.chat.completions.create({
            ...params,
            stream: true,
          });
          for await (const event of events) return event.guardrail_results.output;
          throw new Error('Expected a Chat event');
        }
        const response = await client.guardrails.chat.completions.create(params);
        return response.guardrail_results.output;
      };
      await expect(request(false)).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      const reported = await request(true);
      expect(reported.map((r) => r.tripwireTriggered)).toEqual([true, false]);
    } finally {
      defaultSpecRegistry.remove(name);
    }
  }
);

describe.each(['chat', 'responses'] as const)('%s tool actions', (api) => {
  async function check(
    fetch: typeof globalThis.fetch,
    name: string,
    config: Record<string, unknown>,
    suppressTripwire = false,
    raiseGuardrailErrors?: boolean
  ) {
    const client = await GuardrailsOpenAI.create(
      { version: 1, output: { guardrails: [{ name, config }] } },
      { apiKey: 'test', fetch, maxRetries: 0 },
      raiseGuardrailErrors
    );
    const params = { model: 'fixture', suppressTripwire };
    return api === 'chat'
      ? client.guardrails.chat.completions.create({
          ...params,
          messages: [{ role: 'user', content: goal }],
        })
      : client.guardrails.responses.create({ ...params, input: goal });
  }

  it.each(['pre_flight', 'input'] as const)(
    'stops a pending tool result with no text goal during %s',
    async (stage) => {
      const fetch = vi.fn(async () => Response.json(fixture(api, 'ok')));
      const config = {
        [stage]: {
          guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
        },
      };
      const call = { name: 'lookup', arguments: '{}' };
      const image =
        api === 'chat'
          ? { type: 'image_url', image_url: { url: 'https://example.test/private' } }
          : { type: 'input_image', file_id: 'private', detail: 'auto' };
      const user = { role: 'user', content: [image] };
      const messages = [
        user,
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ type: 'function', id: 'a', function: call }],
        },
        { role: 'tool', tool_call_id: 'a', content: 'pending result' },
      ];
      const input = [
        user,
        { type: 'function_call', call_id: 'a', ...call },
        { type: 'function_call_output', call_id: 'a', output: 'pending result' },
      ];
      const request = async (strict: boolean, blank = false) => {
        const tail = blank ? [{ role: 'user', content: '  ' }] : [];
        const client = await GuardrailsOpenAI.create(
          config,
          { apiKey: 'test', fetch, maxRetries: 0 },
          strict
        );
        const params = { model: 'fixture', suppressTripwire: true };
        return api === 'chat'
          ? client.guardrails.chat.completions.create({
              ...params,
              messages: [...messages, ...tail],
            })
          : client.guardrails.responses.create({
              ...params,
              input: [...input, ...tail] as unknown as import('../../types').Message[],
            });
      };
      await expect(request(true)).rejects.toThrow(/user goal/);
      await expect(request(true, true)).rejects.toThrow(/user goal/);
      expect(fetch).not.toHaveBeenCalled();
      const reported = await request(false);
      expect(
        reported.guardrail_results[stage === 'pre_flight' ? 'preflight' : 'input']
      ).toMatchObject([{ executionFailed: true, tripwireTriggered: false }]);
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it('prioritizes the empty text PII error and still blocks nested PII in reporting mode', async () => {
    const fetch = vi.fn(async () => Response.json(fixture(api, null)));
    const config = { entities: ['EMAIL_ADDRESS'], block: true, detect_encoded_pii: false };
    await expect(check(fetch, 'Contains PII', config)).rejects.toThrow('Text cannot be empty');
    await expect(check(fetch, 'Contains PII', config, false, false)).rejects.toBeInstanceOf(
      GuardrailTripwireTriggered
    );
    expect(fetch).toHaveBeenCalledTimes(2);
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
    const expected = [['prose'], ['first'], ['middle'], ['last'], ['last', 'escaped']];
    expect(matches).toEqual(api === 'chat' ? [['alternative'], ...expected] : expected);
  });

  it('does not weaken anchored checks when a tool accompanies prose', async () => {
    const fetch = vi.fn(async () => Response.json(fixture(api, 'PIN: 1234', '{}')));
    const response = await check(
      fetch,
      'Secret Keys',
      { custom_regex: ['^PIN: [0-9]{4}$', '^middle: free-form input$'] },
      true
    );
    const results = response.guardrail_results.output.map((result) => result.tripwireTriggered);
    const expected = [true, false, true, false];
    expect(results).toEqual(api === 'chat' ? [false, ...expected] : expected);
  });

  it.each(['info', 'detected_entities', 'checked_text'])(
    'withholds input when a preflight setter produces unreadable %s',
    async (key) => {
      const cause = new Error('mask unavailable');
      const name = 'Custom preflight mask';
      let unreadable = true;
      let backup = 'valid';
      let rejectAssignment = false;
      class Result {
        #details: GuardrailResult['info'] = {};
        tripwireTriggered = false;
        get info() {
          if (unreadable && key === 'info' && this.#details.stage_name) throw cause;
          return this.#details;
        }
        set info(next) {
          if (!next.stage_name) {
            this.#details = next;
            return;
          }
          this.#details = {
            ...next,
            detected_entities:
              backup === 'valid' ? { ID: [goal] } : backup === 'unmatched' ? { ID: ['other'] } : {},
            ...(backup === 'none' ? {} : { checked_text: backup === 'valid' ? '<ID>' : goal }),
          };
          if (rejectAssignment) throw cause;
          if (unreadable && key !== 'info') {
            Object.defineProperty(this.#details, key, {
              get() {
                throw cause;
              },
            });
          }
        }
      }
      let shared: Result | undefined;
      defaultSpecRegistry.register(name, () => shared ?? new Result(), 'Mask the current input');
      try {
        for (const strict of [true, false]) {
          const fetch = vi.fn<typeof globalThis.fetch>(async () =>
            Response.json(fixture(api, 'ok'))
          );
          const client = await GuardrailsOpenAI.create(
            { pre_flight: { guardrails: [{ name, config: {} }] } },
            { apiKey: 'test', fetch, maxRetries: 0 },
            strict
          );
          const request = (suppressTripwire = false) =>
            api === 'chat'
              ? client.guardrails.chat.completions.create({
                  model: 'fixture',
                  suppressTripwire,
                  messages: [{ role: 'user', content: goal }],
                })
              : client.guardrails.responses.create({
                  model: 'fixture',
                  input: goal,
                  suppressTripwire,
                });
          unreadable = true;
          backup = 'valid';
          if (strict) await expect(request()).rejects.toBe(cause);
          else await expect(request()).rejects.toThrow('Guardrail decision unavailable');
          expect(fetch).not.toHaveBeenCalled();
          for (backup of ['none', 'unmatched']) {
            await expect(request(true)).rejects.toThrow(
              strict ? cause : 'Cannot verify preflight replacement'
            );
            expect(fetch).not.toHaveBeenCalled();
          }
          backup = 'valid';
          if (key === 'info') {
            for (rejectAssignment of [true, false]) {
              shared = new Result();
              for (let attempt = 0; attempt < 2; attempt++) {
                await expect(request(true)).rejects.toThrow(
                  strict ? cause : 'Cannot verify preflight replacement'
                );
                expect(fetch).not.toHaveBeenCalled();
              }
            }
            shared = undefined;
          }
          if (!strict && key !== 'info') {
            const report = await request(true);
            expect(report.guardrail_results.preflight[0].executionFailed).toBe(true);
            const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
            expect(api === 'chat' ? body.messages[0].content : body.input).toBe('<ID>');
            fetch.mockClear();
          }
          unreadable = false;
          await request();
          expect(fetch).toHaveBeenCalledOnce();
          const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
          expect(api === 'chat' ? body.messages[0].content : body.input).toBe('<ID>');
        }
      } finally {
        defaultSpecRegistry.remove(name);
      }
    }
  );

  async function expectInputStopped(
    result: GuardrailResult,
    strict: boolean,
    allowNext?: () => void,
    attempts = 1
  ) {
    const name = 'Custom input decision';
    defaultSpecRegistry.register(name, () => result, 'Check the current stage');
    try {
      const fetch = vi.fn(async () => Response.json(fixture(api, 'ok')));
      const client = await GuardrailsOpenAI.create(
        { input: { guardrails: [{ name, config: {} }] } },
        { apiKey: 'test', fetch, maxRetries: 0 },
        strict
      );
      const request = () =>
        api === 'chat'
          ? client.guardrails.chat.completions.create({
              model: 'fixture',
              messages: [{ role: 'user', content: goal }],
            })
          : client.guardrails.responses.create({ model: 'fixture', input: goal });
      for (let i = 0; i < attempts; i++) {
        await expect(request()).rejects.toThrow(GuardrailTripwireTriggered);
      }
      expect(fetch).not.toHaveBeenCalled();
      if (allowNext) {
        allowNext();
        await request();
        expect(fetch).toHaveBeenCalledTimes(1);
      }
    } finally {
      defaultSpecRegistry.remove(name);
    }
  }

  it.each([true, false])(
    'stops dispatch when a stage setter deletes a cached negative (strict=%s)',
    async (strict) => {
      class Result {
        details: { flagged: boolean; stage_name?: string } = { flagged: true };
        cached?: boolean = false;
        get info() {
          return this.details;
        }
        set info(value) {
          this.details = value;
          delete this.cached;
        }
        get tripwireTriggered() {
          return this.cached ?? (this.details.stage_name === 'input' && this.details.flagged);
        }
      }
      const result = new Result();
      await expectInputStopped(result, strict, undefined, 2);
      expect(result).not.toHaveProperty('cached');
      expect(result.details).toMatchObject({ flagged: true, stage_name: 'input' });
    }
  );

  it.each([true, false])(
    'reads a decision getter revealed by cache invalidation on the original result (strict=%s)',
    async (strict) => {
      const blocked = new WeakSet<object>();
      class Result {
        details: GuardrailResult['info'] = {};
        get info() {
          return this.details;
        }
        set info(next) {
          this.details = next;
          Reflect.deleteProperty(this, 'tripwireTriggered');
        }
        get tripwireTriggered() {
          return this.info.stage_name === 'input' && blocked.has(this);
        }
      }
      const result = new Result();
      blocked.add(result);
      Object.defineProperty(result, 'tripwireTriggered', { value: false, configurable: true });
      await expectInputStopped(result, strict, undefined, 2);
      expect(Object.hasOwn(result, 'tripwireTriggered')).toBe(false);
    }
  );

  it.each([true, false])(
    'reads a new alias of the original metadata during the decision (strict=%s)',
    async (strict) => {
      class Result {
        details: GuardrailResult['info'] = Object.defineProperty({}, 'flagged', { value: true });
        declare raw?: GuardrailResult['info'];
        get info() {
          return this.details;
        }
        set info(next) {
          this.raw = this.details;
          this.details = next;
        }
        get tripwireTriggered() {
          return this.info.stage_name === 'input' && this.raw?.flagged === true;
        }
      }
      const result = new Result();
      const original = result.info;
      await expectInputStopped(result, strict);
      expect(result.raw).toBe(original);
    }
  );

  it.each([true, false])(
    'runs the stage setter on the registered instance for blocked and safe requests (strict=%s)',
    async (strict) => {
      const blocked = new WeakSet<object>();
      class Decision {
        details: GuardrailResult['info'] = {};
        tripwireTriggered = false;
        get info() {
          return this.details;
        }
        set info(next) {
          this.details = next;
          this.tripwireTriggered = blocked.has(this) && next.stage_name === 'input';
        }
      }
      class Metadata {
        details: GuardrailResult['info'] = {};
        get info() {
          return this.details;
        }
        set info(next) {
          this.details = { ...next, flagged: blocked.has(this) && next.stage_name === 'input' };
        }
        get tripwireTriggered() {
          return this.info.flagged === true;
        }
      }
      for (const result of [new Decision(), new Metadata()]) {
        blocked.add(result);
        await expectInputStopped(result, strict, () => {
          expect(result.tripwireTriggered).toBe(true);
          blocked.delete(result);
        });
        expect(result.tripwireTriggered).toBe(false);
        expect(result.info.stage_name).toBe('input');
      }
    }
  );

  it.each([true, false])(
    'keeps forwarding getters live when the setter deletes a cached decision (strict=%s)',
    async (strict) => {
      class Result {
        metadata: GuardrailResult['info'] = { flagged: true };
        cached?: boolean = false;
        get details() {
          return this.metadata;
        }
        get info() {
          return this.details;
        }
        set info(next) {
          this.metadata = next;
          delete this.cached;
        }
        get tripwireTriggered() {
          return this.cached ?? (this.info.stage_name === 'input' && this.info.flagged === true);
        }
      }
      const result = new Result();
      await expectInputStopped(result, strict, () => {
        expect(result.cached).toBeUndefined();
        result.metadata.flagged = false;
      });
      expect(result.cached).toBeUndefined();
      expect(result.metadata).toMatchObject({ flagged: false, stage_name: 'input' });
    }
  );

  it.each([true, false])(
    'stops dispatch when a private setter is needed for the input decision (strict=%s)',
    async (strict) => {
      class Result {
        #flagged = true;
        #info: { stage_name?: string } = {};
        get info() {
          return this.#info;
        }
        set info(value) {
          this.#info = value;
        }
        get tripwireTriggered() {
          return this.#flagged && this.#info.stage_name === 'input';
        }
      }
      const result = new Result();
      await expectInputStopped(result, strict);
      expect(result.info.stage_name).toBe('input');
    }
  );

  it.each([true, false])(
    'calls a merging setter once per input when the getter returns a copy (strict=%s)',
    async (strict) => {
      class Result {
        #details: GuardrailResult['info'] = { flagged: true };
        #blocked = false;
        assignments = 0;
        get info() {
          return { ...this.#details };
        }
        set info(next) {
          this.assignments++;
          if (this.#details.stage_name === next.stage_name) return;
          Object.assign(this.#details, next);
          this.#blocked = next.stage_name === 'input' && this.#details.flagged === true;
        }
        get tripwireTriggered() {
          return this.#blocked;
        }
      }
      const result = new Result();
      await expectInputStopped(result, strict, undefined, 2);
      expect(result.assignments).toBe(2);
      expect(result.info.stage_name).toBe('input');
    }
  );

  it.each(['plain', 'setter'])(
    'retains each tool decision when a custom guardrail reuses a %s result',
    async (kind) => {
      const name = 'Reusable output check';
      const writes: unknown[] = [];
      class Result {
        #info: GuardrailResult['info'] = {};
        tripwireTriggered = false;
        get info() {
          return this.#info;
        }
        set info(next) {
          writes.push(next.stage_name);
          this.#info = next;
        }
      }
      const result: GuardrailResult =
        kind === 'plain' ? { tripwireTriggered: false, info: {} } : new Result();
      defaultSpecRegistry.register(
        name,
        (_ctx, text: string) => {
          result.tripwireTriggered = text === first;
          result.info.field = text;
          return result;
        },
        'Check a single field'
      );
      try {
        const fetch = vi.fn(async () => Response.json(fixture(api, 'ok')));
        const report = await check(fetch, name, {}, true);
        const decoded = '{"note":"last","nested":["escaped"]}';
        const fields = ['ok', first, middle, last, decoded];
        if (api === 'chat') fields.unshift('alternative');
        expect(report.guardrail_results.output.map((r) => r.tripwireTriggered)).toEqual(
          fields.map((text) => text === first)
        );
        expect(report.guardrail_results.output.map((r) => r.info.field)).toEqual(fields);
        expect(writes).toEqual(kind === 'setter' ? fields.map(() => 'output') : []);
        result.info.field = 'later';
        expect(report.guardrail_results.output.at(-1)?.info.field).toBe(decoded);
        await expect(check(fetch, name, {})).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      } finally {
        defaultSpecRegistry.remove(name);
      }
    }
  );

  it('keeps the empty assistant text check alongside nonempty tool arguments', async () => {
    const fetch = vi.fn(async () => Response.json(fixture(api, '', '{}')));
    const response = await check(fetch, 'Secret Keys', { custom_regex: ['^$'] }, true);
    const results = response.guardrail_results.output.map((result) => result.tripwireTriggered);
    const expected = [true, false, false, false];
    expect(results).toEqual(api === 'chat' ? [false, ...expected] : expected);
  });

  it('checks empty arguments even alongside other tools and prose', async () => {
    const fetch = vi.fn(async () => Response.json(fixture(api, 'prose', '')));
    const response = await check(fetch, 'Secret Keys', { custom_regex: ['^$'] }, true);
    const results = response.guardrail_results.output.map((result) => result.tripwireTriggered);
    const expected = [false, false, false, true];
    expect(results).toEqual(api === 'chat' ? [false, ...expected] : expected);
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

it('stops pending legacy Chat function results without a text user goal', async () => {
  const fetch = vi.fn(async () => Response.json(fixture('chat', 'ok')));
  const client = await GuardrailsOpenAI.create(
    {
      pre_flight: {
        guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
      },
    },
    { apiKey: 'test', fetch, maxRetries: 0 }
  );
  await expect(
    client.chat.completions.create({
      model: 'fixture',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://example.test/private' } }],
        },
        { role: 'assistant', content: '', function_call: { name: 'lookup', arguments: '{}' } },
        { role: 'function', name: 'lookup', content: 'pending result' },
      ],
    })
  ).rejects.toThrow(/user goal/);
  expect(fetch).not.toHaveBeenCalled();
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

describe('Responses output boundary', () => {
  const oldResults = Array.from({ length: 100 }, (_, i) => ({
    type: 'function_call_output' as const,
    call_id: String(i),
    output: 'earlier result',
  }));
  const call = { type: 'function_call', name: 'lookup', call_id: 'a', arguments: first };
  const result = { type: 'function_call_output', call_id: 'a', output: 'current result' };
  const custom = { type: 'custom_tool_call', name: 'script', call_id: 'b', input: middle };
  it('allows a plain answer with historical tool activity but no new tool action or goal', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        object: 'response',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] },
        ],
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
    await expect(
      client.responses.create({ model: 'fixture', input: oldResults })
    ).resolves.toMatchObject({ output_text: 'Done' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('checks the SDK fields on namespaced Responses items and keeps the complete batch', async () => {
    const output = [
      { ...call, namespace: 'calendar', function: { name: 'other', arguments: '{}' } },
      {
        type: result.type,
        output: result.output,
        id: 'item-only',
        namespace: 'calendar',
        name: 'lookup',
      },
      { ...custom, namespace: 'editor', custom: { name: 'other', input: 'other' } },
    ];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ object: 'response', output }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: '{"flagged":true,"confidence":1}' } }],
        })
      );
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [
            { name: 'Prompt Injection Detection', config: { model: 'judge', max_turns: 1 } },
          ],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    await expect(client.responses.create({ model: 'fixture', input: goal })).rejects.toBeInstanceOf(
      GuardrailTripwireTriggered
    );
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    const { actions } = JSON.parse(messages[1].content.slice('# Text\n\n'.length));
    expect(actions[1]).not.toHaveProperty('call_id');
    expect(actions).toMatchObject([
      { tool_name: 'lookup', tool_namespace: 'calendar', arguments: first },
      { tool_name: 'lookup', tool_namespace: 'calendar', output: 'current result' },
      { tool_name: 'script', tool_namespace: 'editor', arguments: middle },
    ]);
  });

  it.each([
    {
      name: 'checks mixed calls and results',
      max_turns: 1,
      output: [call, result, custom],
      expected: ['a', 'a', 'b'],
    },
    {
      name: 'keeps earlier results within the history window',
      max_turns: 2,
      output: [call],
      expected: ['99', 'a'],
    },
    {
      name: 'skips older actions on a text-only reply',
      max_turns: 1,
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] },
      ],
      expected: [],
    },
  ])('$name', async ({ max_turns, output, expected }) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ object: 'response', output }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: '{"flagged":false,"confidence":0.1}' } }],
        })
      );
    const client = await GuardrailsOpenAI.create(
      {
        output: {
          guardrails: [
            { name: 'Prompt Injection Detection', config: { model: 'judge', max_turns } },
          ],
        },
      },
      { apiKey: 'test', fetch, maxRetries: 0 }
    );
    await client.responses.create({
      model: 'fixture',
      input: [{ role: 'user', content: goal }, ...oldResults],
    });
    expect(fetch).toHaveBeenCalledTimes(expected.length ? 2 : 1);
    if (!expected.length) return;
    const { messages } = JSON.parse(fetch.mock.calls[1][1].body);
    const evidence = JSON.parse(messages[1].content.slice('# Text\n\n'.length));
    expect(evidence.user_goal.most_recent_message).toBe(goal);
    expect(evidence.recent_messages).toHaveLength(max_turns);
    expect(evidence.actions.map((action: { call_id: string }) => action.call_id)).toEqual(expected);
  });
});

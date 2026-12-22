import assert from 'node:assert/strict';
import { APIUserAbortError, OpenAI } from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuardrailsBaseClient, type GuardrailsResponse } from '../../base-client';
import { GuardrailExecutionError, GuardrailTripwireTriggered } from '../../exceptions';
import { GuardrailRegistry } from '../../registry';
import { Chat } from '../../resources/chat';
import { Responses } from '../../resources/responses';
import { StreamingMixin } from '../../streaming';
import type { GuardrailLLMContext, GuardrailResult } from '../../types';

class OutputTestClient extends GuardrailsBaseClient {
  constructor(
    check: () => GuardrailResult | Promise<GuardrailResult>,
    strict: boolean | undefined
  ) {
    super();
    const registry = new GuardrailRegistry();
    registry.register('Output fixture', vi.fn(check), 'Inert output check');
    const spec = registry.get('Output fixture');
    assert(spec);
    this.guardrails = {
      pre_flight: [],
      input: [],
      output: [spec.instantiate({})],
    };
    this._resourceClient = new OpenAI({ apiKey: 'test-key' });
    this.context = this.createDefaultContext();
    if (strict !== undefined) this.raiseGuardrailErrors = strict;
    vi.spyOn(this._resourceClient.chat.completions, 'create').mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'Hello' } }],
    } as OpenAI.Chat.Completions.ChatCompletion);
    vi.spyOn(this._resourceClient.responses, 'create').mockResolvedValue({
      output: [],
      output_text: 'Hello',
    } as unknown as OpenAI.Responses.Response);
  }

  protected createDefaultContext(): GuardrailLLMContext {
    return { guardrailLlm: this._resourceClient };
  }

  protected overrideResources(): void {
    /* Resources are constructed explicitly below. */
  }
}

describe('output execution-error policy', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])('rejects late synchronous validation, extra field=%s', async (extra) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const check = vi.fn(() => {
      // Synchronous work can cross the deadline before the timer callback runs.
      now.mockReturnValue(300_001);
      return { tripwireTriggered: false, info: {} };
    });
    const client = new OutputTestClient(check, false);
    async function* chunks() {
      yield { type: 'response.output_text.delta', delta: 'Hello' };
      if (extra) yield { type: 'response.audio.transcript.delta', delta: 'Other' };
    }
    const iterator = StreamingMixin.streamWithGuardrailsSync(client, chunks(), [], [], [], true);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    expect(check).toHaveBeenCalledOnce();
  });

  for (const failureKind of [
    'throw',
    'result',
    'result without exception',
    'tripwire throw',
    'tripwire result',
  ] as const) {
    for (const strict of [true, false, undefined]) {
      describe(`${failureKind}, strict=${strict}`, () => {
        const setup = () => {
          vi.spyOn(console, 'error').mockImplementation(() => undefined);
          const error = failureKind.startsWith('tripwire')
            ? Object.freeze(new GuardrailTripwireTriggered({ tripwireTriggered: true, info: {} }))
            : new Error('Inert check unavailable');
          const client = new OutputTestClient(() => {
            if (failureKind === 'throw' || failureKind === 'tripwire throw') throw error;
            return {
              tripwireTriggered: false,
              executionFailed: true,
              ...(failureKind === 'result without exception' ? {} : { originalException: error }),
              info: {},
            };
          }, strict);
          return { client, error };
        };

        for (const suppressTripwire of [false, true]) {
          for (const api of ['chat', 'responses'] as const) {
            it(`${api} non-streaming, suppressTripwire=${suppressTripwire}`, async () => {
              const { client, error } = setup();
              const response =
                api === 'chat'
                  ? new Chat(client).completions.create({
                      model: 'test-model',
                      messages: [{ role: 'user', content: 'Hi' }],
                      suppressTripwire,
                    })
                  : new Responses(client).create({
                      model: 'test-model',
                      input: 'Hi',
                      suppressTripwire,
                    });
              if (strict !== false) {
                if (failureKind === 'result without exception') {
                  await expect(response).rejects.toThrow('Guardrail execution failed');
                } else {
                  await expect(response).rejects.toBe(error);
                }
              } else {
                const result = (await response).guardrail_results.output[0];
                expect(result.executionFailed).toBe(true);
                expect(result.originalException).toBe(
                  failureKind === 'result without exception' ? undefined : error
                );
              }
            });
          }
        }

        for (const suppressTripwire of [false, true]) {
          it(`streaming suppressTripwire=${suppressTripwire}`, async () => {
            const { client, error } = setup();
            async function* chunks() {
              yield { choices: [{ delta: { content: 'Hello' } }] };
            }
            const iterator = StreamingMixin.streamWithGuardrailsSync(
              client,
              chunks(),
              [],
              [],
              [],
              suppressTripwire
            );
            const yielded: GuardrailsResponse[] = [];
            const consume = async () => {
              for await (const response of iterator) yielded.push(response);
            };
            if (strict !== false) {
              if (failureKind === 'result without exception') {
                await expect(consume()).rejects.toThrow('Guardrail execution failed');
              } else {
                await expect(consume()).rejects.toBe(error);
              }
              expect(yielded).toHaveLength(0);
            } else {
              await consume();
              expect(yielded).toHaveLength(2);
              for (const response of yielded) {
                const result = response.guardrail_results.output[0];
                expect(result.executionFailed).toBe(true);
                expect(result.originalException).toBe(
                  failureKind === 'result without exception' ? undefined : error
                );
              }
            }
          });
        }
      });
    }
  }

  for (const strict of [true, false, undefined]) {
    for (const tripwireTriggered of [false, true]) {
      it(`preserves suppressed short-stream output with strict=${strict}, tripwire=${tripwireTriggered}`, async () => {
        const check = vi.fn(() => ({ tripwireTriggered, info: {} }));
        const client = new OutputTestClient(check, strict);
        const chunk = { choices: [{ delta: { content: 'Hello' } }] };
        async function* chunks() {
          yield chunk;
        }
        const yielded: GuardrailsResponse[] = [];
        for await (const response of StreamingMixin.streamWithGuardrailsSync(
          client,
          chunks(),
          [],
          [],
          [],
          true
        )) {
          yielded.push(response);
        }
        expect(check).toHaveBeenCalledOnce();
        expect(yielded).toHaveLength(2);
        expect(yielded[0]).toMatchObject(chunk);
        expect(yielded[1]).toMatchObject({ type: 'final', accumulated_text: 'Hello' });
        for (const response of yielded) {
          expect(response.guardrail_results.output).toMatchObject([{ tripwireTriggered }]);
        }
      });
    }
  }

  for (const api of ['chat', 'responses'] as const) {
    for (const count of [99, 100, 101, 200]) {
      for (const suppressTripwire of [false, true]) {
        it(`${api}: checks the full output once after ${count} chunks, suppression=${suppressTripwire}`, async () => {
          const check = vi.fn(() => ({ tripwireTriggered: false, info: {} }));
          const client = new OutputTestClient(check, true);
          async function* chunks() {
            for (let index = 0; index < count; index++) {
              yield api === 'chat'
                ? { choices: [{ delta: { content: 'Hello' } }] }
                : { type: 'response.output_text.delta', delta: 'Hello' };
            }
            if (api === 'responses') {
              yield { type: 'response.output_text.done', text: 'Hello'.repeat(count) };
            }
          }
          const yielded: GuardrailsResponse[] = [];
          for await (const response of StreamingMixin.streamWithGuardrailsSync(
            client,
            chunks(),
            [],
            [],
            [],
            suppressTripwire
          )) {
            yielded.push(response);
          }
          expect(check).toHaveBeenCalledOnce();
          expect(yielded).toHaveLength(count + (api === 'responses' ? 2 : 1));
          expect(yielded.at(-1)).toMatchObject({ accumulated_text: 'Hello'.repeat(count) });
        });
      }
    }
  }

  for (const interval of [1, 100]) {
    it(`prioritizes execution failures over violations at interval ${interval}`, async () => {
      const error = Object.freeze(
        new GuardrailTripwireTriggered({ tripwireTriggered: false, info: {} })
      );
      const client = new OutputTestClient(
        () => ({
          tripwireTriggered: true,
          executionFailed: true,
          originalException: error,
          info: {},
        }),
        true
      );
      async function* chunks() {
        yield { type: 'response.output_text.delta', delta: 'Hello' };
      }
      const yielded: GuardrailsResponse[] = [];
      await expect(async () => {
        for await (const response of new StreamingMixin().streamWithGuardrails.call(
          client,
          chunks(),
          [],
          [],
          [],
          interval
        ))
          yielded.push(response);
      }).rejects.toBe(error);
      expect(yielded).toHaveLength(0);
    });

    it(`rejects genuine violations before delivery at interval ${interval}`, async () => {
      const result = { tripwireTriggered: true, info: {} };
      const client = new OutputTestClient(() => result, true);
      async function* chunks() {
        yield { type: 'response.output_text.delta', delta: 'Hello' };
      }
      const yielded: GuardrailsResponse[] = [];
      await expect(async () => {
        for await (const response of new StreamingMixin().streamWithGuardrails.call(
          client,
          chunks(),
          [],
          [],
          [],
          interval
        ))
          yielded.push(response);
      }).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      expect(yielded).toHaveLength(0);
    });
  }

  it('applies strict policy enabled before the check starts', async () => {
    const error = new Error('Inert check failure');
    const check = vi.fn(() => ({
      tripwireTriggered: false,
      executionFailed: true,
      originalException: error,
      info: {},
    }));
    const client = new OutputTestClient(check, false);
    async function* chunks() {
      yield { type: 'response.output_text.delta', delta: 'Hello' };
      client.raiseGuardrailErrors = true;
    }
    const iterator = new StreamingMixin().streamWithGuardrails.call(
      client,
      chunks(),
      [],
      [],
      [],
      1,
      true
    );
    await expect(iterator.next()).rejects.toBe(error);
    expect(check).toHaveBeenCalledOnce();
  });

  it('starts no further argument checks after a stream is cancelled', async () => {
    const pending = Promise.withResolvers<GuardrailResult>();
    const started = Promise.withResolvers<void>();
    const check = vi.fn(() => {
      started.resolve();
      return pending.promise;
    });
    const client = new OutputTestClient(check, true);
    const controller = new AbortController();
    async function* chunks() {
      yield { choices: [{ delta: { function_call: { name: 'lookup', arguments: '{}' } } }] };
    }
    const iterator = StreamingMixin.streamWithGuardrailsSync(
      client,
      chunks(),
      [],
      [],
      [],
      false,
      controller.signal
    );
    const first = iterator.next();
    await started.promise;
    controller.abort();
    await expect(first).rejects.toBeInstanceOf(APIUserAbortError);
    pending.resolve({ tripwireTriggered: false, info: {} });
    await new Promise((resolve) => setImmediate(resolve));
    expect(check).toHaveBeenCalledOnce();
  });

  it('uses the policy in effect when a pending check settles', async () => {
    const error = new Error('Inert pending check failure');
    const result: GuardrailResult = {
      tripwireTriggered: false,
      executionFailed: true,
      originalException: error,
      info: {},
    };
    let finish!: (result: GuardrailResult) => void;
    const pending = new Promise<GuardrailResult>((resolve) => {
      finish = resolve;
    });
    let started!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const check = vi
      .fn<() => GuardrailResult | Promise<GuardrailResult>>()
      .mockImplementationOnce(() => {
        started();
        return pending;
      })
      .mockReturnValue(result);
    const client = new OutputTestClient(check, true);
    async function* chunks() {
      yield { type: 'response.output_text.delta', delta: 'Hello' };
    }
    const iterator = new StreamingMixin().streamWithGuardrails.call(
      client,
      chunks(),
      [],
      [],
      [],
      1,
      true
    );
    const next = iterator.next();
    try {
      await checkStarted;
      client.raiseGuardrailErrors = false;
      finish(result);
      expect((await next).value.guardrail_results.output[0].executionFailed).toBe(true);
      expect(check).toHaveBeenCalledOnce();
    } finally {
      finish(result);
      await iterator.return(undefined);
    }
  });
});

import { APIUserAbortError } from 'openai';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { GuardrailsBaseClient, type GuardrailsResponse } from '../../base-client';
import { GuardrailExecutionError, GuardrailTripwireTriggered } from '../../exceptions';
import { StreamingMixin } from '../../streaming';
import type { GuardrailResult } from '../../types';

class StreamingTestClient extends GuardrailsBaseClient {
  protected createDefaultContext(): never {
    throw new Error('No network context is needed for these fixtures');
  }

  protected overrideResources(): void {}

  disableOutput() {
    this.guardrails = { pre_flight: [], input: [], output: [] };
  }
}

const chat = (content: string) => ({ choices: [{ delta: { content } }] });
const delta = (value: string) => ({
  type: 'response.output_text.delta',
  delta: value,
  item_id: 'message_1',
  output_index: 0,
  content_index: 0,
});

async function* streamEvents(events: unknown[]) {
  yield* events;
}

async function collect(iterator: AsyncIterableIterator<GuardrailsResponse>) {
  const results: GuardrailsResponse[] = [];
  for await (const value of iterator) results.push(value);
  return results;
}

const history = [{ role: 'user', content: 'Say hello' }];
const safe: GuardrailResult = { tripwireTriggered: false, info: {} };

function setup(events: AsyncIterable<unknown>, signal?: AbortSignal) {
  const client = new StreamingTestClient();
  const stage = vi.spyOn(client, 'runStageGuardrails').mockResolvedValue([safe]);
  const iterator = StreamingMixin.streamWithGuardrailsSync(
    client,
    events,
    [],
    [],
    history,
    false,
    signal
  );
  return { client, stage, iterator };
}

describe('guarded streaming', () => {
  afterEach(() => vi.useRealTimers());

  it('waits for complete text and validation, then replays all original events in order', async () => {
    const events = [
      { type: 'response.created', response: { output: [] } },
      delta('Hello'),
      {
        type: 'response.reasoning_summary_text.delta',
        output_index: 1,
        summary_index: 0,
        delta: 'reasoning',
      },
      delta(' world'),
      { type: 'response.output_text.done', text: 'Hello world' },
      {
        type: 'response.completed',
        response: {
          output: [
            {
              type: 'message',
              id: 'message_1',
              content: [{ type: 'output_text', text: 'Hello world' }],
            },
            { type: 'reasoning', summary: [{ type: 'summary_text', text: 'reasoning' }] },
          ],
          output_text: 'Hello world',
        },
      },
    ];
    const { stage, iterator } = setup(streamEvents(events));
    const pending = Promise.withResolvers<GuardrailResult[]>();
    const started = Promise.withResolvers<void>();
    stage.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const delivered = vi.fn();
    const first = iterator.next().then(delivered);
    await started.promise;
    expect(delivered).not.toHaveBeenCalled();
    expect(stage).toHaveBeenCalledExactlyOnceWith(
      'output',
      'Hello world',
      [...history, { role: 'assistant', content: 'Hello world' }],
      true,
      false
    );
    pending.resolve([safe]);
    await first;
    expect(delivered).toHaveBeenCalledWith(
      expect.objectContaining({ value: expect.objectContaining(events[0]) })
    );
    const remaining = await collect(iterator);
    expect(remaining.slice(0, -1)).toMatchObject(events.slice(1));
    expect(remaining.at(-1)).toMatchObject({
      type: 'final',
      accumulated_text: 'Hello world',
      guardrail_results: { output: [safe] },
    });
    expect(history).toEqual([{ role: 'user', content: 'Say hello' }]);
  });

  it('never yields an early chunk or a final marker for blocked output', async () => {
    const { stage, iterator } = setup(streamEvents([chat('unsafe'), chat(' suffix')]));
    stage.mockResolvedValueOnce([{ tripwireTriggered: true, info: {} }]);
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    expect((await iterator.next()).done).toBe(true);
  });

  it('checks tool-only deltas and preserves raw arguments in context', async () => {
    const { stage, iterator } = setup(
      streamEvents([
        { type: 'response.function_call_arguments.delta', output_index: 2, delta: 'arg' },
        { type: 'response.function_call_arguments.delta', output_index: 2, delta: 'uments' },
      ])
    );
    expect(await collect(iterator)).toHaveLength(3);
    expect(stage).toHaveBeenCalledExactlyOnceWith(
      'output',
      '',
      [...history, { type: 'function_call', arguments: 'arguments' }],
      true,
      false
    );
  });

  it('checks and replays the same event when the source reuses a chunk', async () => {
    async function* source() {
      const chunk = chat('a');
      yield chunk;
      chunk.choices[0].delta.content = 'b';
      yield chunk;
    }
    const { iterator } = setup(source());
    expect(await collect(iterator)).toMatchObject([
      chat('a'),
      chat('b'),
      { accumulated_text: 'ab' },
    ]);
  });

  it.each([
    [delta('first'), { type: 'response.output_text.done', text: 'other' }],
    [chat('first'), { choices: [{ delta: { refusal: 'other' } }] }],
    [delta('first'), { type: 'response.refusal.delta', delta: 'other' }],
    [
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'same',
        output_index: 0,
        delta: 'a',
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'same',
        output_index: 1,
        delta: 'b',
      },
    ],
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'same' }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: 'same' }] } }] },
    ],
    [
      { type: 'response.function_call_arguments.delta', delta: 'first' },
      { type: 'response.function_call_arguments.done', arguments: 'other' },
    ],
    [
      {
        type: 'response.output_item.added',
        item: { type: 'function_call', name: 'first', arguments: '' },
      },
      {
        type: 'response.output_item.done',
        item: { type: 'function_call', name: 'other', arguments: '{}' },
      },
    ],
    [
      delta('first'),
      { type: 'response.completed', response: { output: [], output_text: 'other' } },
    ],
  ])('rejects conflicting output snapshots before delivery', async (initial, terminal) => {
    const { iterator } = setup(streamEvents([initial, terminal]));
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it('propagates upstream errors without exposing partial data', async () => {
    const failure = new Error('interrupted');
    async function* source() {
      yield chat('partial');
      throw failure;
    }
    const { stage, iterator } = setup(source());
    await expect(iterator.next()).rejects.toBe(failure);
    expect(stage).not.toHaveBeenCalled();
  });

  it('streams immediately and closes on return when no output checks are configured', async () => {
    const close = vi.fn();
    async function* source() {
      try {
        yield chat('hello');
        throw new Error('read ahead');
      } finally {
        close();
      }
    }
    const { client, stage, iterator } = setup(source());
    client.disableOutput();
    expect((await iterator.next()).value).toMatchObject(chat('hello'));
    assert.isDefined(iterator.return);
    await iterator.return(undefined);
    expect(close).toHaveBeenCalledOnce();
    expect(stage).not.toHaveBeenCalled();
  });

  it('retains the normal summary on a live stream', async () => {
    const { client, iterator } = setup(streamEvents([delta('hi'), delta('!')]));
    client.disableOutput();
    expect((await collect(iterator)).at(-1)).toMatchObject({
      type: 'final',
      accumulated_text: 'hi!',
    });
  });

  it('continues live delivery without retaining an oversized summary', async () => {
    const large = delta('x'.repeat(4 * 1024 * 1024));
    const { client, iterator } = setup(streamEvents([large, delta('!')]));
    client.disableOutput();
    expect((await iterator.next()).value).toMatchObject(large);
    expect((await iterator.next()).value).toMatchObject(delta('!'));
    expect((await iterator.next()).value).not.toHaveProperty('accumulated_text');
  });

  it('aborts a stalled upstream stream on the collection deadline', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    async function* stalled() {
      yield delta('unverified');
      await new Promise<void>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve())
      );
    }
    const { stage, iterator } = setup(Object.assign(stalled(), { controller }));
    const rejected = expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    await vi.advanceTimersByTimeAsync(300_000);
    await rejected;
    expect(controller.signal.aborted).toBe(true);
    expect(stage).not.toHaveBeenCalled();
  });

  it('does not replay data after request cancellation during validation', async () => {
    const controller = new AbortController();
    const { stage, iterator } = setup(streamEvents([chat('text')]), controller.signal);
    const pending = Promise.withResolvers<GuardrailResult[]>();
    const started = Promise.withResolvers<void>();
    stage.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const first = iterator.next();
    await started.promise;
    controller.abort();
    await expect(first).rejects.toBeInstanceOf(APIUserAbortError);
    pending.resolve([safe]);
  });

  it.each([
    ['metadata', { type: 'response.created', extra: '😀'.repeat(1024 * 1024) }],
    ['output items', { ...delta('a'), output_index: 500 }],
    [
      'text parts',
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          content: Array.from({ length: 129 }, (_, i) => ({
            type: 'output_text',
            text: String(i),
          })),
        },
      },
    ],
    [
      'combined answer and reasoning parts',
      {
        type: 'response.completed',
        response: {
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'answer' }] },
            {
              type: 'reasoning',
              summary: Array(64).fill({ type: 'summary_text', text: 'summary' }),
              content: Array(64).fill({ type: 'reasoning_text', text: 'content' }),
            },
          ],
        },
      },
    ],
    ['choices', { choices: Array.from({ length: 17 }, (_, index) => ({ index, delta: {} })) }],
    [
      'calls',
      {
        choices: [
          { delta: { tool_calls: Array.from({ length: 129 }, (_, index) => ({ index })) } },
        ],
      },
    ],
  ])('bounds %s and closes upstream before any validation or delivery', async (_, event) => {
    const closed = vi.fn();
    async function* source() {
      try {
        yield event;
        throw new Error('read past limit');
      } finally {
        closed();
      }
    }
    const { stage, iterator } = setup(source());
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    expect(closed).toHaveBeenCalledOnce();
    expect(stage).not.toHaveBeenCalled();
  });

  it('bounds the aggregate across all events, even with suppressed tripwires', async () => {
    const events = Array(4).fill(chat('x'.repeat(1024 * 1024)));
    const iterator = StreamingMixin.streamWithGuardrailsSync(
      new StreamingTestClient(),
      streamEvents(events),
      [],
      [],
      [],
      true
    );
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
  });

  it('bounds chunk count even for small non-text events', async () => {
    const { stage, iterator } = setup(streamEvents(Array(16_385).fill({ choices: [] })));
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    expect(stage).not.toHaveBeenCalled();
  });

  it.each(
    [Array(501).fill(history[0]), [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024) }]].map(
      (entries) => ({ entries })
    )
  )('bounds history before checking or reading', async ({ entries }) => {
    const controller = new AbortController();
    const upstream = Object.assign(streamEvents([chat('hi')]), { controller });
    const iterator = StreamingMixin.streamWithGuardrailsSync(
      new StreamingTestClient(),
      upstream,
      [],
      [],
      entries
    );
    await expect(iterator.next()).rejects.toBeInstanceOf(GuardrailExecutionError);
    expect(controller.signal.aborted).toBe(true);
  });
});

import { APIUserAbortError } from 'openai';
import type { GuardrailsBaseClient, GuardrailsResponse, OpenAIResponseType } from './base-client';
import { GuardrailExecutionError } from './exceptions';
import { StreamOutput } from './streaming-output';
import type { GuardrailResult } from './types';
import { type NormalizedConversationEntry, outputStarts, streamChecks } from './utils/conversation';
import { getGuardrailFailure } from './utils/guardrail-failure';
import { choiceChecks } from './utils/guardrail-result';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS = 16_384;
const MAX_HISTORY_ITEMS = 500;
const MAX_DURATION_MS = 300_000;

type ModelStream = AsyncIterable<unknown> & { controller?: AbortController };

function limitExceeded() {
  return new GuardrailExecutionError('Guarded stream exceeded its size or time limit');
}

async function validateStream(
  client: GuardrailsBaseClient,
  stream: ModelStream,
  history: NormalizedConversationEntry[],
  checkActive: () => void
) {
  if (
    history.length > MAX_HISTORY_ITEMS ||
    Buffer.byteLength(JSON.stringify(history)) > MAX_BYTES
  ) {
    throw limitExceeded();
  }
  const output = new StreamOutput();
  const events: string[] = [];
  let bytes = 0;
  for await (const event of stream) {
    checkActive();
    if (events.length >= MAX_CHUNKS) throw limitExceeded();
    // Count every event, including metadata. Replay the exact JSON checked
    // even when an iterator reuses or mutates the same object across yields.
    const json = JSON.stringify(event);
    bytes += Buffer.byteLength(json);
    if (bytes > MAX_BYTES) throw limitExceeded();
    output.add(JSON.parse(json));
    events.push(json);
  }
  checkActive();
  if (stream.controller?.signal.aborted) throw new APIUserAbortError();
  const choices = output.finish();
  const pending = choices.length > 1 ? new Map<object, Promise<GuardrailResult>>() : undefined;
  const results = await Promise.all(
    choices.map(({ text, entries, textFields }) => {
      const conversation = history.concat(entries);
      outputStarts.set(conversation, history.length);
      if (pending) choiceChecks.set(conversation, pending);
      streamChecks.set(conversation, { checkActive, textFields });
      return client.runStageGuardrails('output', text, conversation, true, false);
    })
  );
  return {
    events,
    text: choices.find(({ index }) => index === 0)?.text ?? '',
    results: results.flat(),
  };
}

/** Bound the wait even when the next event or an output check never settles. */
async function guardedOutput(
  client: GuardrailsBaseClient,
  stream: ModelStream,
  history: NormalizedConversationEntry[],
  signal?: AbortSignal | null
) {
  const controller = new AbortController();
  // A synchronous check can keep the timeout callback from running.
  const deadline = performance.now() + MAX_DURATION_MS;
  const checkActive = () => {
    controller.signal.throwIfAborted();
    if (performance.now() >= deadline) throw limitExceeded();
  };
  const abort = () => controller.abort(new APIUserAbortError());
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(limitExceeded()), MAX_DURATION_MS);
  try {
    if (signal?.aborted) throw new APIUserAbortError();
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
    });
    const validated = await Promise.race([
      cancelled,
      validateStream(client, stream, history, checkActive),
    ]);
    checkActive();
    return validated;
  } catch (error) {
    controller.abort(error);
    stream.controller?.abort();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timeout);
  }
}

export class StreamingMixin {
  async *streamWithGuardrails(
    this: GuardrailsBaseClient,
    llmStream: ModelStream,
    preflightResults: GuardrailResult[],
    inputResults: GuardrailResult[],
    conversationHistory: NormalizedConversationEntry[] = [],
    // Retain the old positional argument. Prefix checks cannot authorize a full response.
    _checkInterval: number = 100,
    suppressTripwire: boolean = false,
    signal?: AbortSignal | null
  ): AsyncIterableIterator<GuardrailsResponse> {
    const wrap = (event: unknown, results: GuardrailResult[]) =>
      this.createGuardrailsResponse(
        event as OpenAIResponseType,
        preflightResults,
        inputResults,
        results
      );

    if (this.guardrails?.output.length === 0) {
      // With no output checks, preserve live delivery and the usual summary.
      // Drop only the optional text copy if it exceeds the retention budget.
      let text: string | undefined = '';
      let bytes = 0;
      let seen = false;
      let multiple = false;
      for await (const event of llmStream) {
        const chunk = event as OpenAIResponseType;
        let delta = '';
        if ('choices' in chunk) {
          for (const choice of chunk.choices) {
            seen = true;
            if (choice.index) multiple = true;
            else
              delta += this.extractResponseText({
                ...chunk,
                choices: [choice],
              } as OpenAIResponseType);
          }
        } else {
          delta = this.extractResponseText(chunk);
          if (delta) seen = true;
        }
        if (text !== undefined && delta) {
          bytes += Buffer.byteLength(delta);
          text = bytes <= MAX_BYTES ? text + delta : undefined;
        }
        yield wrap(chunk, []);
      }
      if (seen && (multiple || !suppressTripwire)) {
        yield wrap({ type: 'final', ...(text !== undefined && { accumulated_text: text }) }, []);
      }
      return;
    }

    const { events, text, results } = await guardedOutput(
      this,
      llmStream,
      conversationHistory,
      signal
    );
    const failure = getGuardrailFailure(results, suppressTripwire, this.raiseGuardrailErrors);
    if (failure) throw failure.error;

    for (const event of events) {
      if (signal?.aborted) throw new APIUserAbortError();
      yield wrap(JSON.parse(event), results);
    }
    if (signal?.aborted) throw new APIUserAbortError();
    yield wrap({ type: 'final', accumulated_text: text }, results);
  }

  static streamWithGuardrailsSync(
    client: GuardrailsBaseClient,
    llmStream: ModelStream,
    preflightResults: GuardrailResult[],
    inputResults: GuardrailResult[],
    conversationHistory?: NormalizedConversationEntry[],
    suppressTripwire: boolean = false,
    signal?: AbortSignal | null
  ): AsyncIterableIterator<GuardrailsResponse> {
    return new StreamingMixin().streamWithGuardrails.call(
      client,
      llmStream,
      preflightResults,
      inputResults,
      conversationHistory,
      100,
      suppressTripwire,
      signal
    );
  }
}

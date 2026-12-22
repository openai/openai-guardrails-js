import type { OpenAI } from 'openai';
import { z } from 'zod';
import { GuardrailExecutionError } from '../../exceptions';
import { ContentUtils } from '../../utils/content';
import { normalizeConversation } from '../../utils/conversation';

const MAX_PAGES = 10;
const MAX_ITEMS = 500;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DURATION_MS = 15_000;

type HistorySource = { conversation: string } | { previous: string };

const item = z
  .looseObject({ type: z.string().optional(), role: z.string().optional() })
  .refine((value) => value.type || value.role);

// Only text parts can supply a goal. In particular, an image-only user entry
// must neither become the goal nor hide the preceding tool result.
export function textHistory(
  items: string | ReadonlyArray<{ role?: string | undefined; content?: unknown }> = []
) {
  if (typeof items === 'string') return items.trim() ? items : [];
  return items.flatMap((entry) => {
    if (entry.role !== 'user') return [entry];
    const value = entry.content;
    const content = Array.isArray(value)
      ? value
          .filter((part) => ContentUtils.isText(part) && typeof part.text === 'string')
          .map((part) => part.text)
          .join(' ')
      : value;
    if (typeof content !== 'string') throw unavailable();
    return content.trim() ? [{ ...entry, content }] : [];
  });
}

// Reject an oversized collection before allocating validation results for each item.
function items(limit: number) {
  return z
    .custom<unknown[]>((value) => Array.isArray(value) && value.length <= limit)
    .pipe(z.array(item));
}
const page = z.object({
  data: items(100),
  has_more: z.boolean(),
  last_id: z.string().nullish(),
});
const response = z.object({ id: z.string(), output: items(MAX_ITEMS) });

function unavailable() {
  return new GuardrailExecutionError('Could not load complete Responses history for guardrails');
}

// Bound the body before parsing it. The SDK's automatic pagination can read
// indefinitely, and even a single page can contain a large tool result.
async function readBody(
  res: Response,
  budget: { remaining: number },
  signal: AbortSignal
): Promise<unknown> {
  if (!res.body) throw unavailable();
  const reader = res.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let body = '';
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      budget.remaining -= value.byteLength;
      if (budget.remaining < 0) throw unavailable();
      body += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(body + decoder.decode());
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function collect(
  client: OpenAI,
  source: HistorySource,
  options: OpenAI.RequestOptions,
  signal: AbortSignal
) {
  const id = 'previous' in source ? source.previous : source.conversation;
  if (typeof id !== 'string' || !id.trim()) throw unavailable();

  const redirect = options.fetchOptions?.redirect;
  const request = {
    timeout: Math.min(options.timeout ?? client.timeout, MAX_DURATION_MS),
    fetchOptions: {
      cache: 'no-store' as const,
      ...(redirect && { redirect }),
    },
    maxRetries: 0,
    signal,
  };
  const budget = { remaining: MAX_BYTES };
  const entries: z.infer<typeof item>[] = [];
  // Compatible providers may nest tool calls in a message. Account for the
  // entries normalization can create before expanding any calls.
  let remaining = MAX_ITEMS;
  const append = (batch: typeof entries) => {
    for (const entry of batch) {
      remaining -= 1;
      if (Array.isArray(entry.tool_calls)) remaining -= entry.tool_calls.length;
      if (entry.function_call != null) remaining -= 1;
      if (remaining < 0) throw unavailable();
      entries.push(entry);
    }
  };
  const cursors = new Set<string>();
  let after: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    signal.throwIfAborted();
    const query: Record<string, unknown> = {
      after,
      before: undefined,
      order: 'asc',
      limit: 100,
    };
    const list =
      'conversation' in source
        ? client.conversations.items.list(id, query, request)
        : client.responses.inputItems.list(id, query, request);
    const data = page.parse(await readBody(await list.asResponse(), budget, signal));
    const last = data.data[data.data.length - 1]?.id;
    const cursor = data.last_id ?? last;
    if (
      (typeof cursor === 'string' && cursors.has(cursor)) ||
      (after && !data.data.length) ||
      (data.last_id != null && last != null && data.last_id !== last)
    ) {
      throw unavailable();
    }
    append(data.data);
    if (!data.has_more) {
      // A response ID identifies a fixed turn. Reading the conversation's
      // current tail here could fold in unrelated later turns.
      if ('previous' in source) {
        signal.throwIfAborted();
        const previous = client.responses.retrieve(id, {}, request);
        const saved = response.parse(await readBody(await previous.asResponse(), budget, signal));
        if (saved.id !== id) throw unavailable();
        append(saved.output);
      }
      return normalizeConversation(textHistory(entries));
    }
    if (!data.data.length || typeof cursor !== 'string' || !cursor || remaining === 0)
      throw unavailable();
    cursors.add(cursor);
    after = cursor;
  }
  throw unavailable();
}

export async function loadResponseHistory(
  client: OpenAI,
  source: HistorySource,
  options: OpenAI.RequestOptions = {}
) {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const timeout = setTimeout(
    () => controller.abort(),
    Math.min(options.timeout ?? client.timeout, MAX_DURATION_MS)
  );
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(unavailable()), { once: true });
    });
    return await Promise.race([collect(client, source, options, signal), aborted]);
  } catch {
    // Provider errors can include request headers or conversation contents.
    throw unavailable();
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

// The judge uses the client's configured authority. A gateway can route by
// arbitrary headers or query fields. Keep trace headers for the model request,
// and require tenant routing to be configured consistently on the client.
export function historyRequestOptions(options: OpenAI.RequestOptions): OpenAI.RequestOptions {
  const { headers, query, fetchOptions, ...rest } = options;
  // Preserve SDK header records and tuples. A null value clears a default,
  // whereas undefined leaves it alone. Converting either to a string changes it.
  const trace = headers instanceof Headers ? new Headers(headers) : structuredClone(headers);
  const names =
    trace instanceof Headers
      ? [...trace.keys()]
      : Array.isArray(trace)
        ? trace.map((pair) => pair[0])
        : Object.keys(trace ?? {});
  const transport = { ...fetchOptions };
  const safeOptions = new Set([
    'cache',
    'keepalive',
    'priority',
    'integrity',
    'referrerPolicy',
    'duplex',
    'highWaterMark',
  ]);
  if (transport.redirect === 'error' || transport.redirect === 'manual')
    safeOptions.add('redirect');
  const allowed = new Set(['x-client-request-id', 'x-request-id', 'traceparent', 'tracestate']);
  if (
    names.some((name) => typeof name !== 'string' || !allowed.has(name.toLowerCase())) ||
    Object.keys(query ?? {}).length ||
    Object.keys(transport).some((key) => !safeOptions.has(key)) ||
    rest.defaultBaseURL !== undefined ||
    rest.path !== undefined ||
    rest.method !== undefined
  ) {
    throw new GuardrailExecutionError(
      'Configure routing and credentials on the client for stored Responses history'
    );
  }
  return { ...rest, headers: trace, ...(fetchOptions ? { fetchOptions: transport } : {}) };
}

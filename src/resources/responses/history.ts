import type { OpenAI } from 'openai';
import { z } from 'zod';
import { GuardrailExecutionError } from '../../exceptions';
import { normalizeConversation } from '../../utils/conversation';

const MAX_PAGES = 10;
const MAX_ITEMS = 500;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DURATION_MS = 15_000;

type HistorySource = { conversation: string } | { previous: string };

const item = z
  .looseObject({ type: z.string().optional(), role: z.string().optional() })
  .refine((value) => value.type || value.role);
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

  // Use the same SDK, tenant and request authority as create. Do not copy
  // write-only options, or allow the caller's pagination to hide earlier items.
  const request = {
    headers: options.headers,
    ...(options.fetchOptions ? { fetchOptions: options.fetchOptions } : {}),
    defaultBaseURL: options.defaultBaseURL,
    timeout: Math.min(options.timeout ?? client.timeout, MAX_DURATION_MS),
    maxRetries: 0,
    signal,
  };
  const budget = { remaining: MAX_BYTES };
  const entries: unknown[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    signal.throwIfAborted();
    const query: Record<string, unknown> = {
      ...options.query,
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
    entries.push(...data.data);
    if (entries.length > MAX_ITEMS) throw unavailable();
    if (!data.has_more) {
      // A response ID identifies a fixed turn. Reading the conversation's
      // current tail here could fold in unrelated later turns.
      if ('previous' in source) {
        signal.throwIfAborted();
        const previous = client.responses.retrieve(id, { ...options.query }, request);
        const saved = response.parse(await readBody(await previous.asResponse(), budget, signal));
        if (saved.id !== id || entries.length + saved.output.length > MAX_ITEMS) {
          throw unavailable();
        }
        entries.push(...saved.output);
      }
      return normalizeConversation(entries);
    }
    const cursor = data.last_id ?? data.data[data.data.length - 1]?.id;
    if (
      !data.data.length ||
      typeof cursor !== 'string' ||
      !cursor ||
      cursors.has(cursor) ||
      entries.length === MAX_ITEMS
    )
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

const POSSIBLE_CONVERSATION_KEYS = [
  'messages',
  'conversation',
  'conversation_history',
  'conversationHistory',
  'recent_messages',
  'recentMessages',
  'turns',
  'output',
  'outputs',
] as const;

// Check decoded JSON before walking wrappers, message arrays or content recursively.
function checkNesting(value: unknown, limit: number, depth = 0): void {
  if (value === null || typeof value !== 'object') return;
  if (depth > limit) {
    throw new RangeError(`Conversation nesting exceeds ${limit} levels`);
  }
  for (const child of Object.values(value)) {
    checkNesting(child, limit, depth + 1);
  }
}

// Keep output boundaries and streaming check metadata out of serialized evidence.
// The check context also needs the boundary to identify the current tool batch.
export const outputStarts = new WeakMap<object, number>();
export const streamChecks = new WeakMap<
  object,
  { checkActive: () => void; textFields: string[] }
>();

export interface NormalizedConversationEntry {
  role?: string;
  content?: string | null;
  type?: string | null;
  tool_name?: string | null;
  tool_namespace?: string;
  arguments?: string | null;
  output?: string | null;
  call_id?: string | null;
}

/**
 * Parse conversation-like input into a flat list of message objects.
 *
 * Accepts raw JSON strings, arrays, or objects that embed conversation arrays under
 * several common keys. Returns an empty array when no conversation data is found.
 */
export function parseConversationInput(rawInput: unknown, maxJsonNesting?: number): unknown[] {
  if (Array.isArray(rawInput)) {
    return rawInput;
  }

  if (rawInput == null) {
    return [];
  }

  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return [];
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (maxJsonNesting !== undefined) checkNesting(parsed, maxJsonNesting);
      const messages = parseConversationInput(parsed, maxJsonNesting);
      if (messages.length > 0) return messages;
    } catch (error) {
      // Preserve the original plain-text fallback for callers without a limit.
      // A bounded check must distinguish a failed traversal from non-JSON text.
      if (maxJsonNesting !== undefined && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
    return [{ role: 'user', content: trimmed }];
  }

  if (typeof rawInput === 'object') {
    for (const key of POSSIBLE_CONVERSATION_KEYS) {
      const value = (rawInput as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        return value;
      }
      if (value && typeof value === 'object') {
        const nested = parseConversationInput(value, maxJsonNesting);
        if (nested.length > 0) {
          return nested;
        }
      }
    }
  }

  return [];
}

export function normalizeConversation(conversation: unknown): NormalizedConversationEntry[] {
  if (conversation == null) {
    return [];
  }

  if (typeof conversation === 'string') {
    return [
      createConversationEntry({
        role: 'user',
        content: conversation,
      }),
    ];
  }

  if (Array.isArray(conversation)) {
    return conversation.flatMap((item) => normalizeItem(item));
  }

  if (typeof conversation === 'object') {
    return normalizeItem(conversation);
  }

  return normalizeItem(conversation);
}

export function appendAssistantResponse(
  conversation: Iterable<NormalizedConversationEntry>,
  llmResponse: unknown
): NormalizedConversationEntry[] {
  const base = Array.from(conversation, (entry) => ({ ...entry }));
  const responseEntries = normalizeModelResponse(llmResponse);
  return base.concat(responseEntries);
}

export function mergeConversationWithItems(
  conversation: Iterable<NormalizedConversationEntry>,
  items: Iterable<unknown>
): NormalizedConversationEntry[] {
  const base = Array.from(conversation, (entry) => ({ ...entry }));
  for (const entry of normalizeSequence(items)) {
    base.push(entry);
  }
  return base;
}

function normalizeSequence(items: Iterable<unknown>): NormalizedConversationEntry[] {
  const normalized: NormalizedConversationEntry[] = [];
  for (const item of items) {
    normalized.push(...normalizeItem(item));
  }
  return normalized;
}

function normalizeItem(item: unknown): NormalizedConversationEntry[] {
  if (item == null) {
    return [];
  }

  if (typeof item === 'string') {
    return [
      createConversationEntry({
        role: 'user',
        content: item,
      }),
    ];
  }

  if (Array.isArray(item)) {
    return item.flatMap((child) => normalizeItem(child));
  }

  if (typeof item === 'object') {
    return normalizeMapping(item as Record<string, unknown>);
  }

  return [
    createConversationEntry({
      content: stringify(item),
    }),
  ];
}

function normalizeMapping(item: Record<string, unknown>): NormalizedConversationEntry[] {
  const typeValue = item.type;
  const itemType = typeof typeValue === 'string' ? typeValue : null;

  if (itemType === 'function_call' || itemType === 'tool_call' || itemType === 'custom_tool_call') {
    return [normalizeToolCall(item, item.call_id ?? item.id)];
  }

  if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
    return [
      createConversationEntry({
        type: itemType,
        ...toolIdentity(item),
        arguments: stringify(item.arguments),
        output: toolResultText('output' in item ? item.output : item.content),
        call_id: stringify(item.call_id),
      }),
    ];
  }

  const roleValue = item.role;
  const role = typeof roleValue === 'string' ? roleValue : undefined;
  const content = 'content' in item ? item.content : item.text;
  // User goals are selected by the adapter. Other roles, including developer
  // messages in stored history, can carry Responses attachments as well.
  const textContent = extractText(
    role !== 'user' && Array.isArray(content)
      ? content.filter(
          (part) =>
            part?.type !== 'input_image' &&
            part?.type !== 'input_file' &&
            part?.type !== 'computer_screenshot'
        )
      : content
  );

  const entry = createConversationEntry({
    ...(role !== undefined ? { role } : {}),
    content: textContent,
    type: itemType,
    call_id: role === 'tool' ? stringify(item.tool_call_id ?? item.call_id) : null,
  });

  const entries = [entry];
  if (item.function_call && typeof item.function_call === 'object') {
    // Chat Completions also supports the legacy single-call field.
    entries.push(normalizeToolCall(item.function_call as Record<string, unknown>, null));
  }

  for (const call of Array.isArray(item.tool_calls) ? item.tool_calls : []) {
    if (call == null) {
      continue;
    }

    const record =
      typeof call === 'object' && call !== null
        ? (call as Record<string, unknown>)
        : ({ arguments: call } as Record<string, unknown>);

    entries.push(normalizeToolCall(record, record.id ?? record.call_id));
  }

  return entries;
}

// Responses names and namespaces are top-level. Accept the normalized keys
// again when the same transcript passes through a second guardrail.
function toolIdentity(item: Record<string, unknown>, details = item) {
  const namespace = item.namespace ?? item.tool_namespace;
  return {
    tool_name:
      typeof details.name === 'string'
        ? details.name
        : (extractToolName(details) ?? extractToolName(item)),
    ...(typeof namespace === 'string' && { tool_namespace: namespace }),
  };
}

function normalizeToolCall(
  call: Record<string, unknown>,
  callId: unknown
): NormalizedConversationEntry {
  const custom = call.type === 'custom' || call.type === 'custom_tool_call';
  const responses = call.type === 'function_call' || call.type === 'custom_tool_call';
  const section = responses ? undefined : custom ? call.custom : call.function;
  const details =
    section && typeof section === 'object' ? (section as Record<string, unknown>) : call;

  // Chat nests the payload, Responses puts it on the item itself. Re-normalizing
  // history must also preserve a custom call already stored as arguments.
  return createConversationEntry({
    type: custom ? 'custom_tool_call' : 'function_call',
    ...toolIdentity(call, details),
    arguments: stringify((custom ? details.input : details.arguments) ?? call.arguments),
    call_id: stringify(callId),
  });
}

export function isToolCall(entry: NormalizedConversationEntry): boolean {
  return (
    entry.type === 'function_call' ||
    entry.type === 'custom_tool_call' ||
    entry.type === 'tool_call'
  );
}

function normalizeModelResponse(response: unknown): NormalizedConversationEntry[] {
  if (response == null) {
    return [];
  }

  if (typeof response === 'object') {
    const obj = response as Record<string, unknown>;

    const output = obj.output;
    if (Array.isArray(output)) {
      return normalizeSequence(output);
    }

    const choices = obj.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const choice = choices[0];
      const choiceRecord =
        typeof choice === 'object' && choice !== null ? (choice as Record<string, unknown>) : null;
      const message = choiceRecord?.message ?? choice;
      return normalizeItem(message);
    }

    if (obj.delta != null) {
      return normalizeItem(obj.delta);
    }
  }

  return normalizeItem(response);
}

function extractToolName(item: Record<string, unknown>): string | null {
  if (typeof item.tool_name === 'string') {
    return item.tool_name;
  }
  if (typeof item.name === 'string') {
    return item.name;
  }

  const fnSection =
    item.function && typeof item.function === 'object'
      ? (item.function as Record<string, unknown>)
      : null;
  const fnName = fnSection?.name;
  if (typeof fnName === 'string') {
    return fnName;
  }

  return null;
}

// Responses tool output can include attachments. Keep their bytes and file
// identifiers out of text checks, while preserving arbitrary JSON tool values.
function toolResultText(value: unknown): string | null {
  if (
    !Array.isArray(value) ||
    !value.some((part) => ['input_text', 'input_image', 'input_file'].includes(part?.type))
  )
    return stringify(value);
  return value
    .map((part) => {
      if (part?.type === 'input_image' || part?.type === 'input_file') return '';
      return part?.type === 'input_text' ? stringify(part.text) : stringify(part);
    })
    .join('');
}

function extractText(content: unknown): string | null {
  if (content == null) {
    return null;
  }

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const parts = content
      .map((item) => extractText(item))
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    return parts.join(' ').trim() || null;
  }

  if (typeof content === 'object') {
    const mapping = content as Record<string, unknown>;
    if (typeof mapping.text === 'string') {
      return mapping.text;
    }
    if ('content' in mapping) {
      return extractText(mapping.content);
    }
  }

  const converted = stringify(content);
  return converted ?? null;
}

function stringify(value: unknown): string | null {
  if (value == null) {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function createConversationEntry(entry: NormalizedConversationEntry): NormalizedConversationEntry {
  const result: NormalizedConversationEntry = {};

  if (entry.role) {
    result.role = entry.role;
  }
  if (entry.content != null) {
    result.content = entry.content;
  }
  if (entry.type) {
    result.type = entry.type;
  }
  if (entry.tool_name != null) {
    result.tool_name = entry.tool_name;
  }
  if (entry.tool_namespace != null) {
    result.tool_namespace = entry.tool_namespace;
  }
  if (entry.arguments != null) {
    result.arguments = entry.arguments;
  }
  if (entry.output != null) {
    result.output = entry.output;
  }
  if (entry.call_id != null) {
    result.call_id = entry.call_id;
  }

  return result;
}

export { POSSIBLE_CONVERSATION_KEYS };

import type { OpenAI } from 'openai';
import { GuardrailExecutionError } from './exceptions';
import type { NormalizedConversationEntry } from './utils/conversation';

type ChatChunk = OpenAI.Chat.Completions.ChatCompletionChunk;
type ResponseEvent = OpenAI.Responses.ResponseStreamEvent;
type ToolType = 'function_call' | 'custom_tool_call';

const MAX_CHOICES = 16;
const MAX_CALLS = 128;
const MAX_TEXT_PARTS = 128;
const MAX_RESPONSE_ITEMS = 500;
const UNSUPPORTED_ACTIONS = [
  'local_shell_call',
  'shell_call',
  'apply_patch_call',
  'computer_call',
  'tool_call',
];

function unsupportedAction(): never {
  throw new GuardrailExecutionError('Unsupported client action in guarded Responses stream');
}

function invalid(): never {
  throw new GuardrailExecutionError('Inconsistent or malformed streaming output');
}

function position(index = 0) {
  if (!Number.isSafeInteger(index) || index < 0) invalid();
  return index;
}

function ordered<T>(items: Map<number, T>) {
  return [...items.entries()].sort(([a], [b]) => a - b);
}

function identity(current: string | undefined, next: string | undefined) {
  if (next == null || next === '') return current;
  if (typeof next !== 'string' || (current && current !== next)) invalid();
  return next;
}

// A Responses field can appear in deltas, a done event, an output item and
// the completed response. Never let a later snapshot replace different data.
class Field {
  value = '';
  private complete = false;

  constructor(readonly refusal = false) {}

  add(value: string, snapshot = false) {
    if (typeof value !== 'string') invalid();
    if (snapshot) {
      if ((this.complete || this.value) && this.value !== value) invalid();
      this.value = value;
      this.complete = true;
    } else {
      if (this.complete && value) invalid();
      this.value += value;
    }
  }
}

class Tool {
  type: ToolType | undefined;
  id: string | undefined;
  name: string | undefined;
  readonly input = new Field();
  private namespace: string | null | undefined;

  // Argument deltas do not specify the namespace. Item snapshots must
  // agree, including whether this is an unqualified tool.
  setNamespace(value?: string) {
    if (value != null && (typeof value !== 'string' || !value.trim())) invalid();
    const namespace = value ?? null;
    if (this.namespace !== undefined && this.namespace !== namespace) invalid();
    this.namespace = namespace;
  }

  identify(type: ToolType | undefined, name?: string, id?: string) {
    if (this.type && type && this.type !== type) invalid();
    this.type ??= type;
    this.name = identity(this.name, name);
    this.id = identity(this.id, id);
    return this.input;
  }

  entry(): NormalizedConversationEntry {
    return {
      type: this.type ?? 'function_call',
      ...(this.id && { call_id: this.id }),
      ...(this.name && { tool_name: this.name }),
      ...(this.namespace && { tool_namespace: this.namespace }),
      arguments: this.input.value,
    };
  }
}

type Message = { parts: Map<number, Field>; complete: boolean };

class Choice {
  readonly transcript = new Field();
  readonly items = new Map<number, Message | Tool>();

  private refusal: boolean | undefined;
  private textPartCount = 0;

  message(index: number): Message {
    const message = this.items.get(index) ?? { parts: new Map<number, Field>(), complete: false };
    if (message instanceof Tool) invalid();
    this.items.set(index, message);
    return message;
  }

  textPart(index: number, part: number, value: string, refusal = false, snapshot = false) {
    // Combining a refusal with prose could hide an exact match on either field.
    if (value) {
      if (this.refusal !== undefined && this.refusal !== refusal) invalid();
      this.refusal = refusal;
    }
    const message = this.message(index);
    let field = message.parts.get(part);
    if (!field) {
      if (message.complete) invalid();
      if (++this.textPartCount > MAX_TEXT_PARTS) {
        throw new GuardrailExecutionError('Streaming text part limit exceeded');
      }
      field = new Field(refusal);
      message.parts.set(part, field);
    }
    if (index >= 0 && field.refusal !== refusal) invalid();
    field.add(value, snapshot);
  }

  finish() {
    const entries: NormalizedConversationEntry[] = [];
    const callIds = new Set<string>();
    const textFields = new Set<string>();
    let text = '';
    for (const [, item] of ordered(this.items)) {
      if (item instanceof Tool) {
        if (item.id) {
          if (callIds.has(item.id)) invalid();
          callIds.add(item.id);
        }
        entries.push(item.entry());
      } else {
        // A whole-word or anchored match can disappear when distinct
        // parts or messages (e.g. commentary and final answer) are joined.
        const parts = ordered(item.parts).map(([index, part], i) => {
          if (index !== i) invalid();
          return part.value;
        });
        const content = parts.join('');
        textFields.add(content);
        for (const part of parts) textFields.add(part);
        text += content;
        entries.push({ role: 'assistant', content });
      }
    }
    textFields.delete(text);
    return { text, entries, textFields: [...textFields], transcript: this.transcript.value };
  }
}

/** Reconstruct each choice independently using the SDK's choice, item and part indices. */
export class StreamOutput {
  private readonly choices = new Map<number, Choice>();
  private readonly itemIds = new Map<number, string>();
  private readonly itemTypes = new Map<number, string>();
  private outputLength: number | undefined;
  private callCount = 0;
  private responseText: string | undefined;
  private deltaText = '';

  private choice(index: number) {
    const choice = this.choices.get(index) ?? new Choice();
    this.choices.set(index, choice);
    if (this.choices.size > MAX_CHOICES) {
      throw new GuardrailExecutionError('Streaming choice limit exceeded');
    }
    return choice;
  }

  private tool(choice: Choice, index: number) {
    const existing = choice.items.get(index);
    if (existing instanceof Tool) return existing;
    if (existing) invalid();
    if (++this.callCount > MAX_CALLS) {
      throw new GuardrailExecutionError('Streaming tool call limit exceeded');
    }
    const tool = new Tool();
    choice.items.set(index, tool);
    return tool;
  }

  private chat(chunk: ChatChunk) {
    for (const { index, delta } of chunk.choices) {
      const choice = this.choice(position(index));
      // Keep prose and the deprecated single function separate from indexed calls.
      if (!delta) invalid();
      choice.textPart(-2, 0, delta.content ?? '');
      if (delta.refusal != null) choice.textPart(-2, 0, delta.refusal, true);
      // ChatCompletionStream accumulates this field, but Choice.Delta omits it.
      if ('audio' in delta && delta.audio != null) {
        const audio = delta.audio;
        if (typeof audio !== 'object') invalid();
        if ('transcript' in audio && audio.transcript != null) {
          if (typeof audio.transcript !== 'string') invalid();
          choice.transcript.add(audio.transcript);
        }
      }
      if (delta.function_call) {
        const fn = delta.function_call;
        this.tool(choice, -1)
          .identify('function_call', fn.name)
          .add(fn.arguments ?? '');
      }
      for (const call of delta.tool_calls ?? []) {
        const custom = call.custom != null || call.type === 'custom';
        if ((custom && call.function) || (call.type === 'function' && custom)) invalid();
        const type = custom
          ? 'custom_tool_call'
          : call.function || call.type
            ? 'function_call'
            : undefined;
        const tool = this.tool(choice, position(call.index));
        tool
          .identify(type, call.custom?.name ?? call.function?.name, call.id)
          .add(call.custom?.input ?? call.function?.arguments ?? '');
      }
    }
  }

  private itemIndex(index: number, id?: string) {
    const key = position(index);
    if (key >= MAX_RESPONSE_ITEMS) {
      throw new GuardrailExecutionError('Streaming output item limit exceeded');
    }
    const next = identity(this.itemIds.get(key), id);
    if (next) this.itemIds.set(key, next);
    return key;
  }

  private part(
    choice: Choice,
    index: number,
    partIndex: number,
    part: OpenAI.Responses.ResponseContentPartAddedEvent['part'],
    done: boolean
  ) {
    if (part.type === 'reasoning_text') return;
    const text = part.type === 'refusal' ? part.refusal : part.text;
    choice.textPart(index, partIndex, text, part.type === 'refusal', done || !!text);
  }

  private item(
    choice: Choice,
    index: number,
    item: OpenAI.Responses.ResponseOutputItem,
    done: boolean
  ) {
    const key = this.itemIndex(index, item.id);
    if (this.itemTypes.has(key) && this.itemTypes.get(key) !== item.type) invalid();
    this.itemTypes.set(key, item.type);
    if (item.type === 'message') {
      const message = choice.message(key);
      if (!Array.isArray(item.content)) invalid();
      // Empty added items are placeholders. Once a message carries text,
      // snapshots must agree on the full set of parts, including empty ones.
      const complete =
        done ||
        message.complete ||
        item.content.some((part) => (part.type === 'output_text' ? part.text : part.refusal));
      for (const [i, part] of item.content.entries()) {
        if (part.type !== 'output_text' && part.type !== 'refusal') invalid();
        this.part(choice, key, i, part, complete);
      }
      if (complete) {
        if (message.parts.size !== item.content.length) invalid();
        message.complete = true;
      }
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const tool = this.tool(choice, key);
      tool.setNamespace(item.namespace);
      const input = tool.identify(item.type, item.name, item.call_id);
      const value = item.type === 'function_call' ? item.arguments : item.input;
      if (value || done) input.add(value, true);
    } else if (
      UNSUPPORTED_ACTIONS.includes(item.type) ||
      (item.type === 'tool_search_call' && item.execution !== 'server')
    ) {
      unsupportedAction();
    }
  }

  add(event: ChatChunk | ResponseEvent) {
    // SDK event envelopes (including __synthesizeEventData) would otherwise
    // reach the consumer with unchecked output inside the data property.
    if (
      !event ||
      typeof event !== 'object' ||
      Array.isArray(event) ||
      'event' in event ||
      'data' in event
    )
      invalid();
    if ('choices' in event) {
      if ('type' in event) invalid();
      return this.chat(event);
    }
    if (typeof event.type !== 'string') invalid();
    const choice = this.choice(0);
    const index =
      'output_index' in event
        ? this.itemIndex(event.output_index, 'item_id' in event ? event.item_id : undefined)
        : 0;
    const part = 'content_index' in event ? position(event.content_index) : 0;

    // A command or patch delta can arrive without an output item.
    if (
      UNSUPPORTED_ACTIONS.some(
        (action) =>
          event.type.startsWith(`response.${action}_`) ||
          event.type.startsWith(`response.${action}.`)
      )
    )
      unsupportedAction();

    switch (event.type) {
      case 'response.audio.transcript.delta':
        choice.transcript.add(event.delta);
        break;
      case 'response.audio.transcript.done':
        choice.transcript.add(choice.transcript.value, true);
        break;
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        choice.textPart(index, part, event.delta, event.type === 'response.refusal.delta');
        this.deltaText += event.delta;
        break;
      case 'response.output_text.done':
        choice.textPart(index, part, event.text, false, true);
        break;
      case 'response.refusal.done':
        choice.textPart(index, part, event.refusal, true, true);
        break;
      case 'response.content_part.added':
      case 'response.content_part.done':
        this.part(choice, index, part, event.part, event.type === 'response.content_part.done');
        break;
      case 'response.function_call_arguments.delta':
        this.tool(choice, index).identify('function_call').add(event.delta);
        break;
      case 'response.function_call_arguments.done':
        this.tool(choice, index).identify('function_call', event.name).add(event.arguments, true);
        break;
      case 'response.custom_tool_call_input.delta':
        this.tool(choice, index).identify('custom_tool_call').add(event.delta);
        break;
      case 'response.custom_tool_call_input.done':
        this.tool(choice, index).identify('custom_tool_call').add(event.input, true);
        break;
      case 'response.output_item.added':
      case 'response.output_item.done':
        this.item(choice, index, event.item, event.type === 'response.output_item.done');
        break;
      default:
        if ('response' in event) {
          const items = event.response.output ?? [];
          if (!Array.isArray(items)) invalid();
          if (
            items.length > 0 ||
            event.type === 'response.completed' ||
            event.type === 'response.incomplete' ||
            event.type === 'response.failed'
          ) {
            if (this.outputLength !== undefined && this.outputLength !== items.length) invalid();
            this.outputLength = items.length;
          }
          for (const [i, item] of items.entries()) this.item(choice, i, item, true);
          this.responseText = identity(this.responseText, event.response.output_text);
        }
    }
  }

  finish() {
    if (new Set(this.itemIds.values()).size !== this.itemIds.size) invalid();
    if (!this.choices.size) this.choice(0);
    for (const [index, item] of this.choices.get(0)?.items ?? []) {
      if (this.outputLength !== undefined && index >= this.outputLength) invalid();
      const type = this.itemTypes.get(index);
      if (type && type !== (item instanceof Tool ? item.type : 'message')) invalid();
    }
    const choices = ordered(this.choices).map(([index, choice]) => ({ index, ...choice.finish() }));
    const first = choices[0];
    if (this.responseText && first && !first.text) {
      first.text = this.responseText;
      first.entries.push({ role: 'assistant', content: first.text });
    }
    if (
      (this.responseText && first.text !== this.responseText) ||
      (this.deltaText && first.text !== this.deltaText)
    )
      invalid();
    // Keep transcripts out of the SDK's output_text snapshot comparisons.
    // Check them independently when the same choice also includes prose.
    for (const choice of choices) {
      const { transcript, text, textFields } = choice;
      if (!transcript || transcript === text) continue;
      if (!text) choice.text = transcript;
      else if (!textFields.includes(transcript)) textFields.push(transcript);
      choice.entries.push({ role: 'assistant', content: transcript });
    }
    return choices;
  }
}

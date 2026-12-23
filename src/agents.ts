/**
 * GuardrailAgent: Drop-in replacement for Agents SDK Agent with automatic guardrails.
 *
 * This module provides the GuardrailAgent class that acts as a factory for creating
 * Agents SDK Agent instances with guardrails automatically configured from a pipeline
 * configuration file.
 */

import type { AsyncLocalStorage as AsyncLocalStorageType } from 'node:async_hooks';
import type {
  Agent,
  AgentInputItem,
  InputGuardrail,
  InputGuardrailFunctionArgs,
  OutputGuardrail,
  OutputGuardrailFunctionArgs,
  RunResult,
  Tool,
  ToolGuardrailFunctionOutput,
  ToolInputGuardrailData,
  ToolOutputGuardrailData,
} from '@openai/agents';
import { z } from 'zod';
import * as checks from './checks';
import { blocksStructuredSecretPattern } from './checks/secret-keys';
import {
  type ConfiguredGuardrail,
  instantiateGuardrails,
  loadPipelineBundles,
  type PipelineConfig,
} from './runtime';
import type { GuardrailLLMContext, GuardrailResult } from './types';
import { decodeJsonEscapes, TEXT_CONTENT_TYPES } from './utils/content';
import {
  mergeConversationWithItems,
  type NormalizedConversationEntry,
  normalizeConversation,
} from './utils/conversation';

type ConversationSession = {
  getItems?: () => Promise<unknown[]>;
  get_items?: () => Promise<unknown[]>;
};

interface AgentConversationContext {
  session: ConversationSession | null;
  runContext: object;
  resumedRun?: InstanceType<typeof RunResult>;
  fallbackConversation: NormalizedConversationEntry[] | null;
  cachedConversation: NormalizedConversationEntry[] | null;
}

let asyncConversationStorage: AsyncLocalStorageType<AgentConversationContext> | null = null;
let fallbackConversationContext: AgentConversationContext | null = null;

try {
  const asyncHooks: typeof import('node:async_hooks') = require('node:async_hooks');
  asyncConversationStorage = new asyncHooks.AsyncLocalStorage<AgentConversationContext>();
} catch {
  asyncConversationStorage = null;
}

function runWithConversationContext<T>(context: AgentConversationContext, fn: () => T): T {
  if (asyncConversationStorage) {
    return asyncConversationStorage.run(context, fn);
  }

  const previous = fallbackConversationContext;
  fallbackConversationContext = context;
  try {
    return fn();
  } finally {
    fallbackConversationContext = previous;
  }
}

function getConversationContext(agentContext: unknown): AgentConversationContext | null {
  const run = asyncConversationStorage
    ? asyncConversationStorage.getStore()
    : fallbackConversationContext;
  // A nested ESM Runner can inherit the parent async store without going
  // through the CommonJS patch. Never read or update that parent's history.
  return run && run.runContext === agentContext ? run : null;
}

function cloneEntries(
  entries: NormalizedConversationEntry[] | null | undefined
): NormalizedConversationEntry[] {
  return entries ? entries.map((entry) => ({ ...entry })) : [];
}

async function fetchSessionItems(
  session: ConversationSession | null | undefined
): Promise<unknown[]> {
  if (!session) {
    return [];
  }

  if (typeof session.getItems === 'function') {
    return session.getItems();
  }

  if (typeof session.get_items === 'function') {
    return session.get_items();
  }

  return [];
}

async function loadAgentConversation(
  context: AgentConversationContext | null
): Promise<NormalizedConversationEntry[]> {
  if (!context) {
    return [];
  }

  if (context.cachedConversation) {
    return cloneEntries(context.cachedConversation);
  }

  const sessionItems = await fetchSessionItems(context.session);
  if (sessionItems.length > 0) {
    const normalized = normalizeAgentInput(sessionItems);
    context.cachedConversation = cloneEntries(normalized);
    return cloneEntries(normalized);
  }

  if (context.fallbackConversation) {
    context.cachedConversation = cloneEntries(context.fallbackConversation);
    return cloneEntries(context.fallbackConversation);
  }

  return [];
}

function entriesEqual(
  a: NormalizedConversationEntry | undefined,
  b: NormalizedConversationEntry | undefined
): boolean {
  if (!a || !b) {
    return false;
  }

  return (
    a.role === b.role &&
    a.type === b.type &&
    a.content === b.content &&
    a.tool_name === b.tool_name &&
    a.arguments === b.arguments &&
    a.output === b.output &&
    a.call_id === b.call_id
  );
}

async function ensureConversationIncludes(
  items: NormalizedConversationEntry[],
  agentContext: unknown
): Promise<NormalizedConversationEntry[]> {
  const context = getConversationContext(agentContext);
  const base = await loadAgentConversation(context);
  if (items.length === 0) return base;
  const baseLength = base.length;
  const itemsLength = items.length;

  let needsMerge = true;

  if (baseLength >= itemsLength && itemsLength > 0) {
    needsMerge = false;
    for (let i = 0; i < itemsLength; i += 1) {
      if (!entriesEqual(base[baseLength - itemsLength + i], items[i])) {
        needsMerge = true;
        break;
      }
    }
  }

  if (!needsMerge) {
    return base;
  }

  const merged = mergeConversationWithItems(base, items);
  if (context) context.cachedConversation = cloneEntries(merged);
  return merged;
}

function createConversationContext(
  baseContext: GuardrailLLMContext,
  conversation: NormalizedConversationEntry[]
): GuardrailLLMContext & {
  conversationHistory: NormalizedConversationEntry[];
  getConversationHistory: () => NormalizedConversationEntry[];
} {
  const historySnapshot = cloneEntries(conversation);
  const getHistory = () => cloneEntries(historySnapshot);

  // Expose conversation_history as both a property and a method for compatibility
  const guardrailContext = {
    ...baseContext,
    conversationHistory: historySnapshot,
    getConversationHistory: getHistory,
  };

  return guardrailContext;
}

// Both OpenAI adapters forward an UnknownItem's providerData directly. Project
// supported Chat and Responses user text into the SDK shape for checks only.
function providerUserMessage(item: AgentInputItem) {
  if (item?.type !== 'unknown' || item.providerData?.role !== 'user') return undefined;
  const { content } = item.providerData;
  if (typeof content === 'string') return { role: 'user' as const, content };
  const parts = Array.isArray(content) ? content : [];
  return {
    role: 'user' as const,
    content: parts.flatMap((part) =>
      (part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string'
        ? [{ type: 'input_text' as const, text: part.text }]
        : []
    ),
  };
}

function normalizeAgentInput(input: unknown): NormalizedConversationEntry[] {
  if (!Array.isArray(input)) return normalizeConversation(input);
  return normalizeConversation(
    input.map((raw) => {
      const item = providerUserMessage(raw) ?? raw;
      // A serialized image or file descriptor is not a textual user goal.
      if (item?.role === 'user' && Array.isArray(item.content)) {
        return { ...item, content: extractTextFromContentParts(item.content) };
      }
      // SDK transcripts use a different result type and ID field from Responses.
      if (item?.type === 'function_call' || item?.type === 'function_call_result') {
        const result = item.type === 'function_call_result';
        return {
          ...item,
          type: result ? 'function_call_output' : item.type,
          // Keep the SDK's qualified tool identity on the canonical name.
          name: item.namespace ? `${item.namespace}.${item.name}` : (item.name ?? item.tool_name),
          call_id: item.callId ?? item.call_id,
          ...(result && item.output?.type === 'text' ? { output: item.output.text } : {}),
          ...(result && (item.output?.type === 'image' || item.output?.type === 'file')
            ? { output: '' }
            : {}),
        };
      }
      return item;
    })
  );
}

function normalizeAgentOutput(outputText: string): NormalizedConversationEntry[] {
  if (!outputText) {
    return [];
  }
  return normalizeConversation([{ role: 'assistant', content: outputText }]);
}

function hasGuardrailLlm(value: unknown): value is GuardrailLLMContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    'guardrailLlm' in (value as Record<string, unknown>) &&
    (value as Record<string, unknown>).guardrailLlm != null
  );
}

function ensureGuardrailContext(
  providedContext: GuardrailLLMContext | undefined,
  agentContext: unknown
): GuardrailLLMContext {
  if (providedContext?.guardrailLlm) {
    return providedContext;
  }

  if (hasGuardrailLlm(agentContext)) {
    return agentContext;
  }

  const base =
    typeof agentContext === 'object' && agentContext !== null
      ? (agentContext as Record<string, unknown>)
      : {};

  // The SDK wraps caller-provided context in a RunContext. Local checks
  // such as PII and Keyword Filter must also work without API credentials.
  // An ESM parent and CommonJS child have different RunContext classes.
  // Delegation can wrap the parent's context again. Follow only SDK-shaped
  // wrappers, including serialized ones whose client must be restored.
  const seen = new Set<object>();
  let nested = base.context;
  while (nested && typeof nested === 'object') {
    if (hasGuardrailLlm(nested)) return { ...base, guardrailLlm: nested.guardrailLlm };
    if (
      !('context' in nested) ||
      !('usage' in nested) ||
      !('isToolApproved' in nested || 'approvals' in nested)
    )
      break;
    if (seen.has(nested)) throw new Error('Circular Agents SDK context.');
    seen.add(nested);
    nested = nested.context;
  }
  let client: GuardrailLLMContext['guardrailLlm'] | undefined;
  return {
    ...base,
    get guardrailLlm() {
      const { OpenAI } = require('openai') as typeof import('openai');
      client ??= new OpenAI();
      return client;
    },
  };
}

const TEXTUAL_CONTENT_TYPES = new Set<string>(TEXT_CONTENT_TYPES);
const MAX_CONTENT_EXTRACTION_DEPTH = 10;

/**
 * Extract text from any nested content value with optional type filtering.
 *
 * @param value Arbitrary content value (string, array, or object) to inspect.
 * @param depth Current recursion depth, used to guard against circular structures.
 * @param filterByType When true, only content parts with recognized text types are returned.
 * @returns The extracted text, or an empty string when no text is found.
 */
function extractTextFromValue(value: unknown, depth: number, filterByType: boolean): string {
  if (depth > MAX_CONTENT_EXTRACTION_DEPTH) {
    return '';
  }

  if (typeof value === 'string') {
    return value.trim();
  }

  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const text = extractTextFromValue(item, depth + 1, filterByType);
      if (text) {
        parts.push(text);
      }
    }
    return parts.join(' ').trim();
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const typeValue = typeof record.type === 'string' ? record.type : null;
    const isRecognizedTextType = typeValue ? TEXTUAL_CONTENT_TYPES.has(typeValue) : false;

    if (typeof record.text === 'string') {
      if (!filterByType || isRecognizedTextType || typeValue === null) {
        return record.text.trim();
      }
    }

    const contentValue = record.content;
    // If a direct text field was skipped due to type filtering, fall back to nested content.
    if (contentValue != null) {
      const nested = extractTextFromValue(contentValue, depth + 1, filterByType);
      if (nested) {
        return nested;
      }
    }
  }

  return '';
}

/**
 * Extract text from structured content parts (e.g., the `content` field on a message).
 *
 * Only textual content-part types enumerated in TEXTUAL_CONTENT_TYPES are considered so
 * that non-text modalities (images, tools, etc.) remain ignored.
 */
function extractTextFromContentParts(content: unknown, depth = 0): string {
  return extractTextFromValue(content, depth, true);
}

/**
 * Extract text from a single message entry.
 *
 * Handles strings, arrays of content parts, or message-like objects that contain a
 * `content` collection or a plain `text` field.
 */
function extractTextFromMessageEntry(entry: unknown, depth = 0): string {
  if (depth > MAX_CONTENT_EXTRACTION_DEPTH) {
    return '';
  }

  if (entry == null) {
    return '';
  }

  if (typeof entry === 'string') {
    return entry.trim();
  }

  if (Array.isArray(entry)) {
    return extractTextFromContentParts(entry, depth + 1);
  }

  if (typeof entry === 'object') {
    const record = entry as Record<string, unknown>;

    if (record.content !== undefined) {
      const contentText = extractTextFromContentParts(record.content, depth + 1);
      if (contentText) {
        return contentText;
      }
    }

    if (typeof record.text === 'string') {
      return record.text.trim();
    }
  }

  return extractTextFromValue(entry, depth + 1, false /* allow all types when falling back */);
}

/**
 * Extract the latest user-authored text from raw agent input.
 *
 * Accepts strings, message objects, or arrays of mixed items. Arrays are scanned
 * from newest to oldest, returning the first user-role message with textual content.
 */
function extractTextFromAgentInput(input: unknown): string {
  if (input == null) {
    return '';
  }

  if (typeof input === 'string') {
    return input.trim();
  }

  if (Array.isArray(input)) {
    for (let idx = input.length - 1; idx >= 0; idx -= 1) {
      const candidate = providerUserMessage(input[idx]) ?? input[idx];
      if (candidate && typeof candidate === 'object') {
        const record = candidate as Record<string, unknown>;
        if (record.role === 'user') {
          const text = extractTextFromMessageEntry(candidate);
          if (text) {
            return text;
          }
        }
      } else if (typeof candidate === 'string') {
        const text = candidate.trim();
        if (text) {
          return text;
        }
      }
    }
    return '';
  }

  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (record.role === 'user') {
      const text = extractTextFromMessageEntry(record);
      if (text) {
        return text;
      }
    }

    if (record.content != null) {
      const contentText = extractTextFromContentParts(record.content);
      if (contentText) {
        return contentText;
      }
    }

    if (typeof record.text === 'string') {
      return record.text.trim();
    }
  }

  if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'bigint') {
    return String(input);
  }

  return '';
}

function extractLatestUserText(history: NormalizedConversationEntry[]): string {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry.role === 'user') return entry.content?.trim() ?? '';
  }
  return '';
}

function resolveInputText(input: unknown, history: NormalizedConversationEntry[]): string {
  const directText = extractTextFromAgentInput(input);
  if (directText) {
    return directText;
  }

  return extractLatestUserText(history);
}

const jsonOutput = z.json();
const MAX_SECRET_FIELDS = 128;

interface SecretFields {
  finalOutput?: unknown;
  tokens: string[];
  values: Set<string>;
}

function resolveOutputText(agentOutput: unknown, secretFields?: SecretFields): string | undefined {
  if (typeof agentOutput === 'string') {
    return agentOutput;
  }

  // The SDK passes the transformed value. JSON.stringify alone can silently
  // replace a sibling such as a Set with {} and hide its text from checks.
  try {
    if (!jsonOutput.safeParse(agentOutput).success) return undefined;
    // Snapshot the original enumerable fields, including "__proto__". The
    // clone omits non-enumerable toJSON methods that could hide siblings.
    const snapshot = structuredClone(agentOutput);
    // Quotes and colons can push a normal identifier over the entropy
    // threshold. Score original names and scalar values as separate tokens.
    return JSON.stringify(snapshot, function (key, value) {
      // Zod skips __proto__ in records. Read that field from the snapshot
      // since the replacer's value may already be the result of toJSON().
      if (key === '__proto__') jsonOutput.parse(this[key]);
      // Array serialization drops named fields such as RegExp match.input.
      if (Array.isArray(value) && Object.keys(value).some((name, i) => name !== String(i))) {
        throw new TypeError('Expected a JSON array without additional properties');
      }
      if (secretFields) {
        // The previous SDK adapter checked a non-string finalOutput on
        // its own. Keep that exact snapshot for anchored JSON patterns.
        if (
          this === snapshot &&
          key === 'finalOutput' &&
          !('response' in this) &&
          typeof value !== 'string'
        ) {
          secretFields.finalOutput = value;
        }
        const { tokens, values } = secretFields;
        if (key && !Array.isArray(this)) tokens.push(key);
        if (value === null || typeof value !== 'object') tokens.push(String(value));
        if (typeof value === 'string' && values.size <= MAX_SECRET_FIELDS) {
          values.add(value);
        }
      }
      return value;
    });
  } catch {
    return undefined;
  }
}

// The SDK both reads options directly and spreads their enumerable keys.
// Preserve inherited getters and frozen options without changing the caller.
function withRunContext(options: Record<string, unknown>, context: object) {
  const descriptors = Object.getOwnPropertyDescriptors(options);
  descriptors.context = { value: context, enumerable: true };
  return new Proxy(Object.create(null, descriptors), {
    get(_target, key) {
      return key === 'context' ? context : Reflect.get(options, key);
    },
  });
}

let agentRunnerPatched = false;

function ensureAgentRunnerPatch(): void {
  if (agentRunnerPatched) {
    return;
  }

  try {
    const agentsCore = require('@openai/agents');
    const { Runner } = agentsCore ?? {};
    const { RunState, RunContext, RunResult } = agentsCore as typeof import('@openai/agents');

    if (!Runner || typeof Runner.prototype?.run !== 'function') {
      agentRunnerPatched = true;
      return;
    }

    const originalRun = Runner.prototype.run;

    Runner.prototype.run = function patchedRun(
      agent: unknown,
      input: unknown,
      options?: Record<string, unknown>
    ) {
      const normalizedOptions = options ?? {};
      const sessionCandidate = normalizedOptions.session;
      const session: ConversationSession | null =
        typeof sessionCandidate === 'object' && sessionCandidate !== null
          ? (sessionCandidate as ConversationSession)
          : null;
      const fallbackConversation = session ? [] : normalizeAgentInput(input);
      const normalizedFallback =
        fallbackConversation.length > 0 ? cloneEntries(fallbackConversation) : null;

      const resumedRun = input instanceof RunState ? new RunResult(input) : undefined;
      // Match the SDK's context creation and pass the same instance through.
      // A foreign Runner can reuse this module's RunContext class.
      const supplied = resumedRun?.runContext ?? normalizedOptions.context;
      const runContext =
        resumedRun?.runContext ??
        (supplied instanceof RunContext ? supplied : new RunContext(supplied));
      const context: AgentConversationContext = {
        session,
        runContext,
        ...(resumedRun ? { resumedRun } : {}),
        fallbackConversation: normalizedFallback,
        cachedConversation: normalizedFallback,
      };

      const runOptions =
        resumedRun || supplied === runContext
          ? normalizedOptions
          : options
            ? withRunContext(options, runContext)
            : { context: runContext };
      return runWithConversationContext(context, () =>
        originalRun.call(this, agent, input, runOptions)
      );
    };

    agentRunnerPatched = true;
  } catch {
    agentRunnerPatched = true;
  }
}

/**
 * Drop-in replacement for Agents SDK Agent with automatic guardrails integration.
 *
 * This class acts as a factory that creates a regular Agents SDK Agent instance
 * with guardrails automatically configured from a pipeline configuration.
 */
export class GuardrailAgent {
  static async create(
    config: string | PipelineConfig,
    name: string,
    instructions?: string | ((context: unknown, agent: unknown) => string | Promise<string>),
    agentKwargs: Record<string, unknown> = {},
    raiseGuardrailErrors: boolean = true
  ): Promise<unknown> {
    ensureAgentRunnerPatch();

    try {
      const agentsModule = await import('@openai/agents');
      const { Agent } = agentsModule;

      const pipeline = await loadPipelineBundles(config);

      // Extract any user-provided guardrails from agentKwargs
      const userInputGuardrails = agentKwargs.inputGuardrails as InputGuardrail[] | undefined;
      const userOutputGuardrails = agentKwargs.outputGuardrails as OutputGuardrail[] | undefined;

      // Remove them from agentKwargs to avoid duplication
      const filteredAgentKwargs = { ...agentKwargs };
      delete filteredAgentKwargs.inputGuardrails;
      delete filteredAgentKwargs.outputGuardrails;

      const inputGuardrails: InputGuardrail[] = [];
      const outputGuardrails: OutputGuardrail[] = [];
      const toolChecks = new Map<string, ConfiguredGuardrail>();
      let preflight: InputGuardrail | undefined;
      for (const stage of ['pre_flight', 'input', 'output'] as const) {
        const bundle = pipeline[stage];
        if (!bundle) continue;
        const guardrails = await instantiateGuardrails(bundle);
        for (const guardrail of guardrails) {
          if (guardrail.definition.name === 'Prompt Injection Detection') {
            // A typical pipeline repeats the same detector in preflight and output.
            toolChecks.set(JSON.stringify(guardrail.config), guardrail);
          }
        }
        if (stage === 'output') {
          outputGuardrails.push(
            ...createOutputGuardrailsFromStage(stage, guardrails, undefined, raiseGuardrailErrors)
          );
        } else {
          const guards = createInputGuardrailsFromStage(
            stage,
            guardrails,
            undefined,
            raiseGuardrailErrors
          );
          if (stage === 'pre_flight') preflight = guards[0];
          inputGuardrails.push(...guards);
        }
      }

      const checksOutput = outputGuardrails.length > 0;
      if (Array.isArray(userInputGuardrails)) inputGuardrails.push(...userInputGuardrails);
      if (Array.isArray(userOutputGuardrails)) outputGuardrails.push(...userOutputGuardrails);

      // An omitted tool list lets a saved prompt supply its own hosted tools.
      if (toolChecks.size) filteredAgentKwargs.tools ??= [];
      const agent = new Agent({
        name,
        ...(instructions !== undefined ? { instructions } : {}),
        inputGuardrails,
        outputGuardrails,
        ...filteredAgentKwargs,
      });
      if (preflight) guardPreflightReplay(agent, preflight);
      if (checksOutput) {
        // The SDK otherwise prefers raw model text, including fields the
        // schema stripped before output checks ran. Keep explicit extractors.
        agent.asTool = new Proxy(agent.asTool, {
          apply(asTool, receiver, [options]) {
            if (receiver.outputType === 'text') return Reflect.apply(asTool, receiver, [options]);
            // The SDK reads the options by name. Keep the original receiver
            // for getters such as needsApproval, even on frozen options.
            const guarded = new Proxy(
              {},
              {
                get(_target, key) {
                  const value = Reflect.get(options, key);
                  return key === 'customOutputExtractor' && typeof value !== 'function'
                    ? checkedToolOutput
                    : value;
                },
              }
            );
            return Reflect.apply(asTool, receiver, [guarded]);
          },
        });
      }
      if (toolChecks.size) {
        guardFunctionTools(agent, [...toolChecks.values()], raiseGuardrailErrors);
      }
      return agent;
    } catch (error) {
      if (error instanceof Error && error.message.includes('Cannot resolve module')) {
        throw new Error(
          'The @openai/agents package is required to use GuardrailAgent. ' +
            'Please install it with: npm install @openai/agents'
        );
      }
      throw error;
    }
  }
}

function checkedToolOutput(result: { interruptions: unknown[]; finalOutput?: unknown }): string {
  if (result.interruptions.length) return '';
  const { finalOutput } = result;
  if (finalOutput === undefined) return '';
  const text = resolveOutputText(finalOutput);
  if (text === undefined) throw new Error('Cannot delegate a non-JSON agent result.');
  return typeof finalOutput === 'string' ? JSON.stringify(text) : text;
}

// Agents SDK input guardrails can stop a run but cannot replace its input.
// Do not include the original text or detected values in the SDK error message.
function blockedRewrite(guardrail: ConfiguredGuardrail) {
  return {
    tripwireTriggered: true,
    outputInfo: {
      guardrail_name: guardrail.definition.name,
      error: 'GuardrailAgent cannot rewrite input. Redact the input before running the agent.',
    },
  };
}

// After a first model timeout the SDK checks only newly staged messages
// but can dispatch the original turn too. Recheck both before admission.
function preflightInput(args: InputGuardrailFunctionArgs) {
  const run = getConversationContext(args.context)?.resumedRun;
  if (!run || !Array.isArray(args.input) || !run.state.pendingInput.length) return args.input;
  // Before any response the server can resend the full input. The public
  // history view trims messages before compaction, even for managed runs.
  if (run.rawResponses.length) return [...run.history, ...args.input];
  const original =
    typeof run.input === 'string' ? [{ role: 'user' as const, content: run.input }] : run.input;
  // A timed-out request can already have admitted an earlier retry's input.
  const admitted = run.newItems.flatMap((item) =>
    item.type === 'input_item' ? [item.rawItem] : []
  );
  return [...original, ...admitted, ...args.input];
}

// All blocking preflight checks receive the same input. Capture it once and
// verify the prepared first turn, since RunState.addInput() only checks the
// pending input and can leave a rejected original message in the transcript.
function guardPreflightReplay(agent: Agent, preflight: InputGuardrail) {
  const checked = new WeakMap<object, string[][]>();
  const execute = preflight.execute;
  preflight.execute = async (args) => {
    // Server-managed conversations retain the full input. The local SDK
    // trims it at the last compaction item. Only these exact turns may pass.
    const input = preflightInput(args);
    const expected = [preflightUserTexts(input)];
    if (Array.isArray(input)) {
      const boundary = input.map((item) => item.type).lastIndexOf('compaction');
      if (boundary >= 0) expected.push(preflightUserTexts(input.slice(boundary + 1)));
    }
    // After approval and handoff, a managed conversation can omit the
    // already-sent history. Still check it, but accept the exact pending turn.
    const run = getConversationContext(args.context);
    if (input !== args.input && run?.resumedRun?.rawResponses.length) {
      expected.push(preflightUserTexts(args.input));
    }
    const result = await execute(args);
    if (result.tripwireTriggered) return result;
    // A separate ESM Runner can reuse the same context across runs. Never
    // let a second preflight replace a check still awaiting agent_start.
    // The matching Runner identifies one run even when an input filter
    // defers pending input and the SDK checks it again on the next turn.
    const key = run ?? args.context;
    if (!run && checked.has(key)) {
      throw new Error(
        'GuardrailAgent preflight is still pending. Use a fresh RunContext per run or the matching CommonJS Runner for resumed input.'
      );
    }
    checked.set(key, expected);
    return result;
  };
  agent.on('agent_start', (context, _agent, input) => {
    const key = getConversationContext(context) ?? context;
    const previous = checked.get(key);
    // Incoming handoffs emit agent_start without running this agent's input
    // guardrails. A first turn or a pending-input replay always runs them.
    if (!previous) return;
    const texts = input && preflightUserTexts(input);
    if (
      !texts ||
      !previous.some(
        (expected) =>
          texts.length === expected.length && texts.every((text, i) => text === expected[i])
      )
    ) {
      throw new Error(
        'GuardrailAgent cannot replay unchecked user text. Redact the input and start a new run.'
      );
    }
    checked.delete(key);
  });
}

function preflightUserTexts(input: InputGuardrailFunctionArgs['input']) {
  // Check every supplied user turn, including session history.
  return typeof input === 'string'
    ? [input]
    : input.flatMap((raw) => {
        const item = providerUserMessage(raw) ?? raw;
        if (!('role' in item) || item.role !== 'user') return [];
        if (typeof item.content === 'string') return [item.content];
        const parts = item.content
          .filter((part) => part.type === 'input_text')
          .map((part) => part.text);
        // The detector can preserve a zero-width word boundary before an
        // identifier while ignoring a second boundary inside the same value.
        if (parts.length < 2 || !parts.some((text) => text.trim())) return parts;
        // Retain the usual SDK text projection too. Spaces on either side
        // of a part boundary can otherwise hide a phone number.
        return [
          ...new Set([
            parts.join('\u200b'),
            parts.join(' '),
            extractTextFromContentParts(item.content),
          ]),
        ];
      });
}

async function checkPreflightTexts(
  guardrail: ConfiguredGuardrail,
  texts: string[],
  context: object,
  raiseGuardrailErrors: boolean
) {
  const pii = guardrail.definition.name === 'Contains PII';
  // Preserve the detector's empty-input error when no user text is available.
  const nonempty = texts.filter((text) => text.trim());
  let outputInfo: Record<string, unknown> = {};
  let failure: { error: unknown } | undefined;
  for (const text of nonempty.length ? nonempty : ['']) {
    try {
      const result = await guardrail.run(context, text);
      if (raiseGuardrailErrors && result.executionFailed) {
        throw result.originalException ?? new Error('Guardrail execution failed');
      }
      if (
        (pii && (result.tripwireTriggered || result.info.pii_detected)) ||
        (typeof result.info?.checked_text === 'string' && result.info.checked_text !== text)
      ) {
        return blockedRewrite(guardrail);
      }
      outputInfo = { ...result.info, input: text };
      if (result.tripwireTriggered) return { outputInfo, tripwireTriggered: true };
      if (result.executionFailed) {
        failure ??= { error: result.originalException ?? new Error('Guardrail execution failed') };
      }
    } catch (error) {
      if (raiseGuardrailErrors) throw error;
      // A failure in reporting mode must not hide a later required rewrite.
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return { tripwireTriggered: false, outputInfo };
}

function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  // Mixed arrays use the SDK's fallback string for the whole result. Fully
  // structured outputs can also expose text absent from that representation.
  const { toSmartString } =
    require('@openai/agents/utils') as typeof import('@openai/agents/utils');
  const rendered = toSmartString(output) ?? '';
  const textParts: string[] = [];
  for (const item of Array.isArray(output) ? output : [output]) {
    if (
      item &&
      typeof item === 'object' &&
      'type' in item &&
      item.type === 'text' &&
      'text' in item
    ) {
      const text = item.text;
      if (typeof text === 'string') textParts.push(text);
    }
  }
  // Chat Completions concatenates tool text parts without a separator.
  const joined = textParts.join('');
  return joined && !rendered.includes(joined) ? `${rendered}\n${joined}` : rendered;
}

function guardFunctionTools(
  agent: Agent,
  checks: ConfiguredGuardrail[],
  raiseGuardrailErrors: boolean
) {
  // Responses accepts tool definitions in the transcript even when the
  // agent explicitly supplies an empty tool list. These bypass local hooks.
  function rejectInputTools(items: InputGuardrailFunctionArgs['input'] | undefined) {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const type = item.type === 'unknown' ? item.providerData?.type : item.type;
      if (type === 'additional_tools' || type === 'tool_search_output') {
        throw new Error(
          'GuardrailAgent cannot guard tools in input. Configure agent tools directly.'
        );
      }
    }
  }

  // agent_start carries the SDK-prepared input, including session items.
  // Scope history to the run, including when an ESM Runner uses a different
  // module instance and therefore does not share the CommonJS Runner patch.
  const histories = new WeakMap<object, NormalizedConversationEntry[] | null>();
  // A different Runner module can reuse the SDK context on resume without
  // emitting agent_start. Invalidate its earlier goal whenever input arrives.
  // Pending input is only a proposal here and filters can still omit it.
  agent.inputGuardrails.push({
    name: 'Prompt Injection Detection: refresh user goal',
    runInParallel: false,
    execute: async ({ context, input }) => {
      // Pending input on resume does not always emit agent_start.
      rejectInputTools(input);
      if (!getConversationContext(context) && histories.has(context)) histories.set(context, null);
      return { tripwireTriggered: false, outputInfo: {} };
    },
  });
  agent.on('agent_start', (context, _agent, input) => {
    rejectInputTools(input);
    // A reused ESM RunContext can belong to two runs, including a suspended
    // approval. Never replace a previous run's goal with the new run's input.
    const run = getConversationContext(context);
    histories.set(
      run ?? context,
      !run && histories.has(context) ? null : normalizeAgentInput(input)
    );
  });
  agent.on('agent_end', (context) => {
    if (histories.get(context)) histories.delete(context);
  });

  async function run(
    data: ToolInputGuardrailData | ToolOutputGuardrailData,
    includeCall = !('output' in data)
  ): Promise<ToolGuardrailFunctionOutput> {
    const { toolCall, context } = data;
    const runContext = getConversationContext(context);
    const key = runContext ?? context;
    // Resumes can run an approved tool before admitting new input, then
    // issue more calls without agent_start. Read only committed SDK history.
    const resumed = runContext?.resumedRun;
    const history = resumed ? normalizeAgentInput(resumed.history) : (histories.get(key) ?? []);
    if (!extractLatestUserText(history)) {
      return {
        behavior: { type: 'throwException' },
        outputInfo: {
          error:
            !resumed && !histories.get(key)
              ? 'Use the matching CommonJS Runner to resume guarded tools or use a fresh RunContext per run.'
              : 'Prompt Injection Detection requires a user goal.',
        },
      };
    }
    const item: NormalizedConversationEntry = {
      type: 'function_call',
      tool_name: toolCall.namespace ? `${toolCall.namespace}.${toolCall.name}` : toolCall.name,
      arguments: toolCall.arguments,
      call_id: toolCall.callId,
    };
    // An in-flight call is absent from the SDK's committed history.
    if (resumed || includeCall) history.push(item);
    if ('output' in data) {
      history.push({
        ...item,
        type: 'function_call_output',
        output: toolOutputText(data.output),
      });
    }
    const guardContext = createConversationContext(
      ensureGuardrailContext(undefined, context),
      history
    );
    if (typeof guardContext.guardrailLlm.chat?.completions?.create !== 'function') {
      throw new Error(
        'Prompt Injection Detection requires a live guardrailLlm client. Restore it with RunState.fromStringWithContext().'
      );
    }
    for (const check of checks) {
      const result = await check.run(guardContext, '');
      if (result.executionFailed && raiseGuardrailErrors) {
        throw result.originalException ?? new Error('Prompt Injection Detection failed');
      }
      if (result.tripwireTriggered) {
        return { behavior: { type: 'throwException' }, outputInfo: result.info };
      }
    }
    return { behavior: { type: 'allow' } };
  }

  const name = 'Prompt Injection Detection';
  const input = { type: 'tool_input', name, run } as const;
  function requireFunctionTool(tool: Tool) {
    if (tool.type !== 'function') {
      throw new Error(
        `GuardrailAgent requires function tools for ${name}. Unsupported tool type: ${tool.type}`
      );
    }
    return tool;
  }

  function rejectToolOverrides() {
    const data = agent.modelSettings.providerData;
    for (const body of [data, data?.extra_body, data?.extraBody]) {
      if (
        body &&
        typeof body === 'object' &&
        ('tools' in body || 'web_search_options' in body || 'input' in body || 'messages' in body)
      ) {
        throw new Error(
          `GuardrailAgent cannot guard tools or input supplied by modelSettings.providerData. Configure agent tools directly for ${name}.`
        );
      }
    }
  }

  // Keep the configured tools intact so the SDK can locate nested agents
  // when restoring state. Execution views do not inherit the SDK's private
  // source-agent registration, so deferred child approvals are unsupported.
  for (const tool of agent.tools) requireFunctionTool(tool);
  rejectToolOverrides();
  const getAllTools = agent.getAllTools.bind(agent);
  agent.getAllTools = async (...args) => {
    const candidates = await getAllTools(...args);
    rejectToolOverrides();
    return candidates.map((candidate) => {
      const tool = requireFunctionTool(candidate);
      // Schema tools send the complete JSON representation even if the
      // object has the same shape as SDK ToolOutputText.
      const output = {
        type: 'tool_output',
        name,
        run: (data: ToolOutputGuardrailData) =>
          run(tool.outputSchema ? { ...data, output: JSON.stringify(data.output) } : data),
      } as const;
      // rejectContent skips the remaining hooks. An input rejection also
      // skips execution and all output hooks, so include the call itself.
      async function checkReplacement(
        data: ToolInputGuardrailData | ToolOutputGuardrailData,
        result: ToolGuardrailFunctionOutput
      ): Promise<ToolGuardrailFunctionOutput> {
        if (result.behavior?.type !== 'rejectContent') return result;
        const rejectedInput = !('output' in data);
        if (rejectedInput && tool.outputSchema) {
          // The SDK can replace this message via errorFunction after the
          // last input hook. There is no hook for that final value.
          return {
            behavior: { type: 'throwException' },
            outputInfo: {
              error:
                'Cannot inspect an input rejection for a tool with outputSchema. Use throwException instead.',
            },
          };
        }
        const replacement = await run({ ...data, output: result.behavior.message }, rejectedInput);
        return replacement.behavior.type === 'allow' ? result : replacement;
      }
      const inputs = (tool.inputGuardrails ?? []).map((hook) => ({
        type: hook.type,
        name: hook.name,
        run: async (data: ToolInputGuardrailData) => checkReplacement(data, await hook.run(data)),
      }));
      const outputs = (tool.outputGuardrails ?? []).map((hook) => ({
        type: hook.type,
        name: hook.name,
        run: async (data: ToolOutputGuardrailData) => checkReplacement(data, await hook.run(data)),
      }));
      const overrides = {
        // Schema fallbacks for malformed JSON and denied approvals bypass
        // both hooks. Keep invoke's own guarded execution fallback intact.
        ...(tool.outputSchema ? { errorFunction: null } : {}),
        inputGuardrails: Object.freeze([...inputs, input]),
        outputGuardrails: Object.freeze([...outputs, output]),
      };
      // Keep the actual tool as the receiver's backing object so approval
      // state, including deleted and redefined properties, survives turns.
      let target = tool;
      if (Object.isFrozen(tool)) {
        // A Proxy cannot replace a frozen data property's value. Install
        // hooks before freezing the view, retaining SDK function identities.
        target = Object.freeze(
          Object.create(Object.getPrototypeOf(tool), {
            ...Object.getOwnPropertyDescriptors(tool),
            ...Object.getOwnPropertyDescriptors(overrides),
          })
        );
      } else {
        for (const key of Object.keys(overrides)) {
          const field = Object.getOwnPropertyDescriptor(tool, key);
          if (field && !field.configurable && !field.writable && !field.get) {
            throw new Error(
              `Cannot guard a mutable tool with locked ${key}. Make the property configurable or freeze the entire tool.`
            );
          }
        }
      }
      const protectedKey = (key: PropertyKey) => Object.getOwnPropertyDescriptor(overrides, key);
      return new Proxy(target, {
        get(_target, key) {
          return Reflect.get(protectedKey(key) ? overrides : tool, key);
        },
        set(_target, key, value) {
          return !protectedKey(key) && Reflect.set(tool, key, value);
        },
        defineProperty(target, key, descriptor) {
          return !protectedKey(key) && Reflect.defineProperty(target, key, descriptor);
        },
        deleteProperty(target, key) {
          return !protectedKey(key) && Reflect.deleteProperty(target, key);
        },
      });
    });
  };

  // The SDK dispatches handoffs separately, without function guardrails.
  const getEnabledHandoffs = agent.getEnabledHandoffs.bind(agent);
  agent.getEnabledHandoffs = async (...args) => {
    const handoffs = await getEnabledHandoffs(...args);
    if (handoffs.length) {
      throw new Error(
        `GuardrailAgent does not support enabled handoffs with ${name}. Use Agent.asTool() instead.`
      );
    }
    return handoffs;
  };
}

const builtInChecks = new Set<unknown>(Object.values(checks));

function createInputGuardrailsFromStage(
  stageName: string,
  guardrails: ConfiguredGuardrail[],
  context?: GuardrailLLMContext,
  raiseGuardrailErrors: boolean = true
): InputGuardrail[] {
  return guardrails.map((guardrail: ConfiguredGuardrail) => ({
    name: `${stageName}: ${guardrail.definition.name || 'Unknown Guardrail'}`,
    ...(stageName === 'pre_flight' ? { runInParallel: false } : {}),
    execute: async (args: InputGuardrailFunctionArgs) => {
      const { context: agentContext } = args;
      const input = stageName === 'pre_flight' ? preflightInput(args) : args.input;

      try {
        if (stageName === 'pre_flight' && guardrail.definition.name === 'Contains PII') {
          return await checkPreflightTexts(
            guardrail,
            preflightUserTexts(input),
            {},
            raiseGuardrailErrors
          );
        }

        const guardContext = ensureGuardrailContext(context, agentContext);

        const normalizedItems = normalizeAgentInput(input);
        let ctxWithConversation: GuardrailLLMContext;
        let conversationHistory: NormalizedConversationEntry[];

        if (guardrail.definition.metadata?.usesConversationHistory) {
          conversationHistory = await ensureConversationIncludes(normalizedItems, agentContext);
          ctxWithConversation = createConversationContext(guardContext, conversationHistory);
        } else {
          conversationHistory = normalizedItems;
          ctxWithConversation = guardContext;
        }

        const inputText = resolveInputText(input, conversationHistory);

        if (stageName === 'pre_flight') {
          const texts = new Set<string>();
          // A resume can retain a rejected turn alongside new pending input.
          // Recheck those turns even for built-ins that usually see only the
          // latest message. Custom checks can rewrite any supplied turn.
          if (input !== args.input || !builtInChecks.has(guardrail.definition.checkFn)) {
            for (const item of normalizedItems) {
              const text = item.role === 'user' && item.content?.trim();
              if (text && text !== inputText) texts.add(text);
            }
          }
          texts.add(inputText);
          return await checkPreflightTexts(
            guardrail,
            [...texts],
            ctxWithConversation,
            raiseGuardrailErrors
          );
        }

        const result: GuardrailResult = await guardrail.run(ctxWithConversation, inputText);

        if (raiseGuardrailErrors && result.executionFailed) {
          throw result.originalException ?? new Error('Guardrail execution failed');
        }

        return {
          outputInfo: {
            ...(result.info || {}),
            input: inputText,
          },
          tripwireTriggered: result.tripwireTriggered || false,
        };
      } catch (error) {
        if (raiseGuardrailErrors) {
          throw error;
        }
        return {
          outputInfo: {
            error: error instanceof Error ? error.message : String(error),
            guardrail_name: guardrail.definition.name || 'unknown',
            input: typeof input === 'string' ? input : JSON.stringify(input),
          },
          tripwireTriggered: false,
        };
      }
    },
  }));
}

function createOutputGuardrailsFromStage(
  stageName: string,
  guardrails: ConfiguredGuardrail[],
  context?: GuardrailLLMContext,
  raiseGuardrailErrors: boolean = true
): OutputGuardrail[] {
  return guardrails.map((guardrail: ConfiguredGuardrail) => ({
    name: `${stageName}: ${guardrail.definition.name || 'Unknown Guardrail'}`,
    execute: async (args: OutputGuardrailFunctionArgs) => {
      const { agentOutput, context: agentContext } = args;

      try {
        const guardContext = ensureGuardrailContext(context, agentContext);

        const secretFields: SecretFields | undefined =
          guardrail.definition.name === 'Secret Keys' && typeof agentOutput !== 'string'
            ? { tokens: [], values: new Set() }
            : undefined;
        const outputText = resolveOutputText(agentOutput, secretFields);
        if (secretFields && secretFields.values.size > MAX_SECRET_FIELDS) {
          return {
            tripwireTriggered: true,
            outputInfo: {
              guardrail_name: guardrail.definition.name,
              error: `Secret Keys supports up to ${MAX_SECRET_FIELDS} distinct string values in a structured output.`,
            },
          };
        }
        if (outputText === undefined) {
          return {
            tripwireTriggered: true,
            outputInfo: {
              guardrail_name: guardrail.definition.name,
              error:
                'GuardrailAgent output checks require a JSON value. Apply non-JSON transformations after the run.',
            },
          };
        }
        // Keep existing patterns spanning JSON names and values. The regular
        // detector separately scores the decoded fields without delimiters.
        if (secretFields) {
          const patterns = (guardrail.config as checks.SecretKeysConfig).custom_regex;
          if (
            blocksStructuredSecretPattern(outputText, patterns) ||
            (patterns?.length &&
              secretFields.finalOutput !== undefined &&
              blocksStructuredSecretPattern(JSON.stringify(secretFields.finalOutput), patterns))
          ) {
            return {
              tripwireTriggered: true,
              outputInfo: { guardrail_name: guardrail.definition.name },
            };
          }
        }
        const normalizedItems = normalizeAgentOutput(outputText);
        let ctxWithConversation: GuardrailLLMContext;

        if (guardrail.definition.metadata?.usesConversationHistory) {
          const conversationHistory = await ensureConversationIncludes(
            normalizedItems,
            agentContext
          );
          ctxWithConversation = createConversationContext(guardContext, conversationHistory);
        } else {
          ctxWithConversation = guardContext;
        }

        let result: GuardrailResult = await guardrail.run(
          ctxWithConversation,
          secretFields?.tokens.join('\n') ?? outputText
        );

        // JSON escapes can hide a word boundary, e.g. a newline becomes a
        // literal "n" before the next word. Also check the text as consumed.
        if (
          typeof agentOutput !== 'string' &&
          !secretFields &&
          !result.tripwireTriggered &&
          !result.executionFailed &&
          !guardrail.definition.metadata?.checksToolBatch &&
          outputText.includes('\\')
        ) {
          const decoded = await guardrail.run(ctxWithConversation, decodeJsonEscapes(outputText));
          if (decoded.tripwireTriggered || decoded.executionFailed) result = decoded;
        }

        // JSON punctuation changes token boundaries and anchored patterns.
        // Check the original strings locally without multiplying judge calls.
        if (secretFields) {
          for (const field of secretFields.values) {
            if (result.tripwireTriggered || result.executionFailed) break;
            const checked = await guardrail.run(ctxWithConversation, field);
            if (checked.tripwireTriggered || checked.executionFailed) result = checked;
          }
        }

        if (raiseGuardrailErrors && result.executionFailed) {
          throw result.originalException ?? new Error('Guardrail execution failed');
        }

        // The SDK embeds outputInfo in errors that can reach a parent tool.
        // A structured schema may transform a sibling into a single string.
        if (
          result.tripwireTriggered &&
          (typeof agentOutput !== 'string' || args.agent?.outputType !== 'text')
        ) {
          return {
            outputInfo: { guardrail_name: guardrail.definition.name },
            tripwireTriggered: true,
          };
        }

        return {
          outputInfo: {
            ...(result.info || {}),
            input: outputText,
          },
          tripwireTriggered: result.tripwireTriggered || false,
        };
      } catch (error) {
        if (raiseGuardrailErrors) {
          throw error;
        }
        return {
          outputInfo: {
            error: error instanceof Error ? error.message : String(error),
            guardrail_name: guardrail.definition.name || 'unknown',
            input:
              typeof agentOutput === 'string' ? agentOutput : JSON.stringify(agentOutput, null, 2),
          },
          tripwireTriggered: false,
        };
      }
    },
  }));
}

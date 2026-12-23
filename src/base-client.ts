/**
 * Base client functionality for guardrails integration.
 *
 * This module contains the shared base class and data structures used by both
 * async and sync guardrails clients.
 */

import { APIUserAbortError, type AzureOpenAI, type OpenAI } from 'openai';
import { GuardrailExecutionError } from './exceptions';
import { loadResponseHistory } from './resources/responses/history';
import { type ConfiguredGuardrail, type GuardrailBundle, instantiateGuardrails } from './runtime';
import {
  aggregateTokenUsageFromInfos,
  type ContentPart,
  type GuardrailLLMContext,
  type GuardrailLLMContextWithHistory,
  type GuardrailResult,
  type Message,
  type TextContentPart,
  type TokenUsageSummary,
} from './types';
import { ContentUtils, decodeJsonEscapes } from './utils/content';
import {
  appendAssistantResponse,
  isToolCall,
  type NormalizedConversationEntry,
  normalizeConversation,
  outputStarts,
  streamChecks,
} from './utils/conversation';
import { getGuardrailFailure } from './utils/guardrail-failure';
import {
  choiceChecks,
  isExplicitMask,
  maskForMessage,
  preflightMaskFailures,
  snapshotStageResult,
} from './utils/guardrail-result';
import { maskPii, maskPiiParts, normalizePii, piiMatcher } from './utils/pii';

// Type alias for OpenAI response types
export type OpenAIResponseType =
  | OpenAI.Completions.Completion
  | OpenAI.Chat.Completions.ChatCompletion
  | OpenAI.Chat.Completions.ChatCompletionChunk
  | OpenAI.Responses.Response;

/**
 * Organized guardrail results by pipeline stage.
 */
export interface GuardrailResults {
  preflight: GuardrailResult[];
  input: GuardrailResult[];
  output: GuardrailResult[];
  readonly allResults: GuardrailResult[];
  readonly tripwiresTriggered: boolean;
  readonly triggeredResults: GuardrailResult[];
  readonly totalTokenUsage: TokenUsageSummary;
}

/**
 * Extension of GuardrailResults with convenience methods.
 */
export class GuardrailResultsImpl implements GuardrailResults {
  constructor(
    public preflight: GuardrailResult[],
    public input: GuardrailResult[],
    public output: GuardrailResult[]
  ) {}

  get allResults(): GuardrailResult[] {
    return [...this.preflight, ...this.input, ...this.output];
  }

  get tripwiresTriggered(): boolean {
    return this.allResults.some((r) => r.tripwireTriggered);
  }

  get triggeredResults(): GuardrailResult[] {
    return this.allResults.filter((r) => r.tripwireTriggered);
  }

  get totalTokenUsage(): TokenUsageSummary {
    return aggregateTokenUsageFromInfos(this.allResults.map((result) => result.info));
  }
}

/**
 * Wrapper around any OpenAI response with guardrail results.
 */
export type GuardrailsResponse<T extends OpenAIResponseType = OpenAIResponseType> = T & {
  guardrail_results: GuardrailResults;
};

/**
 * Pipeline configuration structure.
 */
export interface PipelineConfig {
  version?: number;
  pre_flight?: GuardrailBundle;
  input?: GuardrailBundle;
  output?: GuardrailBundle;
}

/**
 * Stage guardrails mapping.
 */
export interface StageGuardrails {
  pre_flight: ConfiguredGuardrail[];
  input: ConfiguredGuardrail[];
  output: ConfiguredGuardrail[];
}

function outputFields(text: string, output: NormalizedConversationEntry[]): string[] {
  // Preserve the assistant text check even when the message is empty.
  const parts = [text];
  for (const entry of output) {
    if (!isToolCall(entry) || entry.arguments == null) continue;
    const input = entry.arguments;
    parts.push(input);
    if (entry.type === 'function_call' && input.includes('\\')) {
      const decoded = decodeJsonEscapes(input);
      if (decoded !== input) parts.push(decoded);
    }
  }
  return parts;
}

/**
 * Base class with shared functionality for guardrails clients.
 */
export abstract class GuardrailsBaseClient {
  protected pipeline!: PipelineConfig;
  protected guardrails!: StageGuardrails;
  protected context!: GuardrailLLMContext;
  protected _resourceClient!: OpenAI;
  public raiseGuardrailErrors = true;

  /**
   * Extract the latest user text message and its original conversation index for text guardrails.
   *
   * This method specifically extracts text content from messages. For other content types,
   * create parallel methods like extractLatestUserImage() or extractLatestUserVideo().
   */
  public extractLatestUserTextMessage(messages: Message[]): [string, number] {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.role === 'user') {
        const text = ContentUtils.extractTextFromMessage(message);
        if (text) {
          return [text, i];
        }
      }
    }

    return ['', -1];
  }

  protected createGuardrailsResponse<T extends OpenAIResponseType>(
    llmResponse: T,
    preflightResults: GuardrailResult[],
    inputResults: GuardrailResult[],
    outputResults: GuardrailResult[]
  ): GuardrailsResponse<T> {
    const guardrailResults = new GuardrailResultsImpl(
      preflightResults,
      inputResults,
      outputResults
    );
    return {
      ...llmResponse,
      guardrail_results: guardrailResults,
    };
  }

  protected async setupGuardrails(
    config: string | PipelineConfig,
    context?: GuardrailLLMContext
  ): Promise<void> {
    this.pipeline = await this.loadPipelineBundles(config);
    this.guardrails = await this.instantiateAllGuardrails();
    this.context = context || this.createDefaultContext();
    this.validateContext(this.context);
  }

  public applyPreflightModifications(
    data: Message[] | string,
    preflightResults: GuardrailResult[]
  ): Message[] | string {
    if (preflightResults.length === 0) {
      return data;
    }

    const explicitMappings: Record<string, string> = Object.create(null);
    const fallbackMappings: Record<string, string> = Object.create(null);
    let maskedTextOverride: string | undefined;
    let fallbackText: string | undefined;
    let recoveredTextOnly = false;
    const replacements = new Set<string>();
    for (const result of preflightResults) {
      if (result.info && 'detected_entities' in result.info) {
        const detected = result.info.detected_entities as Record<string, string[]>;
        // Optional prototype fields can be present without a mapping. Keep
        // rejecting malformed explicit mappings as before.
        // A partial mask must combine with other redactions on strings.
        // Ordinary literal priority could discard either check's text.
        const explicit =
          isExplicitMask(result.info, 'detected_entities') &&
          !(typeof data === 'string' && preflightMaskFailures.has(result));
        if (detected == null && !explicit) continue;
        for (const [entityType, entities] of Object.entries(detected)) {
          for (const entity of entities) {
            // The previous dictionary dropped this property name. Treat it
            // as a new match so it cannot displace an existing text mask.
            const mappings =
              explicit && entity !== '__proto__' ? explicitMappings : fallbackMappings;
            mappings[entity] = `<${entityType}>`;
          }
        }
        const checkedText = result.info.checked_text;
        if (typeof checkedText === 'string' && checkedText !== data) {
          const textOnly = !hasLiteralMasks(detected);
          if (textOnly) replacements.add(checkedText);
          if (explicit && isExplicitMask(result.info, 'checked_text')) {
            maskedTextOverride ||= checkedText;
          } else {
            fallbackText ||= checkedText;
            recoveredTextOnly ||= textOnly;
          }
        }
      }
    }

    // If an explicit text redaction would have won before, apply any extra
    // literal masks to that text. Otherwise combine all masks on the input.
    const keys = Object.keys(explicitMappings);
    const extraKeys = Object.keys(fallbackMappings);
    if (!maskedTextOverride && fallbackText === undefined && !keys.length && !extraKeys.length) {
      return data;
    }

    const primary = piiMatcher(explicitMappings);
    const extra = extraKeys.length ? piiMatcher(fallbackMappings) : undefined;
    // Match each group independently so a newly recognized mapping cannot
    // make an existing match look like a label. Resolve overlaps at render time.
    const findMatches: typeof primary = extra
      ? (normalized, original) => primary(normalized, original).concat(extra(normalized, original))
      : primary;
    // A recovered text-only mask has no literal spans to combine. Apply
    // disjoint literal masks to its text, retaining legacy override priority.
    if (typeof data === 'string' && (recoveredTextOnly || extra)) {
      if (maskedTextOverride && !primary(normalizePii(data), data).length) {
        replacements.add(maskedTextOverride);
      }
      if (replacements.size > 1) {
        throw new GuardrailExecutionError('Conflicting preflight text replacements');
      }
      for (const replacement of replacements) {
        return combineTextMask(data, replacement, findMatches);
      }
    }
    maskedTextOverride ||= fallbackText;
    const originalStringData = typeof data === 'string' ? data : undefined;

    const maskText = (text: string): string => {
      if (typeof text !== 'string') {
        return text as unknown as string;
      }

      const normalized = normalizePii(text);
      const spans = findMatches(normalized, text);
      if (spans.length) return maskPii(text, normalized, spans);

      if (maskedTextOverride && originalStringData !== undefined && text === originalStringData) {
        return maskedTextOverride;
      }

      return text;
    };

    if (typeof data === 'string') {
      return maskText(data);
    }

    const [, latestUserIdx] = this.extractLatestUserTextMessage(data);
    if (latestUserIdx === -1) {
      return data;
    }

    const modifiedMessages = [...data];
    const currentContent = data[latestUserIdx].content;
    let modifiedContent: string | ContentPart[];

    if (typeof currentContent === 'string') {
      modifiedContent = maskText(currentContent);
    } else if (Array.isArray(currentContent)) {
      const masks = keys.concat(extraKeys).some((entity) => normalizePii(entity).includes(' '))
        ? maskPiiParts(
            currentContent
              .filter(ContentUtils.isText)
              .map((part) => (part as TextContentPart).text ?? ''),
            findMatches
          )
        : undefined;
      let index = 0;
      modifiedContent = currentContent.map((part) => {
        if (ContentUtils.isText(part)) {
          const textPart = part as TextContentPart;
          const text = masks ? masks[index++] : maskText(textPart.text);
          return { ...textPart, text };
        }
        return part;
      });
    } else {
      return data;
    }

    if (modifiedContent !== currentContent) {
      modifiedMessages[latestUserIdx] = {
        ...modifiedMessages[latestUserIdx],
        content: modifiedContent,
      };
    }

    return modifiedMessages;
  }

  protected async instantiateAllGuardrails(): Promise<StageGuardrails> {
    const guardrails: StageGuardrails = {
      pre_flight: [],
      input: [],
      output: [],
    };

    for (const stageName of ['pre_flight', 'input', 'output'] as const) {
      const stage = this.pipeline[stageName];
      guardrails[stageName] = stage ? await instantiateGuardrails(stage) : [];
    }

    return guardrails;
  }

  protected validateContext(context: GuardrailLLMContext): void {
    if (!context.guardrailLlm) {
      throw new Error('Context must have a guardrailLlm property');
    }
  }

  protected extractResponseText(response: OpenAIResponseType): string {
    // Responses streams emit text deltas rather than completion objects. Only
    // collect deltas: done/completed events repeat the text already collected.
    if ('type' in response && response.type === 'response.output_text.delta') {
      return 'delta' in response && typeof response.delta === 'string' ? response.delta : '';
    }

    if ('output' in response) {
      return response.output_text || '';
    }

    if ('choices' in response && response.choices) {
      const choice0 = response.choices[0];

      if (!choice0) {
        return '';
      }

      if ('message' in choice0 && choice0.message) {
        return choice0.message.content || '';
      }

      if ('text' in choice0 && choice0.text) {
        return choice0.text;
      }

      if ('delta' in choice0 && choice0.delta) {
        return choice0.delta.content || '';
      }
    }

    return '';
  }

  protected async loadPipelineBundles(config: string | PipelineConfig): Promise<PipelineConfig> {
    const { loadPipelineBundles } = await import('./runtime.js');
    return loadPipelineBundles(config);
  }

  protected abstract createDefaultContext(): GuardrailLLMContext;

  public async initializeClient(
    config: string | PipelineConfig,
    openaiArgs: ConstructorParameters<typeof OpenAI>[0],
    clientClass: typeof OpenAI | typeof AzureOpenAI
  ): Promise<void> {
    // The caller pairs options with its concrete client class. OpenAI 7 excludes
    // provider routing options from Azure, so a union of constructors no longer
    // accepts the broader OpenAI options type. Preserve the options unchanged;
    // the selected SDK constructor performs its own provider validation.
    this._resourceClient = new clientClass(
      openaiArgs as ConstructorParameters<typeof AzureOpenAI>[0]
    );
    await this.setupGuardrails(config);
    this.overrideResources();
  }

  protected abstract overrideResources(): void;

  private shouldRunGuardrail(guardrail: ConfiguredGuardrail, detectedContentType: string): boolean {
    return guardrail.definition.mediaType === detectedContentType;
  }

  public async runStageGuardrails(
    stageName: 'pre_flight' | 'input' | 'output',
    text: string,
    conversationHistory?: unknown,
    suppressTripwire: boolean = false,
    raiseGuardrailErrors: boolean = this.raiseGuardrailErrors
  ): Promise<GuardrailResult[]> {
    if (!this.guardrails?.[stageName] || this.guardrails[stageName].length === 0) {
      return [];
    }

    try {
      const detectedContentType = 'text/plain';

      // Conversation-aware checks see every turn together on the latest call.
      const guardrails =
        conversationHistory === earlierUserTurn
          ? this.guardrails[stageName].filter(
              (guardrail) => !guardrail.definition.metadata?.usesConversationHistory
            )
          : this.guardrails[stageName];
      if (!guardrails.length) return [];

      const compatibleGuardrails = guardrails.filter((guardrail) =>
        this.shouldRunGuardrail(guardrail, detectedContentType)
      );

      const skippedGuardrails = guardrails.filter(
        (guardrail) => !this.shouldRunGuardrail(guardrail, detectedContentType)
      );

      if (skippedGuardrails.length > 0) {
        console.warn(
          `⚠️  Guardrails Warning: ${skippedGuardrails.length} guardrails skipped due to content type mismatch ` +
            `(detected: ${detectedContentType}). Skipped: ${skippedGuardrails
              .map((g) => g.definition.name)
              .join(', ')}`
        );
      }

      if (compatibleGuardrails.length === 0) {
        console.warn(
          `No guardrails compatible with content type '${detectedContentType}' for stage '${stageName}'`
        );
        return [];
      }

      const needsConversationHistory = compatibleGuardrails.some(
        (guardrail) => guardrail.definition.metadata?.usesConversationHistory
      );

      const output =
        stageName === 'output' && Array.isArray(conversationHistory)
          ? conversationHistory
          : undefined;
      const start = output && outputStarts.get(output);
      const stream = output && streamChecks.get(output);
      const pending = output && choiceChecks.get(output);
      const fields =
        output && start !== undefined ? outputFields(text, output.slice(start)) : [text];
      if (stream) fields.push(...stream.textFields);
      let ctx = this.context;
      if (needsConversationHistory && conversationHistory !== undefined) {
        const normalizedHistory = this.normalizeConversationHistory(conversationHistory);
        if (normalizedHistory.length > 0) {
          ctx = this.createContextWithConversation(normalizedHistory);
          if (start !== undefined) outputStarts.set(ctx, start);
        }
      }

      const run = async (guardrail: ConfiguredGuardrail, field: string) => {
        stream?.checkActive();
        try {
          const result = await guardrail.run(ctx, field);
          return snapshotStageResult(result, {
            stage_name: stageName,
            guardrail_name: guardrail.definition.name,
            media_type: guardrail.definition.mediaType,
            detected_content_type: detectedContentType,
          });
        } catch (error) {
          console.error(`Error running guardrail ${guardrail.definition.name}:`, error);
          return {
            tripwireTriggered: false,
            executionFailed: true,
            originalException: error instanceof Error ? error : new Error(String(error)),
            info: {
              stage_name: stageName,
              guardrail_name: guardrail.definition.name,
              media_type: guardrail.definition.mediaType,
              detected_content_type: detectedContentType,
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
      };

      // Anchored checks need each individual field. Keep the configured
      // checks concurrent, but avoid unbounded parallel requests per tool.
      const results: GuardrailResult[] = [];
      // History is additional context. Only a check that evaluates the
      // full tool batch from that context can skip individual arguments.
      const perField = compatibleGuardrails.filter(
        (guardrail) => guardrail.definition.metadata?.checksToolBatch !== true
      );
      for (const [index, field] of fields.entries()) {
        const checks = index === 0 ? compatibleGuardrails : perField;
        if (!checks.length) break;
        const promises = checks.map((guardrail) => {
          // Keep alternatives and independent checks concurrent. A given
          // check must finish capturing its result before it can reuse it.
          const previous = pending?.get(guardrail);
          const current = previous
            ? previous.then(() => run(guardrail, field))
            : run(guardrail, field);
          pending?.set(guardrail, current);
          return current;
        });
        // run converts check errors into results. Never discard a rejection
        // if even constructing that failure result throws.
        results.push(...(await Promise.all(promises)));
      }

      const failure = getGuardrailFailure(results, suppressTripwire, raiseGuardrailErrors);
      if (failure) {
        throw failure.error;
      }

      return results;
    } catch (error) {
      if (
        !suppressTripwire &&
        error instanceof Error &&
        error.constructor.name === 'GuardrailTripwireTriggered'
      ) {
        throw error;
      }
      throw error;
    }
  }

  protected createContextWithConversation(
    conversationHistory: NormalizedConversationEntry[]
  ): GuardrailLLMContext {
    const baseContext = this.context;
    const historySnapshot = conversationHistory.map((entry) => ({ ...entry }));
    const getHistory = (): NormalizedConversationEntry[] =>
      historySnapshot.map((entry) => ({ ...entry }));

    // Expose conversation_history as both a property and a method for compatibility
    const contextWithHistory: GuardrailLLMContext & GuardrailLLMContextWithHistory = {
      ...baseContext,
      guardrailLlm: baseContext.guardrailLlm,
      conversationHistory: historySnapshot,
      getConversationHistory: getHistory,
    };

    return contextWithHistory;
  }

  protected appendLlmResponseToConversation(
    conversationHistory: NormalizedConversationEntry[] | string | null | undefined,
    llmResponse: OpenAIResponseType
  ): NormalizedConversationEntry[] {
    const normalized =
      conversationHistory !== null && conversationHistory !== undefined
        ? this.normalizeConversationHistory(conversationHistory)
        : [];

    return appendAssistantResponse(normalized, llmResponse);
  }

  public normalizeConversationHistory(payload: unknown): NormalizedConversationEntry[] {
    // Tool checks need a textual goal. Keep the original multimodal messages
    // for dispatch, but never use an attachment descriptor as user intent.
    if (
      this.guardrails &&
      Object.values(this.guardrails).some((stage: ConfiguredGuardrail[]) =>
        stage.some((check) => check.definition.metadata?.checksToolBatch)
      )
    ) {
      // Keep the history length stable when streaming re-normalizes entries.
      if (typeof payload === 'string' && !payload.trim()) return [];
      if (!Array.isArray(payload)) return normalizeConversation(payload);
      payload = payload.flatMap((entry) => {
        if (entry?.role !== 'user') return [entry];
        if (typeof entry.content === 'string') return entry.content.trim() ? [entry] : [];
        if (!Array.isArray(entry.content)) return [entry];
        const content = ContentUtils.extractTextFromMessage(entry);
        return content ? [{ ...entry, content }] : [];
      });
    }
    return normalizeConversation(payload);
  }

  public async loadConversationHistoryFromPreviousResponse(
    previousResponseId?: string | null
  ): Promise<NormalizedConversationEntry[]> {
    if (
      !previousResponseId ||
      typeof previousResponseId !== 'string' ||
      previousResponseId.trim() === ''
    ) {
      return [];
    }

    return loadResponseHistory(this._resourceClient, { previous: previousResponseId });
  }

  protected async handleLlmResponse<T extends OpenAIResponseType>(
    llmResponse: T,
    preflightResults: GuardrailResult[],
    inputResults: GuardrailResult[],
    conversationHistory?: unknown,
    suppressTripwire: boolean = false
  ): Promise<GuardrailsResponse<T>> {
    const normalizedHistory =
      conversationHistory !== undefined && conversationHistory !== null
        ? this.normalizeConversationHistory(conversationHistory)
        : [];
    // Alternatives are separate assistant responses, not consecutive conversation turns.
    const responses =
      'choices' in llmResponse && llmResponse.choices.length > 0
        ? llmResponse.choices.map(
            (choice) => ({ ...llmResponse, choices: [choice] }) as OpenAIResponseType
          )
        : [llmResponse];
    const pending = responses.length > 1 ? new Map<object, Promise<GuardrailResult>>() : undefined;
    const resultsByChoice = await Promise.all(
      responses.map((response) => {
        const completeConversation = this.appendLlmResponseToConversation(
          normalizedHistory,
          response
        );
        outputStarts.set(completeConversation, normalizedHistory.length);
        if (pending) choiceChecks.set(completeConversation, pending);
        return this.runStageGuardrails(
          'output',
          this.extractResponseText(response),
          completeConversation,
          true,
          false
        );
      })
    );
    const outputResults = resultsByChoice.flat();
    const failure = getGuardrailFailure(outputResults, suppressTripwire, this.raiseGuardrailErrors);
    if (failure) throw failure.error;

    return this.createGuardrailsResponse(
      llmResponse,
      preflightResults,
      inputResults,
      outputResults
    );
  }
}

// The ordinary stage API also accepts undefined history. Keep the earlier-turn
// selection private to the create adapters so those calls retain their meaning.
const earlierUserTurn = Symbol('earlier user turn');

// Own the JSON that the SDK will send before any history reads or checks.
// Tool arguments and tool results can be nested inside the message array.
export function snapshotInput(input: string | Message[]): string | Message[] {
  return Array.isArray(input) ? JSON.parse(JSON.stringify(input)) : input;
}

function hasLiteralMasks(detected: object): boolean {
  return Object.values(detected).some((values) => values.length > 0);
}

// A text-only edit can remove part of a sensitive value, preventing a
// literal match on the result. Only combine masks when each original match
// still lies in an unchanged prefix or suffix and is covered at that offset.
function combineTextMask(
  original: string,
  replacement: string,
  match: ReturnType<typeof piiMatcher>
): string {
  const before = normalizePii(original);
  const after = normalizePii(replacement);
  const spans = match(after, replacement);
  const protectedSpans = match(before, original);
  if (protectedSpans.length) {
    if (
      !replacement ||
      replacement ===
        maskPii(
          original,
          before,
          protectedSpans.map((span) => ({ ...span }))
        )
    )
      return replacement;
    const limit = Math.min(before.length, after.length);
    let prefix = 0;
    while (prefix < limit && before[prefix] === after[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < limit - prefix &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
    )
      suffix++;
    const coverage = new Set(spans.map(({ start, end }) => `${start}:${end}`));
    for (const { start, end } of protectedSpans) {
      const offset = end <= prefix ? 0 : after.length - before.length;
      if (
        (end > prefix && start < before.length - suffix) ||
        !coverage.has(`${start + offset}:${end + offset}`)
      ) {
        throw new GuardrailExecutionError(
          'Cannot combine a text replacement with an overlapping PII mask'
        );
      }
    }
  }
  return maskPii(replacement, after, spans);
}

/** Prepare the exact request and history used by both guarded create methods. */
export async function prepareRequest(
  client: GuardrailsBaseClient,
  input: string | Message[],
  suppressTripwire: boolean,
  signal: OpenAI.RequestOptions['signal'],
  normalize: (data: string | Message[]) => NormalizedConversationEntry[] = (data) =>
    client.normalizeConversationHistory(data)
) {
  let data = input;
  const history = () => normalize(data);
  const [latestText, latestIndex] = Array.isArray(data)
    ? client.extractLatestUserTextMessage(data)
    : ([data, -1] as const);
  const turns: { text: string; index: number }[] = [];
  if (Array.isArray(data)) {
    for (let index = 0; index < latestIndex; index++) {
      if (data[index].role !== 'user') continue;
      const text = ContentUtils.extractTextFromMessage(data[index]);
      if (text) turns.push({ text, index });
    }
  }
  // Preserve the single stage call for string or textless requests.
  turns.push({ text: latestText, index: latestIndex });

  // A running check may not support cancellation. Stop waiting for it
  // and never start another turn or send the model request after abort.
  function checkTurn(stage: 'pre_flight' | 'input', text: string, conversation: unknown) {
    const run = () =>
      client.runStageGuardrails(
        stage,
        text,
        conversation,
        suppressTripwire,
        client.raiseGuardrailErrors
      );
    if (!signal) return run();
    return new Promise<GuardrailResult[]>((resolve, reject) => {
      const abort = () => {
        const error = new APIUserAbortError();
        Object.defineProperty(error, 'cause', { value: signal.reason, configurable: true });
        reject(error);
      };
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      run()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
    });
  }

  // Verify partial redactions using the same representation that will be sent.
  function maskMessage(message: Message, text: string, results: GuardrailResult[]): Message {
    let recovered = false;
    let textOnly = false;
    for (const { info } of results) {
      if (!info?.detected_entities || typeof info.detected_entities !== 'object') continue;
      const literals = hasLiteralMasks(info.detected_entities);
      const edited = typeof info.checked_text === 'string' && info.checked_text !== text;
      textOnly ||= edited && !literals;
      recovered ||=
        ((edited || literals) && !isExplicitMask(info, 'detected_entities')) ||
        (edited && !isExplicitMask(info, 'checked_text'));
    }
    if (recovered && textOnly) {
      // Only this turn owns the checked text. Preserve the whitespace
      // trimmed by extractTextFromMessage and never replay it on other turns.
      const replace = (content: string) =>
        client.applyPreflightModifications(
          content,
          results.map((result) => maskForMessage(result, text, content))
        ) as string;
      if (typeof message.content === 'string') {
        return { ...message, content: replace(message.content) };
      } else if (Array.isArray(message.content)) {
        // A text-only replacement has no offsets to place it across
        // multiple parts. Keep this request from sending the original.
        if (message.content.filter(ContentUtils.isText).length !== 1) {
          throw new GuardrailExecutionError(
            'Cannot apply a text-only mask across multiple text parts'
          );
        }
        return {
          ...message,
          content: message.content.map((part) =>
            ContentUtils.isText(part)
              ? { ...part, text: replace((part as TextContentPart).text) }
              : part
          ),
        };
      }
      return message;
    }
    const modified = client.applyPreflightModifications([message], results) as Message[];
    return modified[0];
  }

  const preflightHistory = history();
  const preflightResults: GuardrailResult[] = [];
  for (const { text, index } of turns) {
    const results = await checkTurn(
      'pre_flight',
      text,
      index === latestIndex ? preflightHistory : earlierUserTurn
    );
    preflightResults.push(...results);
    for (const result of results) {
      const maskFailure = preflightMaskFailures.get(result);
      if (maskFailure) {
        let masked = text;
        if (maskFailure === 'partial') {
          if (typeof data === 'string') {
            masked = client.applyPreflightModifications(data, [result]) as string;
          } else if (index >= 0) {
            masked = ContentUtils.extractTextFromMessage(maskMessage(data[index], text, [result]));
          }
        }
        if (masked === text) {
          throw new GuardrailExecutionError(
            'Cannot verify preflight replacement for the current input'
          );
        }
      }
      if (
        text &&
        result.info?.guardrail_name === 'Contains PII' &&
        (result.executionFailed || result.info.encoded_analysis_incomplete)
      ) {
        throw result.originalException ?? new GuardrailExecutionError('PII masking failed');
      }
    }
    // Apply only this turn's mappings. checked_text and literal matches are
    // scoped to the message on which the check ran.
    if (typeof data === 'string') {
      data = client.applyPreflightModifications(data, results) as string;
    } else if (index >= 0) {
      data[index] = maskMessage(data[index], text, results);
    }

    // The client also masks repeated literals outside their original
    // detection context. Keep string results safe to replay as history.
    const prepared = typeof data === 'string' ? data : data?.[index]?.content;
    if (typeof prepared === 'string') {
      for (const result of results) {
        if (
          result.info?.guardrail_name === 'Contains PII' &&
          typeof result.info.checked_text === 'string'
        ) {
          result.info.checked_text = prepared;
        }
      }
    }
  }

  const normalizedConversation = history();
  const inputResults: GuardrailResult[] = [];
  for (const { index } of turns) {
    const text =
      typeof data === 'string'
        ? data
        : index >= 0
          ? ContentUtils.extractTextFromMessage(data[index])
          : '';
    const results = await checkTurn(
      'input',
      text,
      index === latestIndex ? normalizedConversation : earlierUserTurn
    );
    inputResults.push(...results);
  }
  return { data, normalizedConversation, preflightResults, inputResults };
}

/** SDK request options are spread after the body and could replace the checked input. */
export function guardedRequestOptions(
  options?: OpenAI.RequestOptions
): OpenAI.RequestOptions | undefined {
  if (!options) return undefined;
  const { body, fetchOptions, ...rest } = options;
  const { body: fetchBody, ...transport } = fetchOptions ?? {};
  if (body !== undefined || fetchBody !== undefined) {
    throw new GuardrailExecutionError('Pass the request body in the create parameters');
  }
  return fetchOptions ? { ...rest, fetchOptions: transport } : rest;
}

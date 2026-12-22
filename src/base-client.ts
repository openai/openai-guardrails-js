/**
 * Base client functionality for guardrails integration.
 *
 * This module contains the shared base class and data structures used by both
 * async and sync guardrails clients.
 */

import type { AzureOpenAI, OpenAI } from 'openai';
import { GuardrailExecutionError } from './exceptions';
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
import { ContentUtils } from './utils/content';
import {
  appendAssistantResponse,
  mergeConversationWithItems,
  type NormalizedConversationEntry,
  normalizeConversation,
} from './utils/conversation';
import { getGuardrailFailure } from './utils/guardrail-failure';
import { maskPii, maskPiiParts, normalizePii, piiMatcher } from './utils/pii';

type UnknownFunction = (...args: unknown[]) => unknown;

function toRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null) {
    return value as Record<string, unknown>;
  }
  return null;
}

function getRecord(
  record: Record<string, unknown> | null,
  key: string
): Record<string, unknown> | null {
  if (!record) {
    return null;
  }
  return toRecord(record[key]);
}

function getFunction(record: Record<string, unknown> | null, key: string): UnknownFunction | null {
  if (!record) {
    return null;
  }
  const candidate = record[key];
  return typeof candidate === 'function' ? (candidate as UnknownFunction) : null;
}

interface AsyncIterableLike {
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const iterator = (value as AsyncIterableLike)[Symbol.asyncIterator];
  return typeof iterator === 'function';
}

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

/**
 * Base class with shared functionality for guardrails clients.
 */
export abstract class GuardrailsBaseClient {
  protected pipeline!: PipelineConfig;
  protected guardrails!: StageGuardrails;
  protected context!: GuardrailLLMContext;
  protected _resourceClient!: OpenAI;
  public raiseGuardrailErrors = false;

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

    const piiMappings: Record<string, string> = {};
    let maskedTextOverride: string | undefined;
    for (const result of preflightResults) {
      if (result.info && 'detected_entities' in result.info) {
        const detected = result.info.detected_entities as Record<string, string[]>;
        for (const [entityType, entities] of Object.entries(detected)) {
          for (const entity of entities) {
            piiMappings[entity] = `<${entityType}>`;
          }
        }
        if (typeof result.info.checked_text === 'string' && !maskedTextOverride) {
          maskedTextOverride = result.info.checked_text;
        }
      }
    }

    if (!maskedTextOverride && Object.keys(piiMappings).length === 0) {
      return data;
    }

    const originalStringData = typeof data === 'string' ? data : undefined;
    const findMatches = piiMatcher(piiMappings);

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
      const masks = Object.keys(piiMappings).some((entity) => entity.includes(' '))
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
    raiseGuardrailErrors: boolean = false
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

      let ctx = this.context;
      let normalizedHistory: NormalizedConversationEntry[] = [];

      if (needsConversationHistory && conversationHistory !== undefined) {
        normalizedHistory = this.normalizeConversationHistory(conversationHistory);
        if (normalizedHistory.length > 0) {
          ctx = this.createContextWithConversation(normalizedHistory);
        }
      }

      const results: GuardrailResult[] = [];

      const guardrailPromises = compatibleGuardrails.map(async (guardrail) => {
        try {
          const result = await guardrail.run(ctx, text);
          result.info = {
            ...result.info,
            stage_name: stageName,
            guardrail_name: guardrail.definition.name,
            media_type: guardrail.definition.mediaType,
            detected_content_type: detectedContentType,
          };
          return result;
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
      });

      const settledResults = await Promise.allSettled(guardrailPromises);

      for (const settledResult of settledResults) {
        if (settledResult.status === 'fulfilled') {
          results.push(settledResult.value);
        }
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

    const items = await this.collectConversationItems(previousResponseId);
    if (!items || items.length === 0) {
      return [];
    }

    return this.normalizeConversationHistory(items);
  }

  private async collectConversationItems(previousResponseId: string): Promise<unknown[]> {
    const items: unknown[] = [];

    const clientRecord = toRecord(this._resourceClient);
    const responsesRecord = getRecord(clientRecord, 'responses');
    const conversationsRecord = getRecord(clientRecord, 'conversations');

    let response: unknown;
    const retrieve = getFunction(responsesRecord, 'retrieve');
    if (retrieve) {
      try {
        response = await retrieve(previousResponseId);
      } catch {
        return items;
      }
    }

    if (!response) {
      return items;
    }

    const responseRecord = toRecord(response);
    const conversation = responseRecord ? toRecord(responseRecord.conversation) : null;
    const conversationIdValue = conversation?.id;
    const conversationId = typeof conversationIdValue === 'string' ? conversationIdValue : null;
    const conversationItems = conversation ? getRecord(conversationsRecord, 'items') : null;
    const listConversationItems = getFunction(conversationItems, 'list');

    if (conversationId && listConversationItems) {
      try {
        const pageResult = await listConversationItems(conversationId, {
          order: 'asc',
          limit: 100,
        });
        if (isAsyncIterable(pageResult)) {
          for await (const entry of pageResult) {
            items.push(entry);
          }
        } else {
          const resultRecord = toRecord(pageResult);
          const data = resultRecord?.data;
          if (Array.isArray(data)) {
            items.push(...data);
          }
        }
      } catch {
        // Ignore and fall back to input items
      }
    }

    if (items.length === 0) {
      const inputItemsRecord = responsesRecord ? getRecord(responsesRecord, 'inputItems') : null;
      const listInputItems = getFunction(inputItemsRecord, 'list');

      if (listInputItems) {
        try {
          const pageResult = await listInputItems(previousResponseId, { order: 'asc', limit: 100 });
          if (isAsyncIterable(pageResult)) {
            for await (const entry of pageResult) {
              if (entry != null) {
                items.push(entry);
              }
            }
          } else {
            const resultRecord = toRecord(pageResult);
            const data = resultRecord?.data;
            if (Array.isArray(data)) {
              items.push(...data.filter((item) => item != null));
            }
          }
        } catch {
          // Ignore, items remain empty
        }
      }

      const outputItems = responseRecord?.output;
      if (Array.isArray(outputItems)) {
        items.push(...outputItems.filter((item) => item != null));
      }
    }

    return items;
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
    const resultsByChoice = await Promise.all(
      responses.map((response) => {
        const completeConversation = this.appendLlmResponseToConversation(
          normalizedHistory,
          response
        );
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

/** Prepare the exact request and history used by both guarded create methods. */
export async function prepareRequest(
  client: GuardrailsBaseClient,
  input: string | Message[],
  suppressTripwire: boolean,
  priorHistory: NormalizedConversationEntry[] = []
) {
  // Own the message and content arrays across async checks. A caller may
  // continue updating its conversation while this request is in flight.
  let data = Array.isArray(input)
    ? input.map((message) => ({
        ...message,
        ...(Array.isArray(message.content)
          ? { content: message.content.map((part) => ({ ...part })) }
          : {}),
      }))
    : input;
  const history = () => {
    const current = client.normalizeConversationHistory(data);
    return priorHistory.length ? mergeConversationWithItems(priorHistory, current) : current;
  };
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

  const preflightHistory = history();
  const preflightResults: GuardrailResult[] = [];
  for (const { text, index } of turns) {
    const results = await client.runStageGuardrails(
      'pre_flight',
      text,
      index === latestIndex ? preflightHistory : earlierUserTurn,
      suppressTripwire,
      client.raiseGuardrailErrors
    );
    preflightResults.push(...results);
    for (const result of results) {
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
      const modified = client.applyPreflightModifications([data[index]], results) as Message[];
      data[index] = modified[0];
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
    const results = await client.runStageGuardrails(
      'input',
      text,
      index === latestIndex ? normalizedConversation : earlierUserTurn,
      suppressTripwire,
      client.raiseGuardrailErrors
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
  if (body !== undefined || fetchOptions?.body !== undefined) {
    throw new TypeError('Pass the request body as create parameters, not request options');
  }
  return fetchOptions ? { ...rest, fetchOptions: { ...fetchOptions } } : rest;
}

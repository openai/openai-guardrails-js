/**
 * Responses API with guardrails.
 */
import type { OpenAI } from 'openai';
import type { GuardrailsBaseClient, GuardrailsResponse, StageGuardrails } from '../../base-client';
import { GuardrailExecutionError } from '../../exceptions';
import type { Message } from '../../types';
import { mergeConversationWithItems } from '../../utils/conversation';
import { SAFETY_IDENTIFIER, supportsSafetyIdentifier } from '../../utils/safety-identifier';
import { historyRequestOptions, loadResponseHistory, textHistory } from './history';

/**
 * Responses API with guardrails.
 */
export class Responses {
  constructor(private client: GuardrailsBaseClient) {}

  /**
   * Create response with guardrails.
   *
   * Runs preflight first, then executes input guardrails concurrently with the LLM call.
   */
  // Overload: streaming
  create(
    params: {
      input: string | Message[];
      model: string;
      stream: true;
      tools?: unknown[];
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Responses.ResponseCreateParams, 'input' | 'model' | 'stream' | 'tools'>,
    options?: OpenAI.RequestOptions
  ): Promise<AsyncIterableIterator<GuardrailsResponse>>;

  // Overload: non-streaming (default)
  create(
    params: {
      input: string | Message[];
      model: string;
      stream?: false;
      tools?: unknown[];
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Responses.ResponseCreateParams, 'input' | 'model' | 'stream' | 'tools'>,
    options?: OpenAI.RequestOptions
  ): Promise<GuardrailsResponse<OpenAI.Responses.Response>>;

  async create(
    params: {
      input: string | Message[];
      model: string;
      stream?: boolean;
      tools?: unknown[];
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Responses.ResponseCreateParams, 'input' | 'model' | 'stream' | 'tools'>,
    options?: OpenAI.RequestOptions
  ): Promise<
    GuardrailsResponse<OpenAI.Responses.Response> | AsyncIterableIterator<GuardrailsResponse>
  > {
    const { input, model, stream = false, tools, suppressTripwire = false, ...kwargs } = params;

    const { guardrails, _resourceClient: sdk } = this.client as unknown as {
      guardrails: StageGuardrails;
      _resourceClient: OpenAI;
    };
    const needsHistory = Object.values(guardrails).some((stage: StageGuardrails['input']) =>
      stage.some(
        (check) =>
          check.definition.mediaType === 'text/plain' &&
          check.definition.metadata?.usesConversationHistory
      )
    );
    if (needsHistory && options) options = { ...options };
    if (
      needsHistory &&
      (options?.body !== undefined || options?.fetchOptions?.body !== undefined)
    ) {
      throw new GuardrailExecutionError(
        'Cannot override the body of a history-aware Responses request'
      );
    }
    const { conversation } = kwargs;
    const previous =
      kwargs.previous_response_id ?? (kwargs as { previousResponseId?: string }).previousResponseId;
    if (needsHistory && previous != null && conversation != null) {
      throw new GuardrailExecutionError('Use either conversation or previous_response_id');
    }
    const conversationId = typeof conversation === 'string' ? conversation : conversation?.id;
    const source =
      previous != null
        ? { previous }
        : conversation != null
          ? { conversation: conversationId ?? '' }
          : undefined;
    if (needsHistory && conversation && typeof conversation === 'object') {
      kwargs.conversation = { id: conversationId ?? '' };
    }
    if (needsHistory && source && options) options = historyRequestOptions(options);
    const priorHistory =
      needsHistory && source ? await loadResponseHistory(sdk, source, options) : [];
    const currentTurn = this.client.normalizeConversationHistory(
      needsHistory && source && Array.isArray(input) ? textHistory(input) : input
    );
    const normalizedConversation =
      priorHistory.length > 0 ? mergeConversationWithItems(priorHistory, currentTurn) : currentTurn;

    if (
      needsHistory &&
      source &&
      normalizedConversation.some(
        (entry) =>
          entry.role === 'tool' ||
          entry.type === 'tool_result' ||
          entry.type?.endsWith('_output') ||
          entry.type?.endsWith('_call')
      ) &&
      !normalizedConversation.some((entry) => entry.role === 'user' && entry.content?.trim())
    ) {
      throw new GuardrailExecutionError('Missing user goal for Responses tool continuation');
    }

    // Determine latest user message text when a list of messages is provided
    let latestMessage: string;
    if (Array.isArray(input)) {
      [latestMessage] = this.client.extractLatestUserTextMessage(input);
    } else {
      latestMessage = input;
    }

    // Preflight first (run checks on the latest user message text, with full conversation)
    const preflightResults = await this.client.runStageGuardrails(
      'pre_flight',
      latestMessage,
      normalizedConversation,
      suppressTripwire,
      this.client.raiseGuardrailErrors
    );

    // Apply pre-flight modifications (PII masking, etc.)
    const modifiedInput = this.client.applyPreflightModifications(input, preflightResults);

    // Input guardrails and LLM call concurrently
    // biome-ignore lint/suspicious/noExplicitAny: Resource adapters bridge protected SDK members without changing the public client API.
    const resourceClient = (this.client as any)._resourceClient;

    // Build API call parameters
    const apiParams: Record<string, unknown> = {
      input: modifiedInput,
      model,
      stream,
      tools,
      ...kwargs,
    };

    // Only include safety_identifier for official OpenAI API (not Azure or local providers)
    if (supportsSafetyIdentifier(resourceClient)) {
      apiParams.safety_identifier = SAFETY_IDENTIFIER;
    }

    const [inputResults, llmResponse] = await Promise.all([
      this.client.runStageGuardrails(
        'input',
        latestMessage,
        normalizedConversation,
        suppressTripwire,
        this.client.raiseGuardrailErrors
      ),
      resourceClient.responses.create(apiParams, options),
    ]);

    // Handle streaming vs non-streaming
    if (stream) {
      const { StreamingMixin } = require('../../streaming');
      return StreamingMixin.streamWithGuardrailsSync(
        this.client,
        llmResponse,
        preflightResults,
        inputResults,
        normalizedConversation,
        suppressTripwire
      );
    } else {
      // biome-ignore lint/suspicious/noExplicitAny: Resource adapters bridge protected SDK members without changing the public client API.
      return (this.client as any).handleLlmResponse(
        llmResponse,
        preflightResults,
        inputResults,
        normalizedConversation,
        suppressTripwire
      );
    }
  }
}

/**
 * Responses API with guardrails.
 */
import type { OpenAI } from 'openai';
import {
  type GuardrailsBaseClient,
  type GuardrailsResponse,
  guardedRequestOptions,
  prepareRequest,
} from '../../base-client';
import type { Message } from '../../types';
import { SAFETY_IDENTIFIER, supportsSafetyIdentifier } from '../../utils/safety-identifier';

/**
 * Responses API with guardrails.
 */
export class Responses {
  constructor(private client: GuardrailsBaseClient) {}

  /**
   * Create response with guardrails.
   *
   * Waits for preflight and input guardrails before sending the request.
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
    const requestOptions = guardedRequestOptions(options);
    const { input, model, stream = false, tools, suppressTripwire = false, ...kwargs } = params;

    const extraOptions = kwargs as Record<string, unknown>;
    const previousResponseIdValue =
      extraOptions.previous_response_id ?? extraOptions.previousResponseId;
    const previousResponseId =
      typeof previousResponseIdValue === 'string' ? previousResponseIdValue : undefined;
    const priorHistory =
      await this.client.loadConversationHistoryFromPreviousResponse(previousResponseId);
    const { data, normalizedConversation, preflightResults, inputResults } = await prepareRequest(
      this.client,
      input,
      suppressTripwire,
      priorHistory
    );

    // biome-ignore lint/suspicious/noExplicitAny: Resource adapters bridge protected SDK members without changing the public client API.
    const resourceClient = (this.client as any)._resourceClient;

    // Build API call parameters
    const apiParams: Record<string, unknown> = {
      input: data,
      model,
      stream,
      tools,
      ...kwargs,
    };

    // Only include safety_identifier for official OpenAI API (not Azure or local providers)
    if (supportsSafetyIdentifier(resourceClient)) {
      apiParams.safety_identifier = SAFETY_IDENTIFIER;
    }

    const llmResponse = await resourceClient.responses.create(apiParams, requestOptions);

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

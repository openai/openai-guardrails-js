/**
 * Chat completions with guardrails.
 */

import type { OpenAI } from 'openai';
import {
  type GuardrailsBaseClient,
  type GuardrailsResponse,
  guardedRequestOptions,
  prepareRequest,
  snapshotInput,
} from '../../base-client';
import type { Message } from '../../types';
import { SAFETY_IDENTIFIER, supportsSafetyIdentifier } from '../../utils/safety-identifier';

/**
 * Chat completions with guardrails.
 */
export class Chat {
  constructor(private client: GuardrailsBaseClient) {}

  get completions(): ChatCompletions {
    return new ChatCompletions(this.client);
  }
}

/**
 * Chat completions interface with guardrails.
 */
export class ChatCompletions {
  constructor(private client: GuardrailsBaseClient) {}

  /**
   * Create chat completion with guardrails.
   *
   * Waits for preflight and input guardrails before sending the request.
   */
  // Overload: streaming
  create(
    params: {
      messages: Message[];
      model: string;
      stream: true;
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Chat.Completions.ChatCompletionCreateParams, 'messages' | 'model' | 'stream'>,
    options?: OpenAI.RequestOptions
  ): Promise<AsyncIterableIterator<GuardrailsResponse>>;

  // Overload: non-streaming (default)
  create(
    params: {
      messages: Message[];
      model: string;
      stream?: false;
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Chat.Completions.ChatCompletionCreateParams, 'messages' | 'model' | 'stream'>,
    options?: OpenAI.RequestOptions
  ): Promise<GuardrailsResponse<OpenAI.Chat.Completions.ChatCompletion>>;

  async create(
    params: {
      messages: Message[];
      model: string;
      stream?: boolean;
      suppressTripwire?: boolean;
    } & Omit<OpenAI.Chat.Completions.ChatCompletionCreateParams, 'messages' | 'model' | 'stream'>,
    options?: OpenAI.RequestOptions
  ): Promise<
    | GuardrailsResponse<OpenAI.Chat.Completions.ChatCompletion>
    | AsyncIterableIterator<GuardrailsResponse>
  > {
    const requestOptions = guardedRequestOptions(options);
    const { messages, model, stream = false, suppressTripwire = false, ...kwargs } = params;

    const { data, normalizedConversation, preflightResults, inputResults } = await prepareRequest(
      this.client,
      snapshotInput(messages),
      suppressTripwire,
      requestOptions?.signal
    );

    // biome-ignore lint/suspicious/noExplicitAny: Resource adapters bridge protected SDK members without changing the public client API.
    const resourceClient = (this.client as any)._resourceClient;

    // Build API call parameters
    const apiParams: Record<string, unknown> = {
      messages: data,
      model,
      stream,
      ...kwargs,
    };

    // Only include safety_identifier for official OpenAI API (not Azure or local providers)
    if (supportsSafetyIdentifier(resourceClient)) {
      apiParams.safety_identifier = SAFETY_IDENTIFIER;
    }

    const llmResponse = await resourceClient.chat.completions.create(apiParams, requestOptions);

    // Handle streaming vs non-streaming
    if (stream) {
      const { StreamingMixin } = require('../../streaming');
      return StreamingMixin.streamWithGuardrailsSync(
        this.client,
        llmResponse,
        preflightResults,
        inputResults,
        normalizedConversation,
        suppressTripwire,
        requestOptions?.signal
      );
    } else {
      // Access protected handleLlmResponse - necessary for external resource classes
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

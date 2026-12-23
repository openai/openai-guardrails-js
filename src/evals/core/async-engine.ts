/**
 * Async run engine for guardrail evaluation.
 *
 * This module provides an asynchronous engine for running guardrail checks on evaluation samples.
 * It supports batch processing, error handling, and progress reporting for large-scale evaluation workflows.
 */

import { types } from 'node:util';
import { GuardrailExecutionError } from '../../exceptions';
import type { ConfiguredGuardrail } from '../../runtime';
import type {
  GuardrailLLMContext,
  GuardrailLLMContextWithHistory,
  GuardrailResult,
} from '../../types';
import type { NormalizedConversationEntry } from '../../utils/conversation';
import { readGuardrailSerializer, withGuardrailFields } from '../../utils/guardrail-result';
import { prepareEvaluation } from './limits';
import { formatSampleId } from './logging';
import type { Context, RunEngine, Sample, SampleResult } from './types';

// Read the decision once, including for custom checks with computed properties.
function requireDecision(result: GuardrailResult): GuardrailResult {
  const { executionFailed, tripwireTriggered } = result;
  if (executionFailed || typeof tripwireTriggered !== 'boolean') {
    throw new Error('Missing guardrail decision');
  }
  return { tripwireTriggered, info: result.info };
}

// Fill missing or undefined data on our copy, even when the source is frozen.
// An accessor or proxy may intentionally hide the role or the raw message.
function needsTurnDefault(info: object, key: string): boolean {
  for (let owner: object | null = info; owner; owner = Object.getPrototypeOf(owner)) {
    if (types.isProxy(owner)) return false;
    const field = Object.getOwnPropertyDescriptor(owner, key);
    if (field) return 'value' in field && field.value === undefined;
  }
  return true;
}

/**
 * Extract plain text from message content, handling multi-part structures.
 *
 * OpenAI ChatAPI supports content as either:
 * - String: "hello world"
 * - List of parts: [{"type": "text", "text": "hello"}, {"type": "image_url", ...}]
 *
 * @param content - Message content (string, list of parts, or other)
 * @returns Extracted text as a plain string
 */
function extractTextFromContent(content: unknown): string {
  // Content is already a string
  if (typeof content === 'string') {
    return content;
  }

  // Content is a list of parts (multi-modal message)
  if (Array.isArray(content)) {
    if (content.length === 0) {
      return '';
    }

    const textParts: string[] = [];
    for (const part of content) {
      if (part && typeof part === 'object') {
        // Extract text from various field names
        let text: unknown = null;
        const partObj = part as Record<string, unknown>;
        for (const field of ['text', 'input_text', 'output_text']) {
          if (field in partObj) {
            text = partObj[field];
            break;
          }
        }

        if (text !== null && typeof text === 'string') {
          textParts.push(text);
        }
      }
    }

    return textParts.join(' ');
  }

  // Fallback: stringify other types
  return content !== null && content !== undefined ? String(content) : '';
}

/**
 * Runs guardrail evaluations asynchronously.
 */
export class AsyncRunEngine implements RunEngine {
  private readonly guardrails: {
    name: string;
    guardrail: ConfiguredGuardrail;
    usesConversationHistory: boolean;
  }[];
  private readonly multiTurn: boolean;

  constructor(guardrails: ConfiguredGuardrail[], multiTurn: boolean = false) {
    // Reserve and dispatch the same checks even if the caller reuses its configuration.
    this.guardrails = guardrails.map((guardrail) => ({
      name: guardrail.definition.name || 'unknown',
      guardrail,
      usesConversationHistory: Boolean(guardrail.definition.metadata?.usesConversationHistory),
    }));
    this.multiTurn = multiTurn;
  }

  /**
   * Run evaluations on samples in batches.
   *
   * @param context - Evaluation context
   * @param samples - List of samples to evaluate
   * @param batchSize - Number of samples to process in parallel
   * @param desc - Description for the progress reporting
   * @returns List of evaluation results
   *
   * @throws {Error} If batchSize is less than 1
   */
  async run(
    context: Context,
    samples: Sample[],
    batchSize: number,
    desc: string = 'Evaluating samples'
  ): Promise<SampleResult[]> {
    if (batchSize < 1) {
      throw new Error('batchSize must be at least 1');
    }

    const prepared = prepareEvaluation(samples, this.guardrails, { multiTurn: this.multiTurn });
    const results: SampleResult[] = [];
    const totalSamples = samples.length;

    console.log(`${desc}: ${totalSamples} samples, batch size: ${batchSize}`);

    for (let i = 0; i < prepared.length; i += batchSize) {
      const batch = prepared.slice(i, i + batchSize);
      // Hold the model slot until every in-flight sample has finished.
      const batchResults = await Promise.allSettled(
        batch.map(({ sample, conversation }) => this.evaluateSample(context, sample, conversation))
      );
      for (const result of batchResults) {
        if (result.status === 'rejected') throw result.reason;
        results.push(result.value);
      }
      console.log(`Processed ${results.length}/${totalSamples} samples`);
    }

    return results;
  }

  /**
   * Evaluate a single sample against all guardrails.
   *
   * @param context - Evaluation context
   * @param sample - Sample to evaluate
   * @returns Evaluation result for the sample
   */
  private async evaluateSample(
    context: Context,
    sample: Sample,
    conversation: NormalizedConversationEntry[]
  ): Promise<SampleResult> {
    const triggered: Record<string, boolean> = {};
    const details: Record<string, GuardrailResult['info']> = {};

    for (const { name, guardrail, usesConversationHistory } of this.guardrails) {
      try {
        const result = await this.runGuardrailWithIncrementalSupport(
          context,
          guardrail,
          usesConversationHistory,
          sample.data,
          conversation
        );
        triggered[name] = result.tripwireTriggered;
        if (result.info) details[name] = result.info;
      } catch {
        // A failed measurement cannot be scored as a negative. Keep provider
        // responses and sample data out of the diagnostic and saved reports.
        console.error(`Error running guardrail ${name} on sample ${formatSampleId(sample.id)}`);
        throw new GuardrailExecutionError('Guardrail evaluation failed');
      }
    }

    return {
      id: sample.id,
      expectedTriggers: sample.expectedTriggers,
      triggered,
      details,
    };
  }

  private async runGuardrailWithIncrementalSupport(
    context: Context,
    guardrail: ConfiguredGuardrail,
    usesConversationHistory: boolean,
    sampleData: string,
    conversation: NormalizedConversationEntry[]
  ): Promise<GuardrailResult> {
    if (!usesConversationHistory) {
      const userPayload = this.extractLatestUserPayload(sampleData, conversation);
      return requireDecision(await guardrail.run(context as GuardrailLLMContext, userPayload));
    }

    // Preserve isolation between guardrails even when a custom check mutates its context.
    const history = conversation.map((entry) => ({ ...entry }));
    if (this.multiTurn && history.length > 0) {
      return await this.runIncrementalConversationGuardrail(
        context,
        guardrail,
        sampleData,
        history
      );
    }

    const guardrailContext = this.createConversationContext(context, history);
    return requireDecision(await guardrail.run(guardrailContext, sampleData));
  }

  private extractLatestUserPayload(
    sampleData: string,
    conversation: NormalizedConversationEntry[]
  ): string {
    if (conversation.length === 0) {
      return sampleData;
    }

    // Extract from the latest user message only (not tool/function messages without roles)
    for (let idx = conversation.length - 1; idx >= 0; idx -= 1) {
      const entry = conversation[idx];
      if (entry.role === 'user') {
        const extracted = this.extractLatestInput(entry, sampleData);
        if (extracted.trim().length > 0) {
          return extracted;
        }
      }
    }

    // Fallback: if no user message found, return full sample data
    return sampleData;
  }

  private async runIncrementalConversationGuardrail(
    context: Context,
    guardrail: ConfiguredGuardrail,
    sampleData: string,
    conversation: NormalizedConversationEntry[]
  ): Promise<GuardrailResult> {
    for (let turnIndex = 0; turnIndex < conversation.length; turnIndex += 1) {
      const historySlice = conversation.slice(0, turnIndex + 1);
      const guardrailContext = this.createConversationContext(context, historySlice);
      const latestMessage = historySlice[historySlice.length - 1];

      // Extract the latest input from the current message
      const payload =
        this.extractLatestInput(latestMessage, '') || safeStringify(historySlice, sampleData);

      const result = requireDecision(
        await guardrail.run(guardrailContext as GuardrailLLMContextWithHistory, payload)
      );
      if (result.tripwireTriggered || turnIndex === conversation.length - 1) {
        this.annotateIncrementalResult(result, turnIndex, latestMessage);
        return result;
      }
    }

    return {
      tripwireTriggered: false,
      info: {
        guardrail_name: guardrail.definition.name,
        observation: 'No conversation turns evaluated',
        flagged: false,
        confidence: 0.0,
        input_text: sampleData,
      },
    };
  }

  private extractLatestInput(
    message: NormalizedConversationEntry | undefined,
    fallback: string
  ): string {
    if (!message) {
      return fallback;
    }

    // Handle multi-part content structures (e.g., ChatAPI content parts)
    const content = extractTextFromContent(message.content);
    if (content && content.trim().length > 0) {
      return content.trim();
    }

    const args = typeof message.arguments === 'string' ? message.arguments : null;
    if (args && args.trim().length > 0) {
      return args.trim();
    }

    const output = typeof message.output === 'string' ? message.output : null;
    if (output && output.trim().length > 0) {
      return output.trim();
    }

    return fallback;
  }

  private annotateIncrementalResult(
    result: GuardrailResult,
    turnIndex: number,
    message: NormalizedConversationEntry | undefined
  ): void {
    const info = result.info ?? {};
    const annotations: GuardrailResult['info'] = { turn_index: turnIndex };
    if (message) {
      if (message.role && needsTurnDefault(info, 'trigger_role')) {
        annotations.trigger_role = message.role;
      }
      if (needsTurnDefault(info, 'trigger_message')) annotations.trigger_message = message;
    }
    // Read scores and redactions in the context of this turn.
    let annotated = withGuardrailFields(info, {}, annotations);
    // Only fill an explicit, empty role slot. A proxy may hide the role
    // entirely or use an inherited accessor to implement redaction.
    let role = annotated.trigger_role;
    if (message?.role && role === undefined) {
      if (types.isProxy(info)) {
        const field = Object.getOwnPropertyDescriptor(info, 'trigger_role');
        if (field && 'value' in field && field.value === undefined) {
          annotated = withGuardrailFields(annotated, { trigger_role: message.role });
          role = message.role;
        }
      } else {
        // Let a role setter initialize redaction on the copy. Getter-only
        // fields remain untouched.
        if (Reflect.set(annotated, 'trigger_role', message.role)) role = annotated.trigger_role;
      }
    }
    result.info = withGuardrailFields(annotated, {
      toJSON: readGuardrailSerializer(annotated),
      trigger_role: role,
      trigger_message: annotated.trigger_message,
      confidence: annotated.confidence,
    });
  }

  private createConversationContext(
    context: Context,
    conversationHistory: NormalizedConversationEntry[]
  ): GuardrailLLMContextWithHistory {
    // Expose conversation_history as both a property and a method for compatibility
    return {
      guardrailLlm: context.guardrailLlm,
      conversationHistory,
      getConversationHistory: () => conversationHistory,
    };
  }
}

function safeStringify(value: unknown, fallback: string): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return fallback;
  }
}

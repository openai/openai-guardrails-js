import type { GuardrailSpecMetadata } from '../../spec';
import { normalizeConversation, parseConversationInput } from '../../utils/conversation';
import type { Sample } from './types';

export const MAX_DATASET_BYTES = 16 * 1024 * 1024;
export const MAX_RECORD_BYTES = 256 * 1024;
export const MAX_SAMPLES = 10_000;
const MAX_DEPTH = 32;
const MAX_TURNS = 128;
const MAX_INVOCATIONS = 10_000;
const MAX_WORK_BYTES = 64 * 1024 * 1024;

// Bound recursion before passing parsed values to conversation normalization or reporting.
export function checkJsonDepth(value: unknown, depth = 0): void {
  if (!value || typeof value !== 'object') return;
  if (depth >= MAX_DEPTH) throw new Error(`JSON nesting exceeds ${MAX_DEPTH} levels`);
  for (const child of Object.values(value)) {
    checkJsonDepth(child, depth + 1);
  }
}

export function sampleConversation(data: string) {
  if (Buffer.byteLength(data) > MAX_RECORD_BYTES) {
    throw new Error(`Sample data exceeds ${MAX_RECORD_BYTES} bytes`);
  }

  // parseConversationInput also unwraps JSON-encoded strings. Check the innermost
  // document before that parser recursively searches for conversation keys.
  let decoded: unknown = data;
  while (typeof decoded === 'string') {
    try {
      decoded = JSON.parse(decoded.trim());
    } catch {
      break; // Plain text is a valid sample.
    }
  }
  checkJsonDepth(decoded);

  const conversation = normalizeConversation(parseConversationInput(data));
  if (conversation.length > MAX_TURNS) {
    throw new Error(`Conversation exceeds ${MAX_TURNS} normalized turns`);
  }
  return conversation;
}

export function snapshotLabels(value: unknown): Record<string, boolean> {
  const invalid = 'Missing or invalid expectedTriggers/expected_triggers field';
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid);
  const prototype = Object.getPrototypeOf(value);
  // A plain label map can come from a different JavaScript realm.
  if (
    prototype !== null &&
    (Object.getPrototypeOf(prototype) !== null ||
      !Object.getOwnPropertyDescriptor(prototype, 'isPrototypeOf'))
  )
    throw new Error(invalid);
  const labels = { ...value };
  if (Object.values(labels).some((label) => typeof label !== 'boolean')) throw new Error(invalid);
  return labels;
}

/** Reserve the entire run before scheduling a batch, model, stage, or latency test. */
export function prepareEvaluation(
  samples: Sample[],
  guardrails: (GuardrailSpecMetadata | undefined)[],
  { multiTurn = false, models = 1, latencyIterations = 0 } = {}
) {
  if (samples.length > MAX_SAMPLES) {
    throw new Error(`Dataset exceeds ${MAX_SAMPLES} samples`);
  }

  const incremental = multiTurn ? guardrails.filter((g) => g?.usesConversationHistory).length : 0;
  let calls = 0;
  let bytes = 0;
  return samples.map(({ id, data, expectedTriggers }, index) => {
    const sample = { id, data, expectedTriggers: snapshotLabels(expectedTriggers) };
    const conversation = sampleConversation(data);
    // Empty histories still run once. Latency tests always run in single-pass mode.
    const turnCalls = incremental * Math.max(1, conversation.length);
    const singleCalls =
      guardrails.length - incremental + (index < latencyIterations ? guardrails.length : 0);
    const sampleCalls = (singleCalls + turnCalls) * models;
    calls += sampleCalls;
    if (calls > MAX_INVOCATIONS) {
      throw new Error(`Evaluation exceeds ${MAX_INVOCATIONS} guardrail invocations`);
    }

    // The full history bounds every prefix. Incremental checks may receive it
    // twice, as context and as the fallback payload for a turn without text.
    const historyBytes = Buffer.byteLength(JSON.stringify(conversation, null, 2));
    // Even an engine with no checks still prepares the sample once.
    bytes +=
      Math.max(1, sampleCalls) * (Buffer.byteLength(JSON.stringify(sample)) + historyBytes) +
      turnCalls * models * historyBytes;
    if (bytes > MAX_WORK_BYTES) {
      throw new Error(`Evaluation exceeds ${MAX_WORK_BYTES} bytes of serialized work`);
    }
    return { sample, conversation };
  });
}

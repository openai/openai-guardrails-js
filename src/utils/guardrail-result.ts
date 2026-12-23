import { types } from 'node:util';
import type { GuardrailResult } from '../types';

/** Read each field's decision before the same check runs again. */
export function snapshotStageResult(
  source: GuardrailResult,
  stage: GuardrailResult['info']
): GuardrailResult {
  if (!source || typeof source !== 'object') {
    throw new TypeError('Invalid guardrail result');
  }
  // Keep masking fields stable and checked_text writable on the SDK's copy.
  const info = source.info ?? {};
  const result = withGuardrailFields(source, {
    info: withGuardrailFields(
      info,
      { checked_text: info.checked_text, detected_entities: info.detected_entities },
      stage
    ),
  });

  // Read status and decision independently. A faulty getter must not discard
  // a known failure or tripwire, or expose private diagnostics in the logs.
  let executionFailed: boolean | undefined;
  let originalException: Error | undefined;
  try {
    executionFailed = result.executionFailed;
    if (executionFailed) originalException = result.originalException;
  } catch (error) {
    executionFailed = true;
    originalException = error instanceof Error ? error : new Error('Guardrail status unavailable');
  }
  let tripwireTriggered = false;
  try {
    tripwireTriggered = result.tripwireTriggered;
  } catch (error) {
    executionFailed = true;
    originalException ??=
      error instanceof Error ? error : new Error('Guardrail decision unavailable');
  }
  return withGuardrailFields(result, {
    tripwireTriggered,
    executionFailed,
    ...(executionFailed && { originalException }),
  });
}

/**
 * Snapshot fields read from a custom result, keeping their visibility and
 * the prototype used for serialization. Like any shallow copy, this requires
 * methods that depend on private instance state to be bound.
 */
export function withGuardrailFields<T extends object>(
  source: T,
  values: Record<string, unknown>,
  annotations: Record<string, unknown> = {}
): T {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(source);

  // Preserve the visibility of check-owned fields. Only newly added SDK
  // annotations should be enumerable by default.
  const fields = { ...annotations, ...values };
  for (const [key, value] of Object.entries(fields)) {
    const supplied = key in values;
    if (supplied && value === undefined && !(key in source)) continue;
    descriptors[key] = {
      value,
      enumerable: descriptors[key]?.enumerable ?? !supplied,
      configurable: true,
      writable: true,
    };
  }
  const copy = Object.create(Object.getPrototypeOf(source), descriptors) as T;
  if (!types.isProxy(source)) return copy;

  // A proxy can redact diagnostics or supply toJSON through its get trap.
  // Keep those reads lazy, but always use our own snapshot for SDK fields.
  const keys = new Set<PropertyKey>(Object.keys(fields));
  return new Proxy(copy, {
    get(target, key, receiver) {
      return keys.has(key)
        ? Reflect.get(target, key, receiver)
        : Reflect.get(source, key, receiver);
    },
  });
}

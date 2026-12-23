import { types } from 'node:util';
import type { GuardrailResult } from '../types';

// Failed checks hide recovered masks from JSON. Preserve only the original
// field visibility for mask ordering, without retaining the source record.
const recoveredMaskKeys = new WeakMap<object, string[]>();

export function isExplicitMask(info: object, key: 'detected_entities' | 'checked_text'): boolean {
  return (
    recoveredMaskKeys.get(info)?.includes(key) ??
    Object.getOwnPropertyDescriptor(info, key)?.enumerable === true
  );
}

// Select the serializer now, but only invoke it when the caller serializes
// the result. Never fall back to raw data if a custom selector fails.
export function readGuardrailSerializer(source: object): unknown {
  try {
    return Reflect.get(source, 'toJSON');
  } catch {
    return () => undefined;
  }
}

/** Read each field's decision before the same check runs again. */
export function snapshotStageResult(
  source: GuardrailResult,
  stage: GuardrailResult['info']
): GuardrailResult {
  if (!source || typeof source !== 'object') {
    throw new TypeError('Invalid guardrail result');
  }
  // Preserve the old spread's one-time reads, plus preflight masks exposed
  // by a prototype. Never let a diagnostic erase a field's decision.
  const info = source.info ?? {};
  const visible = Object.keys(info);
  const keys = new Set(visible);
  if (stage.stage_name === 'pre_flight') {
    keys.add('checked_text');
    keys.add('detected_entities');
  }
  const values: Record<string, unknown> = Object.create(null);
  if (!keys.has('toJSON')) values.toJSON = readGuardrailSerializer(info);
  if (!keys.has('token_usage')) {
    // Capture optional inherited usage once. Unavailable hidden diagnostics
    // were omitted by the old spread and must not turn a check into a failure.
    try {
      values.token_usage = info.token_usage;
    } catch {
      values.token_usage = undefined;
    }
  }
  let metadataFailure: Error | undefined;
  for (const key of keys) {
    try {
      const value = info[key];
      if (!(key in stage)) values[key] = value;
    } catch (error) {
      metadataFailure ??=
        error instanceof Error ? error : new Error('Guardrail metadata unavailable');
      if (key === 'toJSON') values[key] = () => undefined;
      else if (!(key in stage)) values[key] = key === 'detected_entities' ? {} : undefined;
    }
  }
  const result = withGuardrailFields(source, { info: withGuardrailFields(info, values, stage) });

  // Read status and decision independently. A faulty getter must not discard
  // a known failure or tripwire, or expose private diagnostics in the logs.
  let executionFailed: boolean | undefined;
  let originalException: Error | undefined;
  let suppliedException = false;
  try {
    executionFailed = result.executionFailed;
    if (executionFailed) {
      originalException = result.originalException;
      suppliedException = originalException != null;
    }
  } catch (error) {
    originalException = error instanceof Error ? error : new Error('Guardrail status unavailable');
  }
  let tripwireTriggered = false;
  try {
    tripwireTriggered = result.tripwireTriggered;
  } catch (error) {
    originalException ??=
      error instanceof Error ? error : new Error('Guardrail decision unavailable');
  }
  if (!executionFailed) originalException ??= metadataFailure;
  // Report SDK-generated failures even when the original check supplied no
  // status. Preserve the visibility of a check's own status and diagnostics.
  const reportFailure = !executionFailed && originalException !== undefined;
  // If another diagnostic failed, still mask successfully detected text
  // in reporting mode. Keep those inputs out of serialized failures.
  if (metadataFailure && stage.stage_name === 'pre_flight') {
    stage = withGuardrailFields(stage, {
      detected_entities: values.detected_entities,
      checked_text: values.checked_text,
    });
    recoveredMaskKeys.set(stage, visible);
  }
  const snapshot = withGuardrailFields(
    result,
    {
      tripwireTriggered,
      toJSON: readGuardrailSerializer(result),
      ...(metadataFailure && { info: stage }),
      ...(!reportFailure && { executionFailed }),
      ...((executionFailed || reportFailure) && { originalException }),
    },
    reportFailure ? { executionFailed: true } : {}
  );
  if (originalException && !suppliedException) {
    Object.defineProperty(snapshot, 'originalException', { enumerable: false });
  }
  return snapshot;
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
  const proxy = types.isProxy(source);
  let descriptors: PropertyDescriptorMap;
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(source);
    descriptors = Object.getOwnPropertyDescriptors(source);
  } catch (error) {
    // A proxy may expose a decision but refuse to enumerate diagnostics.
    // Keep only our fields and delegate other reads to its public interface.
    if (!proxy) throw error;
    prototype = null;
    descriptors = Object.create(null);
  }

  // Preserve the visibility of check-owned fields. Only newly added SDK
  // annotations should be enumerable by default.
  const fields = { ...annotations, ...values };
  for (const [key, value] of Object.entries(fields)) {
    const supplied = key in values;
    // Shadow even an undefined inherited getter. A proxy's get trap below
    // handles missing fields without probing its target for hidden keys.
    if (supplied && value === undefined && !descriptors[key] && (proxy || !(key in source))) {
      continue;
    }
    descriptors[key] = {
      value,
      enumerable: descriptors[key]?.enumerable ?? !supplied,
      configurable: true,
      writable: true,
    };
  }
  const copy = Object.create(prototype, descriptors) as T;
  if (!proxy) return copy;

  // A proxy can redact diagnostics or supply toJSON through its get trap.
  // Keep those reads lazy, but always use our own snapshot for SDK fields.
  const keys = new Set<PropertyKey>(Object.keys(fields));
  return new Proxy(copy, {
    get(target, key, receiver) {
      return keys.has(key)
        ? Object.getOwnPropertyDescriptor(target, key)?.value
        : Reflect.get(source, key, receiver);
    },
  });
}

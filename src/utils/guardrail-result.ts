import { types } from 'node:util';
import type { GuardrailResult } from '../types';

// Only SDK snapshots distinguish newly supported masks from those the old
// stage assignment applied. Direct callers have always supplied masks as-is.
const explicitMasks = new WeakMap<object, string[]>();

export function isExplicitMask(info: object, key: 'detected_entities' | 'checked_text'): boolean {
  return explicitMasks.get(info)?.includes(key) ?? true;
}

// A frozen result or a getter-only info field used to reject the stage
// assignment. Its masks should never displace a working check's redaction.
function acceptsStageInfo(source: GuardrailResult): boolean {
  for (let owner: object | null = source; owner; owner = Object.getPrototypeOf(owner)) {
    if (types.isProxy(owner)) {
      try {
        const field = Object.getOwnPropertyDescriptor(owner, 'info');
        return !field || ('value' in field ? !!field.writable : !!field.set);
      } catch {
        return true;
      }
    }
    const field = Object.getOwnPropertyDescriptor(owner, 'info');
    if (!field) continue;
    if (!('value' in field)) return field.set !== undefined;
    return !!field.writable && (owner === source || Object.isExtensible(source));
  }
  return Object.isExtensible(source);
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
  let visibleReadFailed = false;
  for (const key of keys) {
    try {
      const value = info[key];
      if (!(key in stage)) values[key] = value;
    } catch (error) {
      if (visible.includes(key)) visibleReadFailed = true;
      metadataFailure ??=
        error instanceof Error ? error : new Error('Guardrail metadata unavailable');
      if (key === 'toJSON') values[key] = () => undefined;
      else if (!(key in stage)) values[key] = key === 'detected_entities' ? {} : undefined;
    }
  }
  const result = withGuardrailAnnotation(
    source,
    'info',
    withGuardrailFields(info, values, stage),
    info
  );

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
  let decisionReadFailed = false;
  try {
    tripwireTriggered = result.tripwireTriggered;
  } catch (error) {
    decisionReadFailed = true;
    if (!executionFailed) {
      originalException ??=
        error instanceof Error ? error : new Error('Guardrail decision unavailable');
    }
  }
  if (!executionFailed) originalException ??= metadataFailure;
  // Report SDK-generated failures even when the original check supplied no
  // status. Preserve the visibility of a check's own status and diagnostics.
  const reportFailure = !executionFailed && originalException !== undefined;
  // If another diagnostic failed, still mask successfully detected text
  // in reporting mode. Keep those inputs out of serialized failures.
  const sanitize = !!metadataFailure || decisionReadFailed;
  if (sanitize && stage.stage_name === 'pre_flight') {
    stage = withGuardrailFields(stage, {
      detected_entities: values.detected_entities,
      checked_text: values.checked_text,
    });
  }
  // A check's serializer can depend on an unreadable decision or metadata.
  // Return just the SDK's failure fields in that case, keeping the cause private.
  const snapshot: GuardrailResult = sanitize
    ? { tripwireTriggered, executionFailed: true, info: stage }
    : withGuardrailFields(
        result,
        {
          tripwireTriggered,
          toJSON: readGuardrailSerializer(result),
          ...(!reportFailure && { executionFailed }),
          originalException,
        },
        reportFailure ? { executionFailed: true } : {}
      );
  if (originalException && (sanitize || !suppliedException)) {
    Object.defineProperty(snapshot, 'originalException', {
      value: originalException,
      enumerable: false,
    });
  }
  if (stage.stage_name === 'pre_flight') {
    const masks =
      visibleReadFailed || !acceptsStageInfo(source)
        ? []
        : visible.filter((key) => key === 'detected_entities' || key === 'checked_text');
    explicitMasks.set(snapshot.info, masks);
  }
  return snapshot;
}

/** Apply SDK annotations in order. A setter can initialize other fields
 * used by decisions and redactions, so run it on a separate receiver. */
export function withGuardrailAnnotation<T extends object>(
  source: T,
  key: 'info' | 'turn_index' | 'trigger_role' | 'trigger_message',
  value: unknown,
  originalInfo?: object
): T {
  const optional = key === 'trigger_role' || key === 'trigger_message';
  for (let owner: object | null = source; owner; owner = Object.getPrototypeOf(owner)) {
    if (types.isProxy(owner)) {
      // Do not inject a raw message or an undeclared role into a proxy.
      if (key === 'trigger_message') return source;
      if (key === 'trigger_role') {
        const slot = Object.getOwnPropertyDescriptor(owner, key);
        if (!slot || !('value' in slot) || slot.value !== undefined) return source;
      }
      break;
    }
    const field = Object.getOwnPropertyDescriptor(owner, key);
    if (!field) continue;
    if (field.set) {
      // A setter can update backing fields on an otherwise frozen record.
      // Keep their visibility while allowing assignment on our receiver.
      const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(source);
      for (const property of Reflect.ownKeys(descriptors)) {
        const descriptor = descriptors[property];
        if ('value' in descriptor) {
          descriptor.writable = true;
          // A setter may merge into the object returned by its getter.
          if (originalInfo && descriptor.value === originalInfo) descriptor.value = value;
        }
      }
      const copy = Object.create(Object.getPrototypeOf(source), descriptors) as T;
      field.set.call(copy, value);
      return copy;
    }
    if (optional && !('value' in field)) return source;
    break;
  }
  return key === 'info'
    ? withGuardrailFields(source, { info: value })
    : withGuardrailFields(source, {}, { [key]: value });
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

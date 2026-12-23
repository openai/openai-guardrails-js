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
function readGuardrailSerializer(source: object): unknown {
  try {
    return Reflect.get(source, 'toJSON');
  } catch {
    return () => undefined;
  }
}

// Capture the rest of the record on the annotated receiver. Otherwise a
// serializer can pair a retained decision with text from a later call.
export function snapshotGuardrailFields<T extends object>(
  source: T,
  fields: Record<PropertyKey, unknown>
): T {
  const values: Record<PropertyKey, unknown> = Object.assign(Object.create(null), fields);
  values.toJSON = readGuardrailSerializer(source);
  try {
    for (const key of Reflect.ownKeys(source)) {
      if (key in values) continue;
      try {
        values[key] = Reflect.get(source, key);
      } catch {
        // An unreadable diagnostic must neither erase the decision nor
        // allow a serializer to run without its redaction context.
        values[key] = undefined;
        values.toJSON = () => undefined;
      }
    }
  } catch {
    values.toJSON = () => undefined;
  }
  return withGuardrailFields(source, values);
}

// Setters and serializers may read the same metadata through a second name.
// A setter must still see a difference between its old value and the new one.
function detachInfoAliases(
  source: GuardrailResult,
  info: GuardrailResult['info'],
  values: Record<PropertyKey, unknown>
): GuardrailResult {
  const aliases: Record<PropertyKey, unknown> = Object.create(null);
  let previous: GuardrailResult['info'] | undefined;
  try {
    const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(source);
    for (const key of Reflect.ownKeys(fields)) {
      if (key !== 'info' && fields[key].value === info && Reflect.get(source, key) === info) {
        previous ??= withGuardrailFields(info, values);
        aliases[key] = previous;
      }
    }
  } catch {
    // A proxy can deny enumeration without hiding the tripwire.
    return source;
  }
  return previous ? withGuardrailFields(source, aliases) : source;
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
  // Object spread includes enumerable symbols, which serializers can use
  // to decide what to redact.
  const visible = Reflect.ownKeys(info).filter(
    (key) => Object.getOwnPropertyDescriptor(info, key)?.enumerable
  );
  const keys = new Set(visible);
  if (stage.stage_name === 'pre_flight') {
    keys.add('checked_text');
    keys.add('detected_entities');
  }
  const values: Record<PropertyKey, unknown> = Object.create(null);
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
      values[key] = Reflect.get(info, key);
    } catch (error) {
      if (visible.includes(key)) visibleReadFailed = true;
      metadataFailure ??=
        error instanceof Error ? error : new Error('Guardrail metadata unavailable');
      if (key === 'toJSON') values[key] = () => undefined;
      else values[key] = key === 'detected_entities' ? {} : undefined;
    }
  }
  const annotatedInfo = withGuardrailFields(info, values, stage);
  const result = withGuardrailAnnotation(
    detachInfoAliases(source, info, values),
    'info',
    annotatedInfo
  );

  // Read status and decision independently. A faulty getter must not discard
  // a known failure or tripwire, or expose private diagnostics in the logs.
  let executionFailed: boolean | undefined;
  let originalException: Error | undefined;
  let sanitize = !!metadataFailure;
  try {
    executionFailed = result.executionFailed;
    if (executionFailed) originalException = result.originalException;
  } catch (error) {
    sanitize = true;
    originalException = error instanceof Error ? error : new Error('Guardrail status unavailable');
  }
  let tripwireTriggered = false;
  try {
    tripwireTriggered = result.tripwireTriggered;
  } catch (error) {
    sanitize = true;
    if (!executionFailed) {
      originalException ??=
        error instanceof Error ? error : new Error('Guardrail decision unavailable');
    }
  }
  if (!executionFailed) originalException ??= metadataFailure;
  // A custom setter can produce its own metadata, including a replacement
  // redaction. Use that record for both masking and serialization.
  let effective = annotatedInfo;
  try {
    const assigned = result.info;
    if (assigned && assigned !== annotatedInfo) {
      effective = snapshotGuardrailFields(assigned, {});
    }
  } catch (error) {
    sanitize = true;
    originalException ??=
      error instanceof Error ? error : new Error('Guardrail metadata unavailable');
  }
  // If another diagnostic failed, still mask successfully detected text
  // in reporting mode. Keep those inputs out of serialized failures.
  if (sanitize && stage.stage_name === 'pre_flight') {
    stage = withGuardrailFields(stage, {
      detected_entities: effective.detected_entities,
      checked_text: effective.checked_text,
    });
  }
  // A check's serializer can depend on an unreadable decision or metadata.
  // Return just the SDK's failure fields in that case, keeping the cause private.
  const snapshot: GuardrailResult = sanitize
    ? { tripwireTriggered, executionFailed: true, info: stage }
    : snapshotGuardrailFields(result, {
        tripwireTriggered,
        info: effective,
        executionFailed,
        originalException,
      });
  if (originalException && sanitize) {
    Object.defineProperty(snapshot, 'originalException', {
      value: originalException,
      enumerable: false,
    });
  }
  if (stage.stage_name === 'pre_flight') {
    const masks =
      visibleReadFailed || !acceptsStageInfo(source)
        ? []
        : ['detected_entities', 'checked_text'].filter((key) =>
            Object.prototype.propertyIsEnumerable.call(effective, key)
          );
    explicitMasks.set(snapshot.info, masks);
  }
  return snapshot;
}

/** Apply SDK annotations in order. A setter can initialize other fields
 * used by decisions and redactions, so run it on a separate receiver. */
export function withGuardrailAnnotation<T extends object>(
  source: T,
  key: 'info' | 'turn_index' | 'trigger_role' | 'trigger_message',
  value: unknown
): T {
  const optional = key === 'trigger_role' || key === 'trigger_message';
  for (let owner: object | null = source; owner; owner = Object.getPrototypeOf(owner)) {
    if (types.isProxy(owner) && key !== 'info') {
      // Do not inject a raw message or an undeclared role into a proxy.
      if (key === 'trigger_message') return source;
      if (key === 'trigger_role') {
        const slot = Object.getOwnPropertyDescriptor(owner, key);
        if (!slot || !('value' in slot) || slot.value !== undefined) return source;
      }
      break;
    }
    let field: PropertyDescriptor | undefined;
    try {
      field = Object.getOwnPropertyDescriptor(owner, key);
    } catch (error) {
      if (!types.isProxy(owner)) throw error;
      break;
    }
    if (!field && types.isProxy(owner)) break;
    if (!field) continue;
    if (field.set) {
      // A setter can update backing fields on an otherwise frozen record.
      // Keep their visibility while allowing assignment on our receiver.
      const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(source);
      for (const property of Reflect.ownKeys(descriptors)) {
        const descriptor = descriptors[property];
        if ('value' in descriptor) {
          if (types.isProxy(source)) descriptor.value = Reflect.get(source, property);
          descriptor.writable = true;
        }
      }
      const copy = Object.create(Object.getPrototypeOf(source), descriptors) as T;
      field.set.call(copy, value);
      if (types.isProxy(source)) {
        return withGuardrailFields(copy, { toJSON: readGuardrailSerializer(source) });
      }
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
function withGuardrailFields<T extends object>(
  source: T,
  values: Record<PropertyKey, unknown>,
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
  const fields: Record<PropertyKey, unknown> = { ...values, ...annotations };
  const keys = Reflect.ownKeys(fields);
  for (const key of keys) {
    const value = fields[key];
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
  const captured = new Set<PropertyKey>(keys);
  return new Proxy(copy, {
    get(target, key, receiver) {
      return captured.has(key)
        ? Object.getOwnPropertyDescriptor(target, key)?.value
        : Reflect.get(source, key, receiver);
    },
  });
}

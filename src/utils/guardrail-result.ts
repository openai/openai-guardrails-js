import { types } from 'node:util';
import type { GuardrailResult } from '../types';

// Only SDK snapshots distinguish newly supported masks from those the old
// stage assignment applied. Direct callers have always supplied masks as-is.
const explicitMasks = new WeakMap<object, string[]>();

// Keep the distinction between a negative and an unreadable decision through
// deferred enforcement (including streams) without adding fields to results.
const unavailableDecisions = new WeakSet<GuardrailResult>();

export function isDecisionUnavailable(result: GuardrailResult): boolean {
  return unavailableDecisions.has(result);
}

export function isExplicitMask(info: object, key: 'detected_entities' | 'checked_text'): boolean {
  return explicitMasks.get(info)?.includes(key) ?? true;
}

// Checks see trimmed message text. Restore its exact boundaries on the
// candidate replacement before matching literals against the full content.
export function maskForMessage(
  result: GuardrailResult,
  text: string,
  content: string
): GuardrailResult {
  if (content === text || typeof result.info?.checked_text !== 'string') return result;
  const replacement = result.info.checked_text;
  const info = withGuardrailFields(result.info, {
    checked_text: content.replace(text, () => replacement),
  });
  const keys = explicitMasks.get(result.info);
  if (keys) explicitMasks.set(info, keys);
  return withGuardrailFields(result, { info });
}

// A forwarding proxy can expose a class setter on its prototype. A proxy
// that denies reflection can still provide a readable decision.
function* recordOwners(source: object): Generator<object> {
  const seen = new Set<object>();
  let owner: object | null = source;
  while (owner && owner !== Object.prototype && !seen.has(owner)) {
    seen.add(owner);
    yield owner;
    try {
      owner = Object.getPrototypeOf(owner);
    } catch {
      return;
    }
  }
}

// A frozen result or a getter-only info field used to reject the stage
// assignment. Its masks should never displace a working check's redaction.
function stageInfoMode(source: GuardrailResult): 'setter' | 'readonly' | 'writable' {
  for (const owner of recordOwners(source)) {
    let field: PropertyDescriptor | undefined;
    try {
      field = Object.getOwnPropertyDescriptor(owner, 'info');
    } catch {
      return 'writable';
    }
    if (!field) continue;
    if (!('value' in field)) return field.set ? 'setter' : 'readonly';
    return field.writable && (owner === source || Object.isExtensible(source))
      ? 'writable'
      : 'readonly';
  }
  return types.isProxy(source) || Object.isExtensible(source) ? 'writable' : 'readonly';
}

// Select the serializer now, but only invoke it when the caller serializes
// the result. Never fall back to raw data if a custom selector fails.
function readGuardrailSerializer(source: object, receiver: object): unknown {
  try {
    return Reflect.get(source, 'toJSON', receiver);
  } catch {
    return () => undefined;
  }
}

// Include hidden own fields, symbol keys and computed diagnostics on classes.
// Their visibility in JSON is separate from a serializer's ability to read them.
function diagnosticKeys(source: object): Set<string | symbol> {
  const keys = new Set(Reflect.ownKeys(source));
  for (const owner of recordOwners(source)) {
    if (owner === source) continue;
    if (types.isProxy(owner)) break;
    for (const key of Reflect.ownKeys(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (
        descriptor?.get ||
        (descriptor && 'value' in descriptor && typeof descriptor.value !== 'function')
      )
        keys.add(key);
    }
  }
  if (types.isProxy(source)) {
    for (const key of ['input_text', 'checked_text', 'detected_entities', 'token_usage'])
      keys.add(key);
  }
  keys.add('toJSON');
  return keys;
}

// Snapshot diagnostics on the same receiver as the decision. A serializer
// must not pair a retained decision with text from a later call.
function readGuardrailFields(
  source: object,
  fields: Record<PropertyKey, unknown>,
  onError?: (error: unknown, key?: string | symbol) => void
): Record<PropertyKey, unknown> {
  const values: Record<PropertyKey, unknown> = Object.assign(Object.create(null), fields);
  try {
    for (const key of diagnosticKeys(source)) {
      if (key in values) continue;
      try {
        values[key] = Reflect.get(source, key);
      } catch (error) {
        // An unreadable diagnostic must neither erase the decision nor
        // allow a serializer to run without its redaction context.
        onError?.(error, key);
        values[key] = key === 'detected_entities' ? {} : undefined;
        values.toJSON = () => undefined;
      }
    }
  } catch (error) {
    onError?.(error);
    values.toJSON = () => undefined;
  }
  return values;
}

export function snapshotGuardrailFields<T extends object>(
  source: T,
  fields: Record<PropertyKey, unknown>
): T {
  return withGuardrailFields(source, readGuardrailFields(source, fields));
}

type MetadataCopy = { original: GuardrailResult['info']; copy: GuardrailResult['info'] };

// An info setter can update an existing backing record in place. Keep that
// record's own setters intact until the stage annotation has run.
function detachInfoAliases(
  source: GuardrailResult,
  info: GuardrailResult['info']
): { receiver: GuardrailResult; metadata?: MetadataCopy } {
  const aliases: Record<PropertyKey, unknown> = Object.create(null);
  let previous: GuardrailResult['info'] | undefined;
  try {
    for (const key of diagnosticKeys(source)) {
      if (
        key === 'info' ||
        key === 'tripwireTriggered' ||
        key === 'executionFailed' ||
        key === 'originalException' ||
        key === 'toJSON'
      )
        continue;
      try {
        if (Reflect.get(source, key) !== info) continue;
        previous ??= withGuardrailFields(info, {});
        aliases[key] = previous;
      } catch {
        // The diagnostic may depend on the stage that is about to be set.
      }
    }
  } catch {
    // A proxy can deny enumeration without hiding the tripwire.
    return { receiver: source };
  }
  return previous
    ? {
        receiver: withGuardrailFields(source, aliases),
        metadata: { original: info, copy: previous },
      }
    : { receiver: source };
}

type TurnInfo = GuardrailResult['info'];
type TurnField = 'turn_index' | 'trigger_role' | 'trigger_message';
type SetTurnField = (info: TurnInfo, key: TurnField, value: unknown) => TurnInfo;

// An accessor on a copy may still share a closure or be bound to the
// original instance. Undo paired turn setters on the receiver used to set them.
function callAnnotationSetter(
  field: PropertyDescriptor,
  receiver: object,
  value: unknown,
  restore?: (() => void)[]
) {
  const setter = field.set;
  if (!setter) return;
  const previous = restore && field.get?.call(receiver);
  setter.call(receiver, value);
  if (restore && field.get) restore.push(() => setter.call(receiver, previous));
}

// Computed scores and redactions can reference the original record through
// a closure or private fields. Apply annotations to that same receiver
// synchronously, then restore its fields after capturing the turn.
export function withTurnReceiver(
  source: TurnInfo,
  annotate: (info: TurnInfo, set: SetTurnField) => TurnInfo
): TurnInfo {
  const keys: TurnField[] = ['turn_index', 'trigger_role', 'trigger_message'];
  const fields = new Map<TurnField, PropertyDescriptor>();
  for (const owner of recordOwners(source)) {
    if (types.isProxy(owner)) return annotate(source, withGuardrailAnnotation);
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(owner, key);
      if (field && !fields.has(key)) fields.set(key, field);
    }
  }
  const original = Object.getOwnPropertyDescriptors(source);
  const restore: (() => void)[] = [];
  try {
    return annotate(source, (record, key, value) => {
      if (record !== source) return withGuardrailAnnotation(record, key, value, restore);
      const field = fields.get(key);
      if (field?.set) {
        try {
          callAnnotationSetter(field, source, value, restore);
        } catch (error) {
          // A setter can target a frozen backing field. Use a writable
          // copy in that case, preserving earlier successful annotations.
          if (!(error instanceof TypeError) || Object.isExtensible(source)) throw error;
          return withGuardrailAnnotation(source, key, value, restore);
        }
      } else if (key === 'turn_index' || !field?.get) {
        const slot = original[key]
          ? { value }
          : { value, writable: true, enumerable: true, configurable: true };
        // Sealed records may still have writable fields. Move to a copy
        // only when the original cannot accept the current annotation.
        if (!Reflect.defineProperty(source, key, slot)) {
          return withGuardrailAnnotation(source, key, value, restore);
        }
      }
      return source;
    });
  } finally {
    try {
      for (const reset of restore.reverse()) reset();
    } finally {
      // Setters may also have updated ordinary backing fields.
      for (const key of Reflect.ownKeys(source)) {
        if (!Object.getOwnPropertyDescriptor(original, key)) Reflect.deleteProperty(source, key);
      }
      Object.defineProperties(source, original);
    }
  }
}

// Computed decisions can depend on receiver identity, a closure over the
// original result or private fields. Give the original its current stage.
// This is synchronous and restores the original descriptor even on failure.
function readDecisionField<K extends 'tripwireTriggered' | 'executionFailed' | 'originalException'>(
  source: GuardrailResult,
  annotated: GuardrailResult,
  key: K,
  metadata: MetadataCopy | undefined
): GuardrailResult[K] {
  // The setter can remove a data property that cached a prototype getter.
  // Classify the field after staging so that getter sees the real receiver.
  if (types.isProxy(source) || !(key in annotated)) return annotated[key];
  for (const owner of recordOwners(annotated)) {
    if (types.isProxy(owner)) return annotated[key];
    const property = Object.getOwnPropertyDescriptor(owner, key);
    if (!property) continue;
    if ('value' in property) return annotated[key];
    break;
  }
  const mode = stageInfoMode(source);
  let exposed = false;
  const readWithStage = () => {
    if (mode === 'readonly') return source[key];
    // A setter may store stage metadata in a backing field. Temporarily
    // expose the copied data changes to getters that need the real receiver.
    const restore: (() => void)[] = [];
    function expose(target: object, copy: object) {
      // A setter can invalidate a cached decision by deleting its field.
      // Include the original keys so a deletion is visible during the read.
      const keys =
        mode === 'setter'
          ? new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(copy)])
          : ['info'];
      for (const field of keys) {
        const next = Object.getOwnPropertyDescriptor(copy, field);
        const slot = Object.getOwnPropertyDescriptor(target, field);
        if (!next) {
          if (
            !slot?.configurable ||
            !Object.isExtensible(target) ||
            !Reflect.deleteProperty(target, field)
          ) {
            throw new TypeError('Cannot safely remove a cached guardrail field');
          }
          restore.push(() => Object.defineProperty(target, field, slot));
          continue;
        }
        if (!('value' in next)) {
          if (!slot || 'value' in slot || slot.get !== next.get || slot.set !== next.set) {
            throw new TypeError('Cannot verify a changed guardrail accessor');
          }
          continue;
        }
        // The setter may save another reference to the original metadata.
        // Keep existing aliases intact and expose newly assigned ones.
        const alias = metadata && next.value === metadata.copy;
        const value = alias ? metadata.original : next.value;
        if (alias && Reflect.get(target, field) === value) continue;
        if (slot && 'value' in slot && Object.is(slot.value, value)) continue;
        if (slot ? !slot.writable : !Object.isExtensible(target)) {
          throw new TypeError('Cannot expose staged guardrail metadata');
        }
        Object.defineProperty(
          target,
          field,
          slot ? { value } : { ...next, value, configurable: true }
        );
        restore.push(() => {
          if (slot) Object.defineProperty(target, field, slot);
          else Reflect.deleteProperty(target, field);
        });
      }
    }
    try {
      if (metadata) {
        if (types.isProxy(metadata.original)) throw new TypeError('Cannot stage proxied metadata');
        expose(metadata.original, metadata.copy);
      }
      expose(source, annotated);
      if (mode === 'setter') {
        const assigned = annotated.info;
        const current = source.info;
        if (
          current !== assigned &&
          !(metadata && assigned === metadata.copy && current === metadata.original)
        ) {
          throw new TypeError('Cannot confirm staged guardrail metadata');
        }
      }
      exposed = true;
      return source[key];
    } finally {
      for (const reset of restore.reverse()) reset();
    }
  };
  // A copy can miss an allowlist entry or reject private fields. Prefer
  // the original whenever it sees the setter's actual stage metadata.
  if (mode !== 'readonly') {
    try {
      return readWithStage();
    } catch (error) {
      if (exposed || mode !== 'setter') throw error;
      const positive = annotated[key] || source[key];
      if (!positive) throw error;
      return positive;
    }
  }
  // A read-only result did not previously accept the stage assignment.
  let staged: GuardrailResult[K];
  try {
    staged = annotated[key];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    const value = source[key];
    // An unannotated negative cannot rule out an actual stage error.
    if (!value) throw error;
    return value;
  }
  if (staged) return staged;
  const original = source[key];
  // Neither receiver has both identity and the stage. Two negative
  // getter reads cannot establish that the current input is safe.
  if (!original && key !== 'originalException') {
    const field = key === 'executionFailed' ? 'execution status' : 'decision';
    throw new TypeError(`Guardrail ${field} unavailable with read-only info`);
  }
  return original ?? staged;
}

/** Read each field's decision before the same check runs again. */
export function snapshotStageResult(
  source: GuardrailResult,
  stage: GuardrailResult['info']
): GuardrailResult {
  if (!source || typeof source !== 'object') {
    throw new TypeError('Invalid guardrail result');
  }
  const info = source.info ?? {};
  const mode = stageInfoMode(source);
  let metadataFailure: Error | undefined;
  // Only give legacy priority to masks whose stage assignment could have
  // succeeded before. A setter on a frozen record may only work on the copy.
  let recovered = mode === 'readonly' || (mode === 'setter' && Object.isFrozen(source));
  const preflight = stage.stage_name === 'pre_flight';
  const readMetadata = (record: GuardrailResult['info']) =>
    readGuardrailFields(record, {}, (error, key) => {
      // The stage spread read enumerable fields. Hidden diagnostics are
      // optional, except for masks that determine what leaves the client.
      const visible = key === undefined || Object.prototype.propertyIsEnumerable.call(record, key);
      if (visible && record === info) recovered = true;
      if (visible || (preflight && (key === 'checked_text' || key === 'detected_entities'))) {
        metadataFailure ??=
          error instanceof Error ? error : new Error('Guardrail metadata unavailable');
      }
    });
  const values = readMetadata(info);
  const annotatedInfo = withGuardrailFields(info, values, stage, true);
  // Preserve the original spread assignment for decisions and setters.
  // Hidden and inherited diagnostics can have pre-stage values. Keep
  // those for the retained snapshot without feeding them into decisions.
  const decisionInfo = { ...annotatedInfo };
  let result: GuardrailResult;
  let metadata: MetadataCopy | undefined;
  let decisionUnavailable = false;
  try {
    const detached = mode === 'setter' ? detachInfoAliases(source, info) : undefined;
    result = withGuardrailAnnotation(detached?.receiver ?? source, 'info', decisionInfo);
    metadata = detached?.metadata;
  } catch (error) {
    // A setter (including private backing storage) can reject the copy.
    // A setter can change the decision itself. Without it, even a readable
    // false cannot rule out a tripwire for this stage.
    decisionUnavailable = true;
    recovered = true;
    metadataFailure ??= error instanceof Error ? error : new Error('Guardrail annotation failed');
    result = withGuardrailFields(source, { info: decisionInfo });
  }

  // Read status and decision independently. A faulty getter must not discard
  // a known failure or tripwire, or expose private diagnostics in the logs.
  let executionFailed: boolean | undefined;
  let originalException: Error | undefined;
  let sanitize = false;
  try {
    executionFailed = readDecisionField(source, result, 'executionFailed', metadata);
    if (executionFailed)
      originalException = readDecisionField(source, result, 'originalException', metadata);
  } catch (error) {
    sanitize = true;
    originalException = error instanceof Error ? error : new Error('Guardrail status unavailable');
  }
  let tripwireTriggered = false;
  try {
    tripwireTriggered = readDecisionField(source, result, 'tripwireTriggered', metadata);
  } catch (error) {
    decisionUnavailable = true;
    sanitize = true;
    if (!executionFailed) {
      originalException ??=
        error instanceof Error ? error : new Error('Guardrail decision unavailable');
    }
  }
  // A custom setter can produce its own metadata, including a replacement
  // redaction. Use that record for both masking and serialization.
  let effective = annotatedInfo;
  let assigned = decisionInfo;
  try {
    assigned = result.info;
    if (assigned && (mode === 'setter' || assigned !== decisionInfo)) {
      effective = withGuardrailFields(assigned, readMetadata(assigned));
      if (assigned === decisionInfo) {
        // The setter kept the stage record. Restore only the diagnostics
        // omitted by spread, giving the setter's own edits precedence.
        const hidden: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(annotatedInfo);
        for (const key of Reflect.ownKeys(hidden)) {
          if (hidden[key].enumerable) Reflect.deleteProperty(hidden, key);
        }
        effective = Object.create(Object.getPrototypeOf(annotatedInfo), {
          ...hidden,
          ...Object.getOwnPropertyDescriptors(effective),
        });
      }
    }
  } catch (error) {
    sanitize = true;
    originalException ??=
      error instanceof Error ? error : new Error('Guardrail metadata unavailable');
  }
  if (metadataFailure) {
    sanitize = true;
    if (!executionFailed) originalException ??= metadataFailure;
  }
  // Read-only records used to fail before dispatch. A custom check may
  // provide only checked_text. Treat that as a mask with no literal spans.
  if (
    preflight &&
    recovered &&
    typeof effective.checked_text === 'string' &&
    effective.detected_entities === undefined
  ) {
    effective = withGuardrailFields(effective, { detected_entities: {} });
  }
  // If another diagnostic failed, still mask successfully detected text
  // in reporting mode. Keep those inputs out of serialized failures.
  if (sanitize && preflight) {
    stage = withGuardrailFields(stage, {
      detected_entities: effective.detected_entities,
      checked_text: effective.checked_text,
    });
  }
  // A check's serializer can depend on an unreadable decision or metadata.
  // Return just the SDK's failure fields in that case, keeping the cause private.
  let snapshot: GuardrailResult;
  if (sanitize) {
    snapshot = { tripwireTriggered, executionFailed: true, info: stage };
  } else {
    const fields = readGuardrailFields(result, {
      tripwireTriggered,
      info: effective,
      executionFailed,
      originalException,
    });
    // Serializers can refer to the metadata through other properties.
    // Preserve those aliases without retaining the check-owned record.
    let previous: GuardrailResult['info'] | undefined;
    for (const key of Reflect.ownKeys(fields)) {
      if (assigned && fields[key] === assigned) fields[key] = effective;
      else if (fields[key] === info) fields[key] = previous ??= withGuardrailFields(info, values);
    }
    snapshot = withGuardrailFields(result, fields);
  }
  if (originalException && sanitize) {
    Object.defineProperty(snapshot, 'originalException', {
      value: originalException,
      enumerable: false,
    });
  }
  if (preflight) {
    // A setter runs after the old spread. Its replacement masks were
    // effective even when they were intentionally hidden from JSON.
    const masks = recovered
      ? []
      : ['detected_entities', 'checked_text'].filter(
          (key) =>
            (mode === 'setter' && (assigned !== decisionInfo || effective[key] !== values[key])) ||
            Object.prototype.propertyIsEnumerable.call(effective, key)
        );
    explicitMasks.set(snapshot.info, masks);
  }
  if (decisionUnavailable && !tripwireTriggered) unavailableDecisions.add(snapshot);
  return snapshot;
}

/** Apply SDK annotations in order. A setter can initialize other fields
 * used by decisions and redactions, so run it on a separate receiver. */
function withGuardrailAnnotation<T extends object>(
  source: T,
  key: 'info' | 'turn_index' | 'trigger_role' | 'trigger_message',
  value: unknown,
  restore?: (() => void)[]
): T {
  const optional = key === 'trigger_role' || key === 'trigger_message';
  for (const owner of recordOwners(source)) {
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
      callAnnotationSetter(field, copy, value, restore);
      if (types.isProxy(source) && !Object.getOwnPropertyDescriptor(copy, 'toJSON')) {
        return withGuardrailFields(copy, { toJSON: readGuardrailSerializer(source, copy) });
      }
      return copy;
    }
    if (optional && !('value' in field)) return source;
    // A normal assignment shadows inherited public metadata with an
    // enumerable own field. Keep hidden metadata out of JSON.
    if (
      key === 'info' &&
      owner !== source &&
      field.enumerable &&
      field.writable &&
      Object.isExtensible(source)
    ) {
      return withGuardrailFields(source, {}, { info: value });
    }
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
  annotations: Record<string, unknown> = {},
  enumerableStage = false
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

  // Preserve visibility except for the stage fields the SDK always added
  // via spread. A custom setter can spread this record again.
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
      enumerable:
        enumerableStage && Object.prototype.propertyIsEnumerable.call(annotations, key)
          ? true
          : (descriptors[key]?.enumerable ?? !supplied),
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

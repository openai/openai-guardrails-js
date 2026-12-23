import { types } from 'node:util';
import type { GuardrailResult } from '../types';

// Histories for alternatives in one Chat response share pending checks.
// Separate requests never wait for one another.
export const choiceChecks = new WeakMap<object, Map<object, Promise<GuardrailResult>>>();

// Only SDK snapshots distinguish newly supported masks from those the old
// stage assignment applied. Direct callers have always supplied masks as-is.
const explicitMasks = new WeakMap<object, string[]>();

// Keep the distinction between a negative and an unreadable decision through
// deferred enforcement (including streams) without adding fields to results.
const unavailableDecisions = new WeakSet<GuardrailResult>();
// A partial mask can be used only if the readable part actually redacts
// this turn. An unverified replacement might belong to an earlier turn.
export const preflightMaskFailures = new WeakMap<GuardrailResult, 'partial' | 'unverified'>();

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
function stageInfoMode(source: GuardrailResult): 'setter' | 'readonly' | 'writable' | 'hidden' {
  for (const owner of recordOwners(source)) {
    let field: PropertyDescriptor | undefined;
    try {
      field = Object.getOwnPropertyDescriptor(owner, 'info');
    } catch {
      return 'writable';
    }
    if (!field) continue;
    if (!('value' in field)) return field.set ? 'setter' : 'readonly';
    if (!field.writable || (owner !== source && !Object.isExtensible(source))) return 'readonly';
    return owner !== source && !field.enumerable ? 'hidden' : 'writable';
  }
  return types.isProxy(source) || Object.isExtensible(source) ? 'writable' : 'readonly';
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

function restoreFields(record: object, original: PropertyDescriptorMap) {
  for (const key of Reflect.ownKeys(record)) {
    if (!Object.getOwnPropertyDescriptor(original, key) && !Reflect.deleteProperty(record, key)) {
      throw new TypeError('Cannot restore guardrail field');
    }
  }
  Object.defineProperties(record, original);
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
  const getter = field.get;
  if (restore && getter) {
    const previous = getter.call(receiver);
    // Register first. A setter can store the raw value before rejecting it.
    restore.push(() => {
      try {
        setter.call(receiver, previous);
      } catch (error) {
        // A frozen backing field can reject both writes without changing.
        if (!Object.is(getter.call(receiver), previous)) throw error;
      }
    });
  }
  setter.call(receiver, value);
}

// Computed scores and redactions can reference the original record through
// a closure or private fields. Apply annotations to that same receiver
// synchronously, then restore its fields after capturing the turn.
export function withTurnReceiver(
  source: TurnInfo,
  annotate: (info: TurnInfo, set: SetTurnField) => TurnInfo
): TurnInfo {
  for (const owner of recordOwners(source)) {
    if (types.isProxy(owner)) return annotate(source, withGuardrailAnnotation);
  }
  const original = Object.getOwnPropertyDescriptors(source);
  const restore: (() => void)[] = [];
  const undo = () => {
    try {
      // An inverse setter can also throw. Still unwind earlier fields.
      let failure: Error | undefined;
      for (const reset of restore.reverse()) {
        try {
          reset();
        } catch (error) {
          failure ??= error instanceof Error ? error : new Error('Cannot restore turn metadata');
        }
      }
      if (failure) throw failure;
    } finally {
      restoreFields(source, original);
    }
  };
  try {
    return annotate(source, (record, key, value) => {
      if (record !== source) return withGuardrailAnnotation(record, key, value, restore);
      // A previous setter can create, hide or delete this field.
      let field: PropertyDescriptor | undefined;
      for (const owner of recordOwners(source)) {
        field = Object.getOwnPropertyDescriptor(owner, key);
        if (field) break;
      }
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
        const slot = Object.getOwnPropertyDescriptor(source, key)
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
    undo();
  }
}

// Decision getters can depend on the original instance. Writable data
// fields need only a temporary stage value during the synchronous read.
function readDecisionField<K extends 'tripwireTriggered' | 'executionFailed' | 'originalException'>(
  source: GuardrailResult,
  annotated: GuardrailResult,
  key: K
): GuardrailResult[K] {
  if (source === annotated || !(key in annotated)) return annotated[key];
  for (const owner of recordOwners(annotated)) {
    const property = Object.getOwnPropertyDescriptor(owner, key);
    if (!property) continue;
    if ('value' in property) return annotated[key];
    break;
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
  try {
    return captureStage(source, stage);
  } catch (error) {
    // A custom record can reject a metadata read before staging even
    // begins. Keep the cause out of logs and retain any readable positive.
    return unreadableMetadata(source, stage, error);
  }
}

function unreadableMetadata(
  source: GuardrailResult,
  stage: GuardrailResult['info'],
  error: unknown
) {
  const failure = failedSnapshot(stage, dataDecision(source) === true, error);
  if (stage.stage_name === 'pre_flight') preflightMaskFailures.set(failure, 'unverified');
  return failure;
}

// A memoizing getter could cache an unstaged decision or mask on retry.
// Only data properties are safe to read after an incomplete assignment.
function unstagedValue(source: object, key: string): unknown {
  for (const owner of recordOwners(source)) {
    const field = Object.getOwnPropertyDescriptor(owner, key);
    if (!field) continue;
    if ('value' in field) return field.value;
    throw new TypeError('Guardrail field requires a stage assignment');
  }
  return undefined;
}

function dataDecision(source: GuardrailResult): boolean | undefined {
  try {
    const value = unstagedValue(source, 'tripwireTriggered');
    return typeof value === 'boolean' ? value : undefined;
  } catch {
    return undefined;
  }
}

function failedSnapshot(
  info: GuardrailResult['info'],
  tripwireTriggered: boolean,
  cause: unknown
): GuardrailResult {
  const failure: GuardrailResult = { tripwireTriggered, executionFailed: true, info };
  Object.defineProperty(failure, 'originalException', {
    value: cause instanceof Error ? cause : new Error('Guardrail metadata unavailable'),
  });
  if (!tripwireTriggered) unavailableDecisions.add(failure);
  return failure;
}

function captureStage(source: GuardrailResult, stage: GuardrailResult['info']): GuardrailResult {
  const info = source.info ?? {};
  const mode = stageInfoMode(source);
  let metadataFailure: Error | undefined;
  let maskUnavailable = false;
  // Only successful stage assignments get legacy mask priority.
  let recovered = mode === 'readonly';
  const preflight = stage.stage_name === 'pre_flight';
  const readMetadata = (
    record: GuardrailResult['info'],
    staged = false,
    known: Record<PropertyKey, unknown> = {}
  ) =>
    readGuardrailFields(record, known, (error, key) => {
      // The stage spread read enumerable fields. Hidden diagnostics are
      // optional, except for masks that determine what leaves the client.
      const visible = key === undefined || Object.prototype.propertyIsEnumerable.call(record, key);
      if (visible && record === info) recovered = true;
      const mask = preflight && (key === 'checked_text' || key === 'detected_entities');
      // A setter can supply new redactions after the stage spread. A
      // negative tripwire alone cannot authorize sending the original text.
      if (
        staged &&
        preflight &&
        (mask ||
          key === undefined ||
          key === 'guardrail_name' ||
          key === 'encoded_analysis_incomplete')
      ) {
        maskUnavailable = true;
        // A synthesized empty mapping must not hide a readable text
        // replacement on message inputs under explicit suppression.
        if (key === 'detected_entities') recovered = true;
      }
      if (visible || mask || maskUnavailable) {
        metadataFailure ??=
          error instanceof Error ? error : new Error('Guardrail metadata unavailable');
      }
    });
  // Match the original spread exactly. Reading inherited or hidden getters
  // before assignment can cache an unstaged decision or redaction.
  let values: Record<PropertyKey, unknown>;
  try {
    values = { ...info };
  } catch (error) {
    return unstaged(error, info);
  }
  const hiddenReplacement =
    preflight && mode === 'setter' && !('checked_text' in values) && 'checked_text' in info;
  const annotatedInfo = { ...values, ...stage };
  const decisionInfo = { ...annotatedInfo };
  let captured: GuardrailResult | undefined;
  try {
    if (mode === 'setter') {
      // Keep the original assignment contract. A setter can invalidate a
      // cache or update private state. A second call cannot undo it safely.
      source.info = decisionInfo;
      return capture(source);
    }
    if (mode === 'readonly') return capture(withGuardrailFields(source, { info: decisionInfo }));
    // Keep the original stage visible to all reads, including diagnostic
    // getters, proxy traps, and decisions closed over the returned record.
    const original = Object.getOwnPropertyDescriptor(source, 'info');
    try {
      source.info = decisionInfo;
      captured = capture(source);
      return captured;
    } finally {
      if (original) Object.defineProperty(source, 'info', original);
      else delete (source as Partial<GuardrailResult>).info;
    }
  } catch (error) {
    // A failed setter or restoration can leave a readable but stale negative.
    // Retain any known positive and masks, and never dispatch on that negative.
    recovered = true;
    metadataFailure ??= error instanceof Error ? error : new Error('Guardrail annotation failed');
    if (captured) {
      // Restoration failed after a successful read. Never replace an
      // already captured tripwire or redaction with the unstaged values.
      const failure = failedSnapshot(
        preflight
          ? withGuardrailFields(stage, {
              checked_text: captured.info.checked_text,
              detected_entities: captured.info.detected_entities,
            })
          : stage,
        captured.tripwireTriggered,
        captured.originalException ?? metadataFailure
      );
      const masks = explicitMasks.get(captured.info);
      if (masks) explicitMasks.set(failure.info, masks);
      return failure;
    }
    // A setter can write the current redaction before throwing. Inspect
    // its actual receiver once, without replaying the assignment.
    let partial = annotatedInfo;
    if (preflight && mode === 'setter') {
      try {
        partial = source.info;
      } catch {
        return unreadableMetadata(source, stage, metadataFailure);
      }
    }
    return unstaged(metadataFailure, partial, { hiddenReplacement, text: values.checked_text });
  }

  function unstaged(
    error: unknown,
    partial: GuardrailResult['info'],
    previous?: { hiddenReplacement: boolean; text: unknown }
  ) {
    const decision = dataDecision(source);
    const failure = failedSnapshot(stage, decision === true, error);
    let readable = true;
    if (preflight) {
      // Recover masks independently without probing unrelated diagnostics.
      const masks: GuardrailResult['info'] = {};
      try {
        masks.detected_entities = unstagedValue(partial, 'detected_entities');
      } catch {
        readable = false;
      }
      try {
        const replacement = unstagedValue(partial, 'checked_text');
        if (typeof replacement === 'string') masks.checked_text = replacement;
      } catch {
        readable = false;
      }
      const text = masks.checked_text;
      if (typeof text === 'string') {
        if (
          mode === 'setter' &&
          (!previous || previous.hiddenReplacement || text === previous.text)
        ) {
          preflightMaskFailures.set(failure, 'unverified');
          delete masks.checked_text;
        } else {
          masks.detected_entities ??= {};
        }
      }
      if (!readable) preflightMaskFailures.set(failure, 'unverified');
      // Match other sanitized failures. Masking needs the literal values,
      // but a serialized failure must not expose them.
      failure.info = withGuardrailFields(stage, masks);
      explicitMasks.set(failure.info, []);
    }
    // Only an unrelated diagnostic failed. A data decision on a result
    // without a setter cannot depend on assignment.
    if (!previous && mode !== 'setter' && decision === false && readable)
      unavailableDecisions.delete(failure);
    return failure;
  }

  function capture(result: GuardrailResult): GuardrailResult {
    let decisionUnavailable = false;
    let stageFailed = false;
    // Read status and decision independently. A faulty getter must not discard
    // a known failure or tripwire, or expose private diagnostics in the logs.
    let executionFailed: boolean | undefined;
    let originalException: Error | undefined;
    let sanitize = false;
    try {
      executionFailed = readDecisionField(source, result, 'executionFailed');
      if (executionFailed)
        originalException = readDecisionField(source, result, 'originalException');
    } catch (error) {
      sanitize = true;
      originalException ??=
        error instanceof Error ? error : new Error('Guardrail status unavailable');
    }
    let tripwireTriggered = false;
    try {
      tripwireTriggered = readDecisionField(source, result, 'tripwireTriggered');
    } catch (error) {
      decisionUnavailable = true;
      sanitize = true;
      if (!executionFailed) {
        originalException ??=
          error instanceof Error ? error : new Error('Guardrail decision unavailable');
      }
    }
    // Both setters and computed decisions can produce redactions. Read
    // the stage record after the decision, even if it was edited in place.
    let effective = annotatedInfo;
    let assigned = decisionInfo;
    try {
      assigned = result.info;
      if (assigned) {
        effective = withGuardrailFields(assigned, readMetadata(assigned, true));
        if (assigned === decisionInfo && mode === 'setter') {
          // The setter accepted the new record. Preserve a redacting
          // serializer without reviving the old record's private data.
          if (!('toJSON' in values) && !('toJSON' in assigned)) {
            let serializer: unknown;
            try {
              serializer = info.toJSON;
            } catch {
              // The setter may have retired the old record. Omit its
              // diagnostics without rejecting the current decision or mask.
              serializer = () => undefined;
            }
            if (typeof serializer === 'function') {
              Object.defineProperty(effective, 'toJSON', { value: serializer });
            }
          }
        } else if (assigned === decisionInfo) {
          // Restore diagnostics on ordinary records without reintroducing
          // hidden raw input that the original spread omitted.
          const spread = values;
          values = readMetadata(info, false, { input_text: undefined, ...spread });
          const diagnostics = withGuardrailFields(info, values, stage, true);
          const hidden: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(diagnostics);
          const prototype = Object.getPrototypeOf(diagnostics);
          for (const key of Reflect.ownKeys(hidden)) {
            // Never expose a previous value through the old prototype
            // when a decision deleted a field from the stage record.
            const supplied = Object.getOwnPropertyDescriptor(spread, key);
            if (supplied && prototype && key in prototype) {
              hidden[key] = { value: undefined, configurable: true, writable: true };
            } else if (hidden[key].enumerable || supplied) {
              Reflect.deleteProperty(hidden, key);
            }
          }
          effective = Object.create(prototype, {
            ...hidden,
            ...Object.getOwnPropertyDescriptors(effective),
          });
        }
      }
    } catch (error) {
      stageFailed = true;
      decisionUnavailable = true;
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
    let failureInfo = stage;
    if (sanitize && preflight) {
      failureInfo = withGuardrailFields(stage, {
        detected_entities: effective.detected_entities,
        checked_text: effective.checked_text,
      });
    }
    // A check's serializer can depend on an unreadable decision or metadata.
    // Return just the SDK's failure fields in that case, keeping the cause private.
    let snapshot: GuardrailResult;
    if (sanitize) {
      snapshot = { tripwireTriggered, executionFailed: true, info: failureInfo };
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
      let staged: GuardrailResult['info'] | undefined;
      for (const key of Reflect.ownKeys(fields)) {
        if (assigned && fields[key] === assigned) fields[key] = effective;
        // A setter may keep the exact assignment while its getter returns a copy.
        else if (fields[key] === decisionInfo)
          fields[key] = staged ??= snapshotGuardrailFields(decisionInfo, {});
        // A setter can redact the previous record as well as its replacement.
        else if (fields[key] === info) fields[key] = previous ??= snapshotGuardrailFields(info, {});
      }
      snapshot = withGuardrailFields(result, fields);
      // Ordinary assignment makes an inherited field enumerable. Preserve
      // its original diagnostic visibility only after reading the decision.
      if (mode === 'hidden') Object.defineProperty(snapshot, 'info', { enumerable: false });
    }
    if (originalException && sanitize) {
      Object.defineProperty(snapshot, 'originalException', {
        value: originalException,
        enumerable: false,
      });
    }
    if (preflight) {
      // A failed assignment or read can leave the previous request's
      // replacement in place. Never replay that text under suppression.
      const stale =
        mode === 'setter' &&
        typeof effective.checked_text === 'string' &&
        (hiddenReplacement || values.checked_text === effective.checked_text);
      if (stageFailed || (sanitize && stale)) {
        preflightMaskFailures.set(snapshot, 'unverified');
        delete snapshot.info.checked_text;
      } else if (maskUnavailable) {
        preflightMaskFailures.set(snapshot, 'partial');
      }
      // A setter runs after the old spread. Its replacement masks were
      // effective even when they were intentionally hidden from JSON.
      const masks = recovered
        ? []
        : ['detected_entities', 'checked_text'].filter(
            (key) =>
              (mode === 'setter' &&
                (assigned !== decisionInfo ||
                  (key in assigned && effective[key] !== values[key]))) ||
              Object.prototype.propertyIsEnumerable.call(effective, key)
          );
      explicitMasks.set(snapshot.info, masks);
    }
    if ((decisionUnavailable || maskUnavailable) && !tripwireTriggered)
      unavailableDecisions.add(snapshot);
    return snapshot;
  }
}

/** Apply a turn annotation on a separate writable receiver when required. */
function withGuardrailAnnotation<T extends object>(
  source: T,
  key: TurnField,
  value: unknown,
  restore?: (() => void)[]
): T {
  const optional = key === 'trigger_role' || key === 'trigger_message';
  for (const owner of recordOwners(source)) {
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
        }
      }
      const copy = Object.create(Object.getPrototypeOf(source), descriptors) as T;
      callAnnotationSetter(field, copy, value, restore);
      return copy;
    }
    if (optional && !('value' in field)) return source;
    break;
  }
  return withGuardrailFields(source, {}, { [key]: value });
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

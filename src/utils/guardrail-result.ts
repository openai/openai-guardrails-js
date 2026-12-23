import { types } from 'node:util';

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

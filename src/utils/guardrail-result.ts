/**
 * Annotate a check-owned result or its metadata on a shallow copy. Keep
 * property visibility and the prototype for custom serialization. As with
 * any shallow copy, methods requiring private instance state must be bound.
 * The caller supplies only SDK field names, never keys from the input text.
 */
export function withGuardrailFields<T extends object>(source: T, fields: Partial<T>): T {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(source);
  for (const [key, value] of Object.entries(fields)) {
    descriptors[key] = {
      value,
      enumerable: descriptors[key]?.enumerable ?? !(key in source),
      writable: true,
      configurable: true,
    };
  }
  return Object.create(Object.getPrototypeOf(source), descriptors);
}

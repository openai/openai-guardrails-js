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

  // Read the value before testing presence. A proxy can return a hidden
  // value, and an explicit undefined can intentionally suppress a default.
  for (const [key, value] of Object.entries({ ...annotations, ...values })) {
    const supplied = key in values && (value !== undefined || key in source);
    if (!supplied && !(key in annotations)) continue;
    descriptors[key] = {
      value: supplied ? value : annotations[key],
      enumerable: descriptors[key]?.enumerable ?? !supplied,
      configurable: true,
      writable: true,
    };
  }
  return Object.create(Object.getPrototypeOf(source), descriptors);
}

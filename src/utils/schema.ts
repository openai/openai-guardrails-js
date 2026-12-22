/**
 * This module provides utilities for ensuring JSON schemas conform to a strict standard.
 *
 * Functions:
 *   ensureStrictJsonSchema: Ensures a given JSON schema adheres to the strict standard.
 *   resolveRef: Resolves JSON Schema $ref pointers within a schema object.
 *   isDict: Type guard to check if an object is a JSON-style dictionary.
 *   isList: Type guard to check if an object is a list of items.
 *   hasMoreThanNKeys: Checks if a dictionary has more than a specified number of keys.
 *   validateJson: Validates and parses JSON strings using a schema.
 */

import { z } from 'zod';

/**
 * A predefined empty JSON schema with strict settings.
 */
const _EMPTY_SCHEMA = {
  additionalProperties: false,
  type: 'object',
  properties: {},
  required: [],
};

/**
 * Type guard to check if an object is a JSON-style dictionary.
 */
export function isDict(obj: unknown): obj is Record<string, unknown> {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj);
}

/**
 * Type guard to check if an object is a list of items.
 */
export function isList(obj: unknown): obj is unknown[] {
  return Array.isArray(obj);
}

/**
 * Checks if a dictionary has more than a specified number of keys.
 */
export function hasMoreThanNKeys(obj: Record<string, unknown>, n: number): boolean {
  return Object.keys(obj).length > n;
}

/**
 * Ensures a given JSON schema adheres to the strict standard.
 *
 * This mutates the given JSON schema to ensure it conforms to the `strict`
 * standard that the OpenAI API expects.
 *
 * @param schema - The JSON schema to make strict.
 * @returns The strict JSON schema.
 */
export function ensureStrictJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(schema).length === 0) {
    return _EMPTY_SCHEMA;
  }
  return _ensureStrictJsonSchema(schema, [], schema);
}

/**
 * Recursively ensures a JSON schema is strict.
 *
 * @param jsonSchema - The schema to process.
 * @param path - The current path in the schema.
 * @param root - The root schema object.
 * @returns The strict schema.
 */
function _ensureStrictJsonSchema(
  jsonSchema: unknown,
  path: string[],
  root: Record<string, unknown>
): Record<string, unknown> {
  if (!isDict(jsonSchema)) {
    throw new TypeError(`Expected ${jsonSchema} to be a dictionary; path=${path.join('.')}`);
  }

  const defs = jsonSchema.defs;
  if (isDict(defs)) {
    for (const [defName, defSchema] of Object.entries(defs)) {
      _ensureStrictJsonSchema(defSchema, [...path, 'defs', defName], root);
    }
  }

  const definitions = jsonSchema.definitions;
  if (isDict(definitions)) {
    for (const [definitionName, definitionSchema] of Object.entries(definitions)) {
      _ensureStrictJsonSchema(definitionSchema, [...path, 'definitions', definitionName], root);
    }
  }

  // Ensure additionalProperties is false for object types
  if (jsonSchema.type === 'object') {
    if (!('additionalProperties' in jsonSchema)) {
      jsonSchema.additionalProperties = false;
    }
  }

  // Process properties recursively
  const properties = jsonSchema.properties;
  if (isDict(properties)) {
    for (const [propName, propSchema] of Object.entries(properties)) {
      if (isDict(propSchema)) {
        _ensureStrictJsonSchema(propSchema, [...path, 'properties', propName], root);
      }
    }
  }

  // Process items recursively for array types
  const items = jsonSchema.items;
  if (isDict(items)) {
    _ensureStrictJsonSchema(items, [...path, 'items'], root);
  }

  // Process oneOf, anyOf, allOf recursively
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    const value = jsonSchema[key];
    if (isList(value)) {
      for (let i = 0; i < value.length; i++) {
        if (isDict(value[i])) {
          _ensureStrictJsonSchema(value[i], [...path, key, i.toString()], root);
        }
      }
    }
  }

  return jsonSchema;
}

/**
 * Resolves JSON Schema $ref pointers within a schema object.
 *
 * @param schema - The schema object to resolve.
 * @param root - The root schema object for resolving references.
 * @returns The resolved schema.
 */
export function resolveRef(
  schema: Record<string, unknown>,
  root: Record<string, unknown>
): Record<string, unknown> {
  if (!isDict(schema)) {
    return schema as Record<string, unknown>;
  }

  const ref = schema.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    const path = ref.substring(2).split('/');
    let current: unknown = root;

    for (const segment of path) {
      if (current && typeof current === 'object' && segment in current) {
        current = (current as Record<string, unknown>)[segment];
      } else {
        throw new Error(`Invalid $ref path: ${ref}`);
      }
    }

    return resolveRef(current as Record<string, unknown>, root);
  }

  // Recursively resolve refs in nested objects
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref') continue;

    if (isDict(value)) {
      resolved[key] = resolveRef(value, root);
    } else if (isList(value)) {
      resolved[key] = value.map((item) => (isDict(item) ? resolveRef(item, root) : item));
    } else {
      resolved[key] = value;
    }
  }

  return resolved;
}

const jsonType = z.enum(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const unique = (names: string[]) => new Set(names).size === names.length;

// Validate the keywords at each level. Walk property maps ourselves so even
// names such as "__proto__" are preserved and checked as ordinary JSON keys.
const schemaKeywords = z.strictObject({
  type: z.union([jsonType, z.array(jsonType).min(1).refine(unique)]).optional(),
  properties: z.custom<Record<string, unknown>>(isDict).optional(),
  required: z.array(z.string()).refine(unique).optional(),
  additionalProperties: z.unknown().optional(),
  items: z.unknown().optional(),
  enum: z.array(z.unknown()).min(1).optional(),
  const: z.unknown().optional(),
  $schema: z.literal('https://json-schema.org/draft/2020-12/schema').optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.unknown().optional(),
  examples: z.array(z.unknown()).optional(),
  $comment: z.string().optional(),
  readOnly: z.boolean().optional(),
  writeOnly: z.boolean().optional(),
  deprecated: z.boolean().optional(),
});

// Bound both the schema walk and comparisons against literal enum/const values.
function checkSchemaJson(value: unknown, depth = 0, deepest = new WeakMap<object, number>()): void {
  if (depth > 100) throw new TypeError('JSON schema exceeds maximum depth of 100');
  // Revisit shared branches only on a deeper path. Cycles still hit the depth limit.
  if (value !== null && typeof value === 'object') {
    if ((deepest.get(value) ?? -1) >= depth) return;
    deepest.set(value, depth);
  }
  if (isList(value)) {
    for (const item of value) checkSchemaJson(item, depth + 1, deepest);
  } else if (isDict(value)) {
    const prototype = Object.getPrototypeOf(value);
    // A plain object from another realm has a different Object.prototype.
    if (
      prototype !== null &&
      (Object.getPrototypeOf(prototype) !== null ||
        !Object.getOwnPropertyDescriptor(prototype, 'isPrototypeOf'))
    ) {
      throw new TypeError('Expected a plain JSON schema object');
    }
    for (const child of Object.values(value)) checkSchemaJson(child, depth + 1, deepest);
  } else if (
    value !== null &&
    typeof value !== 'string' &&
    typeof value !== 'boolean' &&
    !Number.isFinite(value)
  ) {
    throw new TypeError('Invalid JSON schema value');
  }
}

// Enumerate each object once, even when comparing many items to the same enum.
function keysFor(value: object, cache: WeakMap<object, string[]>): string[] {
  let keys = cache.get(value);
  if (!keys) {
    keys = Object.keys(value);
    cache.set(value, keys);
  }
  return keys;
}

// JSON object order and the sign of zero have no bearing on enum or const.
function equalJson(value: unknown, expected: unknown, keys: WeakMap<object, string[]>): boolean {
  if (isList(expected)) {
    return (
      isList(value) &&
      value.length === expected.length &&
      expected.every((item, index) => equalJson(value[index], item, keys))
    );
  }
  if (isDict(expected)) {
    return (
      isDict(value) &&
      keysFor(value, keys).length === keysFor(expected, keys).length &&
      keysFor(expected, keys).every(
        (key) =>
          Object.getOwnPropertyDescriptor(value, key) && equalJson(value[key], expected[key], keys)
      )
    );
  }
  return value === expected;
}

type Validator = (value: unknown) => void;

// Check every subschema before looking at data, including absent properties and
// items of empty arrays. No code or regular expressions are generated from input.
function validatorFor(schema: unknown, cache = new Map<unknown, Validator>()): Validator {
  const cached = cache.get(schema);
  if (cached) return cached;

  if (typeof schema === 'boolean') {
    return () => {
      if (!schema) throw new Error('Value forbidden by schema');
    };
  }

  const result = schemaKeywords.safeParse(schema, { jitless: true });
  if (!result.success) {
    const issue = result.error.issues[0];
    const keyword = issue.code === 'unrecognized_keys' ? issue.keys[0] : issue.path[0];
    throw new TypeError(
      `Invalid or unsupported JSON schema${keyword ? `: ${String(keyword)}` : ''}`
    );
  }

  const {
    type,
    properties,
    required,
    additionalProperties,
    items,
    enum: allowed,
    const: fixed,
  } = result.data;
  const types = isList(type) ? type : type && [type];
  const fields = new Map(
    Object.entries(properties ?? {}).map(([key, child]) => [key, validatorFor(child, cache)])
  );
  const extra =
    additionalProperties === undefined ? undefined : validatorFor(additionalProperties, cache);
  const item = items === undefined ? undefined : validatorFor(items, cache);
  const literalKeys = new WeakMap<object, string[]>();

  const validate: Validator = (value) => {
    const actual = value === null ? 'null' : isList(value) ? 'array' : typeof value;
    if (
      types &&
      !types.some((expected) => {
        if (expected === 'integer') return Number.isInteger(value);
        if (expected === 'number') return Number.isFinite(value);
        return actual === expected;
      })
    ) {
      throw new Error(`Expected ${types.join(' or ')}, got ${actual}`);
    }

    if (allowed && !allowed.some((choice) => equalJson(value, choice, literalKeys))) {
      throw new Error('Value is not in enum');
    }
    if (fixed !== undefined && !equalJson(value, fixed, literalKeys)) {
      throw new Error('Value does not match const');
    }

    if (item && isList(value)) {
      for (const entry of value) item(entry);
    }
    if (isDict(value)) {
      for (const name of required ?? []) {
        if (!Object.getOwnPropertyDescriptor(value, name)) {
          throw new Error(`Missing required property: ${name}`);
        }
      }
      for (const [key, child] of Object.entries(value)) {
        const field = fields.get(key);
        if (!field && additionalProperties === false) {
          throw new Error(`Unexpected property: ${key}`);
        }
        (field ?? extra)?.(child);
      }
    }
  };
  cache.set(schema, validate);
  return validate;
}

/**
 * Parse JSON without coercion and check a subset of JSON Schema 2020-12.
 * Supports type, properties, required, additionalProperties, items, enum and const.
 * Accepts the 2020-12 $schema URI and the annotations title, description, default,
 * examples, $comment, readOnly, writeOnly and deprecated.
 *
 * Invalid schemas, unsupported keywords (including $ref and pattern), and schema
 * JSON nested beyond 100 levels throw even when the affected field is absent.
 */
export function validateJson(jsonStr: string, schema: Record<string, unknown>): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON: ${error.message}`);
    }
    throw error;
  }

  checkSchemaJson(schema);
  validatorFor(schema)(parsed);
  return parsed;
}

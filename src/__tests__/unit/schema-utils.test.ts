/**
 * Unit tests for schema utility helpers.
 *
 * These tests exercise strict-schema enforcement, $ref resolution,
 * basic JSON validation, and helper type guards used by guardrail output handling.
 */

import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  ensureStrictJsonSchema,
  hasMoreThanNKeys,
  isDict,
  isList,
  resolveRef,
  validateJson,
} from '../../utils/schema';

describe('schema utilities', () => {
  describe('type guards and helpers', () => {
    it('correctly identifies dictionaries and lists', () => {
      expect(isDict({})).toBe(true);
      expect(isDict([])).toBe(false);
      expect(isList([])).toBe(true);
      expect(isList({})).toBe(false);
    });

    it('checks when object has more than N keys', () => {
      const obj = { a: 1, b: 2, c: 3 };
      expect(hasMoreThanNKeys(obj, 2)).toBe(true);
      expect(hasMoreThanNKeys(obj, 3)).toBe(false);
    });
  });

  describe('ensureStrictJsonSchema', () => {
    it('returns a standard empty schema when given an empty object', () => {
      const result = ensureStrictJsonSchema({});
      expect(result).toMatchObject({
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      });
    });

    it('enforces additionalProperties=false recursively', () => {
      const schema = {
        type: 'object',
        properties: {
          profile: {
            type: 'object',
            properties: {
              name: { type: 'string' },
            },
          },
          tags: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
              },
            },
          },
        },
      };

      const result = ensureStrictJsonSchema(schema);

      expect(result.additionalProperties).toBe(false);
      const profile = (result.properties as Record<string, unknown>).profile as Record<
        string,
        unknown
      >;
      expect(profile.additionalProperties).toBe(false);
      const tagItems = (result.properties as Record<string, unknown>).tags as Record<
        string,
        unknown
      >;
      expect((tagItems as Record<string, unknown>).items as Record<string, unknown>).toHaveProperty(
        'additionalProperties',
        false
      );
    });
  });

  describe('resolveRef', () => {
    const rootSchema = {
      definitions: {
        Address: {
          type: 'object',
          properties: {
            street: { type: 'string' },
          },
          required: ['street'],
        },
      },
      properties: {
        address: {
          $ref: '#/definitions/Address',
        },
      },
    };

    it('resolves local $ref pointers', () => {
      const resolved = resolveRef(
        rootSchema.properties.address as Record<string, unknown>,
        rootSchema
      );
      expect(resolved).toMatchObject({
        type: 'object',
        properties: {
          street: { type: 'string' },
        },
      });
    });

    it('recursively resolves nested refs within arrays and objects', () => {
      const schema = {
        type: 'object',
        properties: {
          addresses: {
            type: 'array',
            items: {
              properties: {
                home: { $ref: '#/definitions/Address' },
              },
            },
          },
        },
      };

      const resolved = resolveRef(schema, {
        ...rootSchema,
        ...schema,
      });

      const homeSchema = (
        (resolved.properties as Record<string, unknown>).addresses as Record<string, unknown>
      ).items as Record<string, unknown>;
      expect(
        ((homeSchema.properties as Record<string, unknown>).home as Record<string, unknown>)
          .properties as Record<string, unknown>
      ).toHaveProperty('street', { type: 'string' });
    });

    it('throws when resolving an invalid ref path', () => {
      expect(() =>
        resolveRef({ $ref: '#/definitions/Missing' } as Record<string, unknown>, rootSchema)
      ).toThrow('Invalid $ref path');
    });
  });

  describe('validateJson', () => {
    const strictObjectSchema = ensureStrictJsonSchema({
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
      },
    });

    it('parses valid JSON payloads', () => {
      const result = validateJson('{"name":"Guardrails"}', strictObjectSchema);
      expect(result).toEqual({ name: 'Guardrails' });
    });

    it('throws when required properties are missing', () => {
      expect(() => validateJson('{}', strictObjectSchema)).toThrow(
        'Missing required property: name'
      );
    });

    it('throws when additional properties are present', () => {
      expect(() => validateJson('{"name":"ok","extra":true}', strictObjectSchema)).toThrow(
        'Unexpected property: extra'
      );
    });

    it('validates array schemas', () => {
      const schema = ensureStrictJsonSchema({
        type: 'array',
      });

      expect(() => validateJson('["a","b"]', schema)).not.toThrow();
      expect(() => validateJson('{"not":"array"}', schema)).toThrow('Expected array');
    });

    it('validates every nested property and array item without coercion', () => {
      const schema = {
        type: 'object',
        properties: {
          members: {
            type: 'array',
            items: {
              type: 'object',
              required: ['role'],
              properties: {
                role: { type: 'string', enum: ['guest', 'user'] },
                score: { type: ['integer', 'null'] },
              },
              additionalProperties: false,
            },
          },
        },
      };
      const members = [
        { role: 'guest' },
        { role: 'user', score: null },
        { role: 'user', score: 1 },
      ];
      expect(validateJson(JSON.stringify({ members }), schema)).toEqual({ members });

      const check = (last: unknown) =>
        validateJson(JSON.stringify({ members: [...members, last] }), schema);
      expect(() => check(null)).toThrow('Expected object');
      expect(() => check([])).toThrow('Expected object');
      expect(() => check({})).toThrow('Missing required property: role');
      expect(() => check({ role: 1 })).toThrow('Expected string');
      expect(() => check({ role: 'admin' })).toThrow('enum');
      expect(() => check({ role: 'user', score: 1.5 })).toThrow('Expected integer');
      expect(() => check({ role: 'guest', extra: false })).toThrow('Unexpected property: extra');
    });

    it('enforces keywords without type and checks additional properties against schemas', () => {
      const schema = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        description: 'Status and optional flags',
        required: ['status'],
        properties: { status: { const: 'ok' } },
        additionalProperties: { items: { type: 'boolean' } },
      };
      expect(validateJson('{"status":"ok","flags":[true]}', schema)).toEqual({
        status: 'ok',
        flags: [true],
      });
      expect(() => validateJson('{}', schema)).toThrow('Missing required property: status');
      expect(() => validateJson('{"status":"fail"}', schema)).toThrow('const');
      expect(() => validateJson('{"status":"ok","flags":[1]}', schema)).toThrow('Expected boolean');
    });

    it('compares enum values structurally and applies sibling constraints', () => {
      const schema = { type: 'object', enum: [null, { a: 1, b: ['two'] }] };
      expect(validateJson('{"b":["two"],"a":1}', schema)).toEqual({ a: 1, b: ['two'] });
      expect(validateJson('[-0]', { enum: [[0]] })).toEqual([-0]);
      expect(() => validateJson('null', schema)).toThrow('Expected object');
      expect(() => validateJson('{"b":[2],"a":1}', schema)).toThrow('enum');
    });

    it('counts only own properties and validates prototype names as data', () => {
      const schema = {
        required: ['constructor'],
        properties: { constructor: true, ['__proto__']: { type: 'number' } },
        additionalProperties: false,
      };
      expect(() => validateJson('{}', schema)).toThrow('Missing required property: constructor');
      expect(() => validateJson('{"constructor":1,"toString":2}', schema)).toThrow(
        'Unexpected property'
      );
      expect(() => validateJson('{"constructor":1,"__proto__":false}', schema)).toThrow(
        'Expected number'
      );
      expect(validateJson('{"constructor":1,"__proto__":2}', schema)).toEqual({
        constructor: 1,
        ['__proto__']: 2,
      });
    });

    it.each([
      { type: 'unknown' },
      { required: [42] },
      { additionalProperties: null },
      { properties: { absent: { enum: [] } } },
      { properties: { absent: { pattern: '.*' } } },
      { items: { $ref: '#/missing' } },
      { items: 'string' },
    ])('rejects invalid or unsupported schemas even on unused branches %j', (schema) => {
      expect(() => validateJson('{}', schema)).toThrow('Invalid or unsupported JSON schema');
    });

    it('validates plain schemas across realms but rejects class instances', () => {
      const schema = runInNewContext('({ properties: { name: { type: "string" } } })');
      expect(validateJson('{"name":"Ada"}', schema)).toEqual({ name: 'Ada' });
      expect(() => validateJson('{"name":1}', schema)).toThrow('Expected string');
      expect(() => validateJson('{}', { items: new Date() })).toThrow('plain JSON schema object');
    });

    it('does not re-enumerate object choices for each array item', () => {
      let reads = 0;
      const choice = new Proxy(
        { kind: 'restricted' },
        {
          ownKeys(target) {
            reads++;
            return Reflect.ownKeys(target);
          },
        }
      );
      const schema = { items: { enum: [choice, {}] } };
      validateJson('[{}]', schema);
      const singleReads = reads;
      reads = 0;
      validateJson('[{}, {}, {}, {}]', schema);
      expect(reads).toBe(singleReads);
    });

    it('checks a shared subschema once per call regardless of the number of paths', () => {
      let reads = 0;
      const leaf = {
        get type() {
          reads++;
          return 'integer';
        },
      };
      validateJson('1', leaf);
      const directReads = reads;
      reads = 0;

      let schema: Record<string, unknown> = leaf;
      for (let i = 0; i < 8; i++) schema = { properties: { left: schema, right: schema } };
      expect(validateJson('{}', schema)).toEqual({});
      expect(reads).toBe(directReads);
    });

    it('applies the depth limit even when a branch was already checked on a shorter path', () => {
      const shared = { type: 'integer' };
      let deep: Record<string, unknown> = shared;
      for (let i = 0; i < 98; i++) deep = { items: deep };
      expect(() => validateJson('{}', { properties: { shared, deep } })).toThrow('maximum depth');
    });

    it('rejects cyclic schemas without overflowing the stack', () => {
      const schema: Record<string, unknown> = { type: 'array' };
      schema.items = schema;
      expect(() => validateJson('[]', schema)).toThrow('maximum depth');
    });

    it('reports invalid JSON syntax', () => {
      expect(() => validateJson('{invalid}', strictObjectSchema)).toThrow(/Invalid JSON:/);
    });
  });
});

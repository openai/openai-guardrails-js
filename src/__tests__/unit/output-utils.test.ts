/**
 * Unit tests for output schema utilities.
 *
 * These evaluate the OutputSchema wrapper, JSON validation behaviour,
 * and helper predicates for representing schema-capable types.
 */

import { describe, expect, it } from 'vitest';
import {
  canRepresentAsJsonSchemaObject,
  createOutputSchema,
  OutputSchema,
} from '../../utils/output';

describe('OutputSchema', () => {
  it('detects plain text outputs', () => {
    const schema = new OutputSchema(String);
    expect(schema.isPlainText()).toBe(true);
    expect(() => schema.jsonSchema()).toThrow(
      'Output type is plain text, so no JSON schema is available'
    );
    expect(schema.validateJson('"hello"')).toBe('hello');
  });

  it('generates schemas for object literals and validates payloads', () => {
    const schema = new OutputSchema({
      name: String,
      count: Number,
    });

    expect(schema.isPlainText()).toBe(false);
    const jsonSchema = schema.jsonSchema();
    expect(jsonSchema).toMatchObject({
      type: 'object',
      required: ['response'],
      properties: {
        response: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            count: { type: 'number' },
          },
          required: ['name', 'count'],
          additionalProperties: false,
        },
      },
    });

    const value = schema.validateJson('{"response":{"name":"guardrails","count":2}}');
    expect(value).toEqual({ name: 'guardrails', count: 2 });
    expect(() => schema.validateJson('{"response":{"name":"missing"}}')).toThrow(
      'Missing required property: count'
    );
    expect(() => schema.validateJson('{"response":{"name":"a","count":"2"}}')).toThrow(
      'Expected number'
    );
    expect(() => schema.validateJson('{"response":{"name":"a","count":2,"extra":1}}')).toThrow(
      'Unexpected property: extra'
    );
  });

  it('treats __proto__ as an ordinary required output property', () => {
    const schema = new OutputSchema({ ['__proto__']: String });
    expect(schema.validateJson('{"response":{"__proto__":"ok"}}')).toEqual({ ['__proto__']: 'ok' });
    expect(() => schema.validateJson('{"response":{}}')).toThrow(
      'Missing required property: __proto__'
    );
    expect(() => schema.validateJson('{"response":{"__proto__":1}}')).toThrow('Expected string');
  });

  it('wraps array-like specifications and unwraps validated results', () => {
    const schema = new OutputSchema([String]);
    const jsonSchema = schema.jsonSchema();

    expect(jsonSchema).toMatchObject({
      type: 'object',
      properties: {
        response: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['response'],
    });

    const value = schema.validateJson('{"response":["a","b"]}');
    expect(value).toEqual(['a', 'b']);
    expect(() => schema.validateJson('{"response":["a",1]}')).toThrow('Expected string');
    expect(() => schema.validateJson('{"unexpected":["a"]}')).toThrow(
      'Missing required property: response'
    );
  });

  it('checks constraints on the wrapped schema before unwrapping', () => {
    const schema = new OutputSchema([String]);
    const items = { type: 'string', enum: ['allowed'] };
    schema.jsonSchema().properties = { response: { type: 'array', items } };

    expect(schema.validateJson('{"response":["allowed"]}')).toEqual(['allowed']);
    expect(() => schema.validateJson('{"response":["other"]}')).toThrow('enum');

    schema.jsonSchema().properties = { response: { items: { pattern: '^allowed$' } } };
    expect(() => schema.validateJson('{"response":[]}')).toThrow('unsupported JSON schema');
  });

  it('enforces wrapper key for wrapped outputs', () => {
    const schema = new OutputSchema([Number]);
    expect(() => schema.validateJson('{"response_missing":[1]}')).toThrow(
      'Missing required property: response'
    );
  });

  it('honours strictJsonSchema flag', () => {
    const schema = createOutputSchema({ optional: String }, false);
    expect(schema.jsonSchema().required).toContain('response');
    expect(schema.strictJsonSchema).toBe(false);
  });
});

describe('canRepresentAsJsonSchemaObject', () => {
  it('identifies types that can produce JSON schema objects', () => {
    expect(canRepresentAsJsonSchemaObject({})).toBe(true);
    expect(canRepresentAsJsonSchemaObject([String])).toBe(true);
    expect(canRepresentAsJsonSchemaObject(Number)).toBe(true);
    expect(canRepresentAsJsonSchemaObject(null)).toBe(false);
    expect(canRepresentAsJsonSchemaObject(undefined)).toBe(false);
    expect(canRepresentAsJsonSchemaObject(String)).toBe(false); // plain text
  });
});

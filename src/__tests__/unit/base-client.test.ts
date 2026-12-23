/**
 * Unit tests for GuardrailsBaseClient shared helpers.
 *
 * These tests focus on the guardrail orchestration helpers that organize
 * contexts, apply PII masking, and coordinate guardrail execution for the
 * higher-level clients.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GuardrailResultsImpl,
  GuardrailsBaseClient,
  prepareRequest,
  type StageGuardrails,
} from '../../base-client';
import { PIIConfig, PIIEntity, pii } from '../../checks/pii';
import { GuardrailExecutionError, GuardrailTripwireTriggered } from '../../exceptions';
import type {
  GuardrailLLMContext,
  GuardrailResult,
  Message,
  TextInput,
  TextOnlyMessageArray,
} from '../../types';

// Removed unused interface

interface MockPipeline {
  stages: string[];
  config: Record<string, unknown>;
}

// Interface for response with guardrail results
interface ResponseWithGuardrailResults {
  guardrail_results: {
    output: GuardrailResult[];
  };
}

class TestGuardrailsClient extends GuardrailsBaseClient {
  public setContext(ctx: GuardrailLLMContext): void {
    (this as unknown as { context: GuardrailLLMContext }).context = ctx;
  }

  public setGuardrails(guardrails: StageGuardrails): void {
    (this as unknown as { guardrails: StageGuardrails }).guardrails = guardrails;
  }

  public setPipeline(pipeline: MockPipeline): void {
    (this as unknown as { pipeline: MockPipeline }).pipeline = pipeline;
  }

  protected createDefaultContext(): GuardrailLLMContext {
    return { guardrailLlm: {} as unknown as import('openai').OpenAI };
  }

  protected overrideResources(): void {
    // Not needed for unit tests
  }
}

const createGuardrail = (
  name: string,
  implementation: (
    ctx: GuardrailLLMContext,
    text: TextInput
  ) => GuardrailResult | Promise<GuardrailResult>,
  metadata?: Record<string, unknown>
): unknown => ({
  definition: {
    name,
    mediaType: 'text/plain', // Ensure test guardrails have proper media type
    metadata: metadata || {},
  },
  config: {},
  run: vi.fn(implementation),
  ensureAsync: vi.fn(),
});

describe('GuardrailsBaseClient helpers', () => {
  let client: TestGuardrailsClient;

  beforeEach(() => {
    client = new TestGuardrailsClient();
    client.setContext({ guardrailLlm: {} as unknown as import('openai').OpenAI });
    client.setGuardrails({
      pre_flight: [],
      input: [],
      output: [],
    });
  });

  describe('extractLatestUserTextMessage', () => {
    it('returns the latest user message and index for string content', () => {
      const messages: Message[] = [
        { role: 'system', content: 'hi' },
        { role: 'user', content: ' first ' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: ' second ' },
      ];

      const [text, index] = client.extractLatestUserTextMessage(messages);

      expect(text).toBe('second');
      expect(index).toBe(3);
    });

    it('handles responses API content parts', () => {
      const messages: Message[] = [
        { role: 'user', content: [{ type: 'text' as const, text: 'hello' }] },
        {
          role: 'user',
          content: [
            { type: 'text' as const, text: 'part1' },
            { type: 'text' as const, text: 'part2' },
          ],
        },
      ];

      const [text, index] = client.extractLatestUserTextMessage(messages);

      expect(text).toBe('part1 part2');
      expect(index).toBe(1);
    });

    it.each(['text', 'input_text', 'output_text', 'summary_text'])(
      'preserves original indices and extraction for %s in mixed histories',
      (type) => {
        const messages: Message[] = [
          { role: 'user', content: 'earlier' },
          { role: 'assistant', content: [] },
          { role: 'user', content: [{ type: 'input_image', image_url: 'fixture' }] },
          {
            role: 'user',
            content: [
              { type, text: ' latest ' },
              { type: 'input_image', image_url: 'fixture' },
              { type, text: 'message ' },
            ],
          },
          { role: 'user', content: '   ' },
          { role: 'user', content: [{ type: 'input_image', image_url: 'fixture' }] },
        ];

        expect(client.extractLatestUserTextMessage(messages)).toEqual(['latest  message', 3]);
      }
    );

    it('returns empty string when no user messages exist', () => {
      const messages: Message[] = [{ role: 'assistant', content: 'hi' }];
      const [text, index] = client.extractLatestUserTextMessage(messages);
      expect(text).toBe('');
      expect(index).toBe(-1);
    });
  });

  describe('applyPreflightModifications', () => {
    it('masks detected PII in string inputs', () => {
      const results: GuardrailResult[] = [
        {
          tripwireTriggered: false,
          info: {
            checked_text: 'Reach me at alice@example.com',
            detected_entities: {
              EMAIL: ['alice@example.com'],
            },
          },
        },
      ];

      const masked = client.applyPreflightModifications(
        'Reach me at alice@example.com',
        results
      ) as string;

      expect(masked).toBe('Reach me at <EMAIL>');
    });

    it('masks detected PII in the latest user message with structured content', () => {
      const messages: Message[] = [
        { role: 'assistant', content: 'hello' },
        {
          role: 'user',
          content: [
            { type: 'text' as const, text: 'Call me at 123-456-7890' },
            { type: 'text' as const, text: 'or email alice@example.com' },
          ],
        },
      ];

      const results: GuardrailResult[] = [
        {
          tripwireTriggered: false,
          info: {
            checked_text: 'Call me at 123-456-7890 or email alice@example.com',
            detected_entities: {
              PHONE: ['123-456-7890'],
              EMAIL: ['alice@example.com'],
            },
          },
        },
      ];

      const masked = client.applyPreflightModifications(messages, results) as Message[];
      const [, latestMessage] = masked;

      expect((latestMessage.content as { type: string; text: string }[])[0].text).toBe(
        'Call me at <PHONE>'
      );
      expect((latestMessage.content as { type: string; text: string }[])[1].text).toBe(
        'or email <EMAIL>'
      );
      // Ensure assistant message unchanged
      expect(masked[0]).toEqual(messages[0]);
    });

    it('returns original payload when no detected entities exist', () => {
      const data = 'Nothing to mask';
      const result = client.applyPreflightModifications(data, []);
      expect(result).toBe(data);
    });
  });

  describe('runStageGuardrails', () => {
    const baseResult = {
      tripwireTriggered: false,
      info: {},
    };

    beforeEach(() => {
      client.setGuardrails({
        pre_flight: [
          createGuardrail('Test Guard', async () => ({ ...baseResult })) as unknown as Parameters<
            typeof client.setGuardrails
          >[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });
    });

    it('executes guardrails and annotates info metadata', async () => {
      const results = await client.runStageGuardrails('pre_flight', 'payload');

      expect(results).toHaveLength(1);
      expect(results[0].info).toMatchObject({
        stage_name: 'pre_flight',
        guardrail_name: 'Test Guard',
      });
    });

    it('keeps separate stage decisions when a custom check reuses its result', async () => {
      const shared = { tripwireTriggered: false, info: { detail: 'original' } };
      const guard = createGuardrail('Shared', (_ctx, text) => {
        shared.tripwireTriggered = text === 'blocked';
        shared.info.detail = text;
        return shared;
      }) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });

      const [input] = await client.runStageGuardrails('input', 'blocked', undefined, true);
      const [output] = await client.runStageGuardrails('output', 'safe');
      expect(input).toMatchObject({
        tripwireTriggered: true,
        info: { stage_name: 'input', detail: 'blocked' },
      });
      expect(output).toMatchObject({
        tripwireTriggered: false,
        info: { stage_name: 'output', detail: 'safe' },
      });
      expect(shared.info).toEqual({ detail: 'safe' });
    });

    it('provides stage metadata before reading a custom decision or failure', async () => {
      const failure = new Error('output failed');
      const result = {
        info: {} as GuardrailResult['info'],
        get tripwireTriggered() {
          return this.info.stage_name === 'input';
        },
        get executionFailed() {
          return this.info.stage_name === 'output';
        },
        get originalException() {
          return this.info.stage_name === 'output' ? failure : new Error('wrong stage');
        },
      };
      const guard = createGuardrail('Computed', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });
      await expect(client.runStageGuardrails('input', 'text')).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      await expect(client.runStageGuardrails('output', 'text')).rejects.toBe(failure);
      expect(result.info).toEqual({});
    });

    it.each([false, true])(
      'honors the original stage setter with a frozen or writable result (frozen=%s)',
      async (frozen) => {
        const result = {
          details: { flagged: true } as GuardrailResult['info'],
          get info() {
            return this.details;
          },
          set info(value) {
            this.details = value;
          },
          get tripwireTriggered() {
            return this.details.stage_name === 'output' && this.details.flagged === true;
          },
        };
        if (frozen) Object.freeze(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        await expect(client.runStageGuardrails('output', 'text')).rejects.toBeInstanceOf(
          frozen ? TypeError : GuardrailTripwireTriggered
        );
        if (frozen) expect(result.details).toEqual({ flagged: true });
        else expect(result.details).toMatchObject({ flagged: true, stage_name: 'output' });
      }
    );

    it('detaches metadata updated in place by a custom setter', async () => {
      const details: GuardrailResult['info'] = { text: 'safe' };
      const result = Object.freeze({
        details,
        get info() {
          return this.details;
        },
        set info(value) {
          Object.assign(this.details, value);
        },
        get tripwireTriggered() {
          return this.details.text === 'private';
        },
        toJSON() {
          return this.tripwireTriggered ? '<hidden>' : this.details.text;
        },
      });
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      const [first] = await client.runStageGuardrails('output', 'first');
      details.text = 'private';
      const [second] = await client.runStageGuardrails('output', 'last', undefined, true);
      expect(JSON.stringify([first, second])).toBe('["safe","<hidden>"]');
      expect(details).toMatchObject({ text: 'private', stage_name: 'output' });
      expect(first.info).not.toBe(details);
    });

    it('detaches aliases to the assigned record when the getter returns copies', async () => {
      let writes = 0;
      const result = {
        tripwireTriggered: false,
        details: {} as GuardrailResult['info'],
        get alias() {
          return this.details;
        },
        get info() {
          return { ...this.details };
        },
        set info(next) {
          writes++;
          this.details = next;
        },
        toJSON() {
          return this.tripwireTriggered ? '<hidden>' : this.details.input_text;
        },
      };
      const guard = createGuardrail('Custom', (_ctx, text) => {
        result.details.input_text = text;
        result.tripwireTriggered = text === 'private';
        return result;
      }) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      const [first] = await client.runStageGuardrails('output', 'public');
      const [second] = await client.runStageGuardrails('output', 'private', undefined, true);
      expect(writes).toBe(2);
      expect(JSON.stringify([first, second])).toBe('["public","<hidden>"]');
      expect(first).toHaveProperty('alias.input_text', 'public');
      expect(Reflect.get(first, 'alias')).toBe(Reflect.get(first, 'details'));
    });

    it.each([true, false])(
      'waits for the stage before reading cached decisions and masks (strict=%s)',
      async (strict) => {
        class Details {
          [key: string]: unknown;
          #flagged?: boolean;
          #masked?: string;
          detected_entities = {};
          constructor(readonly input_text: string) {}
          get flagged() {
            this.#flagged ??= this.stage_name === 'input' && this.input_text === 'blocked';
            return this.#flagged;
          }
          get checked_text() {
            this.#masked ??= this.stage_name === 'pre_flight' ? '<ID>' : this.input_text;
            return this.#masked;
          }
        }
        class Result {
          #details: Details;
          constructor(text: string) {
            this.#details = new Details(text);
          }
          get info(): GuardrailResult['info'] {
            return this.#details;
          }
          set info(next) {
            Object.assign(this.#details, next);
          }
          get tripwireTriggered() {
            return this.#details.flagged;
          }
        }
        const guard = createGuardrail(
          'Custom',
          (_ctx, text) => new Result(text)
        ) as StageGuardrails['input'][number];
        client.raiseGuardrailErrors = strict;
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        await expect(prepareRequest(client, 'blocked', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect((await prepareRequest(client, 'safe', false, undefined)).data).toBe('safe');
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        expect((await prepareRequest(client, 'private', false, undefined)).data).toBe('<ID>');
      }
    );

    it.each([
      ['setter', true],
      ['setter', false],
      ['writable', true],
      ['writable', false],
    ] as const)(
      'does not cache a decision on a failed %s metadata read (strict=%s)',
      async (kind, strict) => {
        let ready = false;
        let writes = 0;
        let reads = 0;
        const cause = new Error('flag unavailable');
        class Result {
          #cached?: boolean;
          #details: GuardrailResult['info'] = {
            get flagged() {
              if (!ready) throw cause;
              return true;
            },
          };
          get info() {
            return this.#details;
          }
          set info(next) {
            writes++;
            this.#details = next;
          }
          get executionFailed() {
            reads++;
            return false;
          }
          get tripwireTriggered() {
            reads++;
            this.#cached ??= this.info.stage_name === 'input' && this.info.flagged === true;
            return this.#cached;
          }
        }
        const result = new Result();
        if (kind === 'writable')
          Object.defineProperty(result, 'info', {
            value: result.info,
            writable: true,
          });
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.raiseGuardrailErrors = strict;
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toThrow(
          strict ? cause : 'Guardrail decision unavailable'
        );
        expect(writes).toBe(0);
        expect(reads).toBe(0);
        ready = true;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(writes).toBe(kind === 'setter' ? 1 : 0);
        expect(reads).toBe(2);
      }
    );

    it.each([true, false])(
      'keeps a readable boolean decision after a diagnostic fails (positive=%s)',
      async (positive) => {
        const guard = createGuardrail('Custom', () => ({
          info: {
            get detail() {
              throw new Error('unavailable');
            },
          },
          tripwireTriggered: positive,
        })) as StageGuardrails['input'][number];
        client.raiseGuardrailErrors = false;
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        const request = prepareRequest(client, 'text', false, undefined);
        if (positive) await expect(request).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
        else
          expect((await request).inputResults[0]).toMatchObject({
            tripwireTriggered: false,
            executionFailed: true,
          });
      }
    );

    it('does not cache preflight text before a successful stage assignment', async () => {
      let ready = false;
      let reads = 0;
      const cause = new Error('detail unavailable');
      class Details {
        [key: string]: unknown;
        #text?: string;
        detected_entities = {};
        constructor() {
          Object.defineProperty(this, 'detail', {
            enumerable: true,
            get() {
              if (!ready) throw cause;
              return 'ok';
            },
          });
        }
        get checked_text() {
          reads++;
          this.#text ??= this.stage_name === 'pre_flight' ? '<ID>' : 'private';
          return this.#text;
        }
      }
      const details = new Details();
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        get info(): GuardrailResult['info'] {
          return details;
        },
        set info(next) {
          details.stage_name = next.stage_name;
        },
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      await expect(prepareRequest(client, 'private', false, undefined)).rejects.toBe(cause);
      client.raiseGuardrailErrors = false;
      await expect(prepareRequest(client, 'private', true, undefined)).rejects.toBeInstanceOf(
        GuardrailExecutionError
      );
      expect(reads).toBe(0);
      ready = true;
      expect((await prepareRequest(client, 'private', false, undefined)).data).toBe('<ID>');
      expect(reads).toBe(1);
    });

    it('supplies enumerable SDK fields to a spreading stage setter', async () => {
      class Details {
        [key: string]: unknown;
        get stage_name() {
          return 'initial';
        }
      }
      const result = {
        details: new Details() as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          this.details = { ...next };
        },
        get tripwireTriggered() {
          return this.info.stage_name === 'output';
        },
      };
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      await expect(client.runStageGuardrails('output', 'text')).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      expect(result.info.stage_name).toBe('output');
    });

    it.each(['replace', 'delete'])(
      'retains a setter redaction on an alias to the old info object (%s)',
      async (action) => {
        class Result {
          tripwireTriggered = false;
          audit: GuardrailResult['info'] = { input_text: 'private' };
          #current = this.audit;
          get info() {
            return this.#current;
          }
          set info(next) {
            this.audit = this.#current;
            if (action === 'replace') this.audit.input_text = '<hidden>';
            else delete this.audit.input_text;
            next.input_text = '<hidden>';
            this.#current = next;
          }
        }
        const result = new Result();
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        const [first] = await client.runStageGuardrails('input', 'first');
        const redacted = JSON.stringify(result);
        expect(redacted).not.toContain('private');
        result.audit.input_text = 'later';
        await client.runStageGuardrails('input', 'second');
        expect(JSON.stringify(first)).toBe(redacted);
        if (action === 'delete') expect(first).not.toHaveProperty('audit.input_text');
      }
    );

    it.each(['own', 'inherited', 'getter'])(
      'preserves an %s backing field with a stage setter',
      async (kind) => {
        const details = {
          flagged: false,
          set stage_name(value: string) {
            this.flagged = value === 'output';
          },
        };
        const record = {
          details,
          get info(): GuardrailResult['info'] {
            return this.details;
          },
          set info(value) {
            Object.assign(this.details, value);
          },
          get tripwireTriggered() {
            return this.details.flagged;
          },
        };
        if (kind === 'getter') Object.defineProperty(record, 'details', { get: () => details });
        const result = kind === 'inherited' ? Object.create(record) : record;
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        await expect(client.runStageGuardrails('output', 'text')).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(details.flagged).toBe(true);
      }
    );

    it.each(['plain', 'proxy', 'inherited'])(
      'lets a %s info setter compare its original and annotated metadata',
      async (kind) => {
        const result = {
          tripwireTriggered: false,
          details: { flagged: true } as GuardrailResult['info'],
          get info() {
            return this.details;
          },
          set info(next) {
            if (this.details === next || this.details.stage_name === next.stage_name) return;
            this.details = next;
            this.tripwireTriggered = next.stage_name === 'output' && next.flagged === true;
          },
        };
        const target = kind === 'inherited' ? Object.create(result) : result;
        const guard = createGuardrail('Custom', () =>
          kind === 'plain' ? target : new Proxy(target, {})
        ) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        await expect(client.runStageGuardrails('output', 'text')).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(target.details).toMatchObject({ flagged: true, stage_name: 'output' });
      }
    );

    it.each(['plain', 'proxy', 'inherited', 'getter'])(
      'keeps %s metadata aliases separate across calls without a setter',
      async (kind) => {
        const details = { text: 'safe' };
        const record = {
          info: details,
          details,
          tripwireTriggered: false,
          toJSON() {
            return this.tripwireTriggered ? '<hidden>' : this.details.text;
          },
        };
        if (kind === 'getter') Object.defineProperty(record, 'details', { get: () => details });
        const result = kind === 'inherited' ? Object.create(record) : record;
        const guard = createGuardrail('Custom', () =>
          kind === 'proxy' ? new Proxy(result, {}) : result
        ) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        const [first] = await client.runStageGuardrails('output', 'first');
        result.tripwireTriggered = true;
        details.text = 'private';
        const [second] = await client.runStageGuardrails('output', 'last', undefined, true);
        expect(JSON.stringify([first, second])).toBe('["safe","<hidden>"]');
      }
    );

    it.each(['plain', 'proxy', 'inherited', 'hidden'])(
      'captures %s diagnostic text with its decision',
      async (kind) => {
        let payload = 'public';
        const details = Object.defineProperty({}, 'checked_text', { get: () => payload });
        const record = {
          tripwireTriggered: false,
          info: details as GuardrailResult['info'],
          get input_text() {
            return payload;
          },
          toJSON() {
            if (this.tripwireTriggered) return '<hidden>';
            return kind === 'hidden' ? this.info.checked_text : this.input_text;
          },
        };
        const result = kind === 'inherited' ? Object.create(record) : record;
        const guard = createGuardrail('Custom', () =>
          kind === 'proxy' ? new Proxy(result, {}) : result
        ) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        const [first] = await client.runStageGuardrails('output', payload);
        payload = 'private';
        result.tripwireTriggered = true;
        const [second] = await client.runStageGuardrails('output', payload, undefined, true);
        expect(JSON.stringify([first, second])).toBe('["public","<hidden>"]');
      }
    );

    it.each([true, false])(
      'keeps inherited metadata visibility (enumerable=%s)',
      async (enumerable) => {
        const defaults = Object.defineProperty({}, 'info', {
          value: { confidence: 0.93 },
          writable: true,
          enumerable,
        });
        const result = Object.assign(Object.create(defaults), { tripwireTriggered: true });
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        const [stored] = await client.runStageGuardrails('input', 'text', undefined, true);
        expect(stored.info).toMatchObject({ stage_name: 'input', confidence: 0.93 });
        expect(JSON.parse(JSON.stringify(stored)).info).toEqual(
          enumerable ? stored.info : undefined
        );
        expect(Object.getOwnPropertyDescriptor(result, 'info')).toBeUndefined();
      }
    );

    it('uses ordinary stage assignment during a decision with inherited hidden info', async () => {
      class Result {
        declare info: GuardrailResult['info'];
        get tripwireTriggered(): boolean {
          const fields = { ...this };
          return fields.info?.stage_name === 'input' && fields.info.flagged === true;
        }
      }
      Object.defineProperty(Result.prototype, 'info', { value: { flagged: true }, writable: true });
      const result = new Result();
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      const [reported] = await client.runStageGuardrails('input', 'text', undefined, true);
      expect(JSON.parse(JSON.stringify(reported))).not.toHaveProperty('info');
      expect(Object.hasOwn(result, 'info')).toBe(false);
    });

    it.each(['closure', 'receiver', 'inherited', 'proxy'])(
      'preserves the original %s for ordinary computed decisions',
      async (kind) => {
        const blocked = new WeakSet<object>();
        const original: GuardrailResult['info'] = {};
        const record = {
          info: original,
          get tripwireTriggered(): boolean {
            return kind === 'closure'
              ? blocked.has(result) && result.info.stage_name === 'input'
              : blocked.has(this) && this.info.stage_name === 'input';
          },
        };
        const result =
          kind === 'inherited'
            ? Object.create(record)
            : kind === 'proxy'
              ? new Proxy(record, {})
              : record;
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        await expect(client.runStageGuardrails('input', 'text')).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(result.info).toBe(original);
        expect(Object.getOwnPropertyDescriptor(result, 'info') !== undefined).toBe(
          kind !== 'inherited'
        );
        expect(original).toEqual({});
        blocked.delete(result);
        const [safe] = await client.runStageGuardrails('input', 'text');
        expect(safe.tripwireTriggered).toBe(false);
      }
    );

    it.each(['frozen', 'setter'])(
      'keeps a positive identity-based decision on a %s receiver',
      async (kind) => {
        const blocked = new WeakSet<object>();
        const decision = {
          info: {},
          get tripwireTriggered() {
            return blocked.has(this);
          },
        };
        const result =
          kind === 'frozen'
            ? Object.freeze(decision)
            : Object.create(decision, {
                details: { value: {}, writable: true },
                info: {
                  get() {
                    return this.details;
                  },
                  set(value) {
                    this.details = value;
                  },
                },
              });
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        for (const strict of [true, false]) {
          client.raiseGuardrailErrors = strict;
          await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
            GuardrailTripwireTriggered
          );
        }
        if (kind === 'setter') expect(result.info.stage_name).toBe('input');
        else expect(result.info).toEqual({});
      }
    );

    it('accepts an inherited boolean decision with frozen metadata', async () => {
      const record = Object.create({ tripwireTriggered: false });
      const result = Object.freeze(Object.assign(record, { info: Object.freeze({}) }));
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [retained] = await client.runStageGuardrails('input', 'text');
      expect(retained.tripwireTriggered).toBe(false);
      expect(retained.executionFailed).toBeFalsy();
    });

    it.each([true, false])(
      'stops when a frozen getter cannot see identity and stage together (strict=%s)',
      async (strict) => {
        const blocked = new WeakSet<object>();
        const result = Object.freeze({
          info: {} as GuardrailResult['info'],
          get tripwireTriggered() {
            return blocked.has(this) && this.info.stage_name === 'input';
          },
        });
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toThrow(
          'Guardrail decision unavailable'
        );
        const [reported] = await client.runStageGuardrails('input', 'text', undefined, true, false);
        expect(reported.executionFailed).toBe(true);
        expect(result.info).toEqual({});
      }
    );

    it.each([true, false])(
      'uses private state and receiver identity after a successful setter (strict=%s)',
      async (strict) => {
        const allowed = new WeakSet<object>();
        class Result {
          #flagged = false;
          details: GuardrailResult['info'] = {};
          get info() {
            return this.details;
          }
          set info(value) {
            this.details = value;
          }
          get executionFailed() {
            return this.#flagged && this.info.stage_name === 'output';
          }
          get tripwireTriggered() {
            return this.info.stage_name === 'input' && (!allowed.has(this) || this.#flagged);
          }
        }
        const result = new Result();
        const original = result.info;
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        client.raiseGuardrailErrors = strict;
        allowed.add(result);
        const { inputResults } = await prepareRequest(client, 'text', false, undefined);
        expect(inputResults[0]).toMatchObject({ tripwireTriggered: false, executionFailed: false });
        allowed.delete(result);
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(result.info.stage_name).toBe('input');
        expect(original).toEqual({});
      }
    );

    it.each([true, false])(
      'honors cache invalidation on a nonextensible result (strict=%s)',
      async (strict) => {
        const cached = Symbol('cached');
        const blocked = new WeakSet<object>();
        class Result {
          details: GuardrailResult['info'] = {};
          [cached]?: boolean = false;
          get info() {
            return this.details;
          }
          set info(next) {
            this.details = next;
            delete this[cached];
          }
          get tripwireTriggered() {
            return this[cached] ?? blocked.has(this);
          }
        }
        const result = Object.preventExtensions(new Result());
        const original = result.info;
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        expect(result[cached]).toBeUndefined();
        expect(result.info.stage_name).toBe('input');
        expect(original).toEqual({});
      }
    );

    it.each(['info', 'details'] as const)(
      'checks the current stage via %s on the original receiver after a setter',
      async (field) => {
        const blocked = new WeakSet<object>();
        const result = {
          details: {} as GuardrailResult['info'],
          get info() {
            return this.details;
          },
          set info(value) {
            this.details = value;
          },
          get tripwireTriggered() {
            return blocked.has(this) && this[field].stage_name === 'input';
          },
        };
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });
        await expect(client.runStageGuardrails('input', 'text')).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        const [safe] = await client.runStageGuardrails('output', 'text');
        expect(safe.tripwireTriggered).toBe(false);
        expect(result.info.stage_name).toBe('output');
        expect(result.details).toBe(result.info);
        expect(Object.getOwnPropertyDescriptor(result, 'info')?.set).toBeDefined();
      }
    );

    it.each([true, false])(
      'keeps the original receiver and its in-place stage update together (strict=%s)',
      async (strict) => {
        const blocked = new WeakSet<object>();
        const details: GuardrailResult['info'] = { detail: 'initial' };
        const result = Object.freeze({
          details,
          get info() {
            return this.details;
          },
          set info(value) {
            Object.assign(this.details, value);
          },
          get tripwireTriggered(): boolean {
            return blocked.has(this) && result.info.stage_name === 'input';
          },
        });
        blocked.add(result);
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        const [safe] = await client.runStageGuardrails('output', 'text');
        expect(safe.tripwireTriggered).toBe(false);
        expect(result.info).toBe(details);
        expect(details).toMatchObject({ detail: 'initial', stage_name: 'output' });
      }
    );

    it.each([true, false])(
      'keeps inherited diagnostics out of the decision metadata (strict=%s)',
      async (strict) => {
        class Details {
          [key: string]: unknown;
          get skipped() {
            return this.stage_name !== 'input';
          }
          get confidence() {
            return 0.95;
          }
        }
        class Result {
          #blocked = true;
          info: GuardrailResult['info'] = new Details();
          get tripwireTriggered() {
            return this.#blocked && this.info.stage_name === 'input' && !this.info.skipped;
          }
        }
        const result = new Result();
        const original = result.info;
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
          GuardrailTripwireTriggered
        );
        const [reported] = await client.runStageGuardrails('input', 'text', undefined, true);
        expect(reported.tripwireTriggered).toBe(true);
        expect(reported.info.confidence).toBe(0.95);
        expect(result.info).toBe(original);
        expect(original.stage_name).toBeUndefined();
      }
    );

    it.each([
      ['hidden', 'setter'],
      ['inherited', 'setter'],
      ['hidden', 'writable'],
      ['inherited', 'writable'],
    ])('keeps omitted %s text out of a %s result and its JSON', async (kind, mode) => {
      class Details {
        [key: string]: unknown;
        checked_text = '<hidden>';
        get input_text() {
          return 'private';
        }
        toJSON() {
          return this.checked_text;
        }
      }
      const result = {
        tripwireTriggered: false,
        details: new Details() as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          delete next.input_text;
          this.details = next;
        },
        toJSON() {
          return { text: this.info.input_text ?? this.info.checked_text };
        },
      };
      if (kind === 'hidden')
        Object.defineProperty(result.details, 'input_text', { value: 'private' });
      if (mode === 'writable')
        Object.defineProperty(result, 'info', { value: result.details, writable: true });
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [reported] = await client.runStageGuardrails('input', 'text');
      expect(reported.info.input_text).toBeUndefined();
      expect(JSON.stringify(reported.info)).toBe('"<hidden>"');
      expect(JSON.stringify(reported)).toBe('{"text":"<hidden>"}');
    });

    it('keeps a verified mask when the setter retires the old serializer', async () => {
      class Details {
        [key: string]: unknown;
        #retired = false;
        input_text = 'private';
        retire() {
          this.#retired = true;
        }
        get toJSON() {
          if (this.#retired) throw new Error('retired');
          return () => '<hidden>';
        }
      }
      const makeResult = () => ({
        tripwireTriggered: false,
        details: new Details() as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          if (this.details instanceof Details) this.details.retire();
          next.detected_entities = { ID: ['private'] };
          this.details = next;
        },
      });
      const guard = createGuardrail('Custom', makeResult) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      for (const strict of [true, false]) {
        client.raiseGuardrailErrors = strict;
        for (const suppress of [true, false]) {
          const request = await prepareRequest(client, 'private', suppress, undefined);
          expect(request.data).toBe('<ID>');
          expect(request.preflightResults[0].executionFailed).toBeFalsy();
          expect(JSON.stringify(request.preflightResults)).not.toContain('private');
        }
      }
    });

    it('keeps diagnostic serialization when a setter accepts the stage record', async () => {
      class Details {
        [key: string]: unknown;
        input_text = 'private';
        get skipped() {
          return true;
        }
        toJSON() {
          return '<hidden>';
        }
      }
      const result = {
        tripwireTriggered: false,
        details: new Details() as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          this.tripwireTriggered = !next.skipped;
          this.details = next;
        },
      };
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [reported] = await client.runStageGuardrails('input', 'text', undefined, true);
      expect(reported.tripwireTriggered).toBe(true);
      expect(JSON.stringify(reported.info)).toBe('"<hidden>"');
    });

    it.each([true, false])(
      'enforces private decisions with the current stage (strict=%s)',
      async (strict) => {
        class Result {
          #blocked = true;
          info: GuardrailResult['info'] = {};
          get tripwireTriggered() {
            return this.#blocked && this.info.stage_name === 'output';
          }
        }
        const result = new Result();
        const original = result.info;
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });
        await expect(
          client.runStageGuardrails('output', 'text', undefined, false, strict)
        ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
        const [blocked] = await client.runStageGuardrails(
          'output',
          'text',
          undefined,
          true,
          strict
        );
        const [allowed] = await client.runStageGuardrails(
          'input',
          'text',
          undefined,
          false,
          strict
        );
        expect(blocked.tripwireTriggered).toBe(true);
        expect(allowed.tripwireTriggered).toBe(false);
        expect(allowed.executionFailed).toBeFalsy();
        expect(result.info).toBe(original);
        expect(original).toEqual({});
      }
    );

    it('preserves a private execution failure and restores the original metadata', async () => {
      const cause = new Error('failed');
      class Result {
        #failure = cause;
        info: GuardrailResult['info'] = {};
        get executionFailed() {
          return Boolean(this.#failure) && this.info.stage_name === 'output';
        }
        get originalException() {
          return this.#failure;
        }
        get tripwireTriggered(): boolean {
          throw new Error('unavailable');
        }
      }
      const result = new Result();
      const original = result.info;
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      await expect(client.runStageGuardrails('output', 'text')).rejects.toBe(cause);
      expect(result.info).toBe(original);
      expect(original).toEqual({});
    });

    it.each([true, false])('preserves a private tripwire (frozen=%s)', async (frozen) => {
      class Result {
        #blocked = true;
        info = {};
        get tripwireTriggered() {
          return this.#blocked;
        }
      }
      const result = new Result();
      if (frozen) Object.freeze(result);
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(
        client.runStageGuardrails('input', 'text', undefined, false, false)
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    });

    it('does not turn an annotated getter error into a negative decision', async () => {
      const cause = new TypeError('decision unavailable');
      class Result {
        info: GuardrailResult['info'] = {};
        get tripwireTriggered() {
          if (this.info.stage_name === 'output') throw cause;
          return false;
        }
      }
      const result = Object.freeze(new Result());
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      await expect(client.runStageGuardrails('output', 'text')).rejects.toBe(cause);
      await expect(
        client.runStageGuardrails('output', 'text', undefined, false, false)
      ).rejects.toThrow('Guardrail decision unavailable');
      const [reported] = await client.runStageGuardrails('output', 'text', undefined, true, false);
      expect(reported.executionFailed).toBe(true);
      expect(reported.originalException).toBe(cause);
    });

    it('preserves both decisions and masks with a private metadata setter', async () => {
      class Result {
        #info: GuardrailResult['info'] = { detected_entities: { ID: ['private'] } };
        get info() {
          return this.#info;
        }
        set info(value) {
          this.#info = value;
        }
        tripwireTriggered = true;
      }
      const result = new Result();
      const original = result.info;
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [guard] });
      await expect(
        client.runStageGuardrails('output', 'text', undefined, false, false)
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      result.tripwireTriggered = false;
      client.raiseGuardrailErrors = false;
      for (const suppress of [true, false]) {
        const { data } = await prepareRequest(client, 'private', suppress, undefined);
        expect(data).toBe('<ID>');
      }
      expect(result.info.stage_name).toBe('pre_flight');
      expect(original.stage_name).toBeUndefined();
    });

    it('captures proxy decisions and redacting diagnostics while the original is staged', async () => {
      const record = {
        info: {} as GuardrailResult['info'],
        tripwireTriggered: false,
        get input_text(): string {
          return record.info.stage_name === 'input' ? '<hidden>' : 'private';
        },
      };
      const result = new Proxy(record, {
        get(target, key, receiver) {
          if (key === 'tripwireTriggered') return target.info.stage_name === 'input';
          return Reflect.get(target, key, receiver);
        },
      });
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      const [checked] = await client.runStageGuardrails('input', 'text', undefined, true);
      expect(checked).toHaveProperty('input_text', '<hidden>');
      expect(JSON.stringify(checked)).not.toContain('private');
      expect(result.info).toEqual({});
    });

    it.each(['merge', 'replace', 'partial'])(
      'keeps the decision on the original instance across stages with a %s setter',
      async (kind) => {
        const cause = new Error('unsupported output');
        const writes: unknown[] = [];
        class Result {
          #details: GuardrailResult['info'] = { stage_name: 'input', guardrail_name: 'Filter' };
          #blocked = true;
          get info() {
            return this.#details;
          }
          set info(next) {
            writes.push(next.stage_name);
            if (this.#details.stage_name === next.stage_name) return;
            if (kind !== 'merge') {
              for (const key of Object.keys(this.#details)) {
                if (!(key in next)) delete this.#details[key];
              }
            }
            Object.assign(this.#details, next);
            const options = { media_type: 'text/plain', ...next };
            this.#blocked = options.stage_name === 'input' && options.media_type === 'text/plain';
            if (kind === 'partial' && next.stage_name === 'output') throw cause;
          }
          get tripwireTriggered() {
            return this.#blocked;
          }
        }
        const result = new Result();
        const guard = (name: string) =>
          createGuardrail(name, () => result) as StageGuardrails['input'][number];
        client.setGuardrails({
          pre_flight: kind === 'partial' ? [] : [guard('Monitor')],
          input: [guard('Filter')],
          output: [guard('Monitor')],
        });
        for (const strict of [true, false]) {
          client.raiseGuardrailErrors = strict;
          writes.length = 0;
          if (kind === 'partial') {
            await expect(
              client.runStageGuardrails('output', 'text', undefined, false, strict)
            ).rejects.toThrow(strict ? cause : 'Guardrail decision unavailable');
          }
          await expect(prepareRequest(client, 'text', false, undefined)).rejects.toBeInstanceOf(
            GuardrailTripwireTriggered
          );
          expect(writes).toEqual([kind === 'partial' ? 'output' : 'pre_flight', 'input']);
          expect(result.tripwireTriggered).toBe(true);
        }
      }
    );

    it.each(['freeze', 'seal', 'lock stage'])(
      'retains earlier decisions when a setter locks the assigned metadata (%s)',
      async (kind) => {
        class Result {
          #info: GuardrailResult['info'] = {};
          get info() {
            return this.#info;
          }
          set info(next) {
            if (!next.stage_name) throw new Error('unexpected extra assignment');
            if (kind === 'freeze') Object.freeze(next);
            else if (kind === 'seal') Object.seal(next);
            else Object.defineProperty(next, 'stage_name', { writable: false });
            this.#info = next;
          }
          get tripwireTriggered() {
            return this.info.stage_name === 'input';
          }
        }
        const result = new Result();
        const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [guard] });
        const [blocked] = await client.runStageGuardrails('input', 'blocked', undefined, true);
        const [safe] = await client.runStageGuardrails('output', 'safe');
        expect(blocked).toMatchObject({ tripwireTriggered: true, info: { stage_name: 'input' } });
        expect(safe).toMatchObject({ tripwireTriggered: false, info: { stage_name: 'output' } });
        expect(result.info.stage_name).toBe('output');
      }
    );

    it('stops dispatch when a frozen setter rejects its own instance', async () => {
      const blocked = new WeakSet<object>();
      const cause = new TypeError('unverifiable');
      const result = Object.freeze({
        tripwireTriggered: false,
        details: {} as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          if (blocked.has(this)) throw cause;
          Object.assign(this.details, next);
        },
      });
      blocked.add(result);
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      for (const strict of [true, false]) {
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toThrow(
          strict ? cause : 'Guardrail decision unavailable'
        );
        expect(result.details).toEqual({});
      }
    });

    it('retains a verified tripwire and redaction without replaying a custom setter', async () => {
      const writes: unknown[] = [];
      class Result {
        #details: GuardrailResult['info'] = {};
        get info() {
          return this.#details;
        }
        set info(next) {
          writes.push(next.stage_name);
          if (!next.stage_name) throw new Error('invalid stage');
          this.#details = { ...next, detected_entities: { ID: ['private'] } };
        }
        get tripwireTriggered() {
          return this.info.stage_name === 'pre_flight';
        }
      }
      const result = new Result();
      const guard = createGuardrail(
        'Custom',
        () => result
      ) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const { data, preflightResults } = await prepareRequest(client, 'private', true, undefined);
      expect(data).toBe('<ID>');
      expect(preflightResults[0].tripwireTriggered).toBe(true);
      expect(preflightResults[0].executionFailed).toBeFalsy();
      await expect(prepareRequest(client, 'private', false, undefined)).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      expect(writes).toEqual(['pre_flight', 'pre_flight']);
    });

    it('stops dispatch if a private stage setter fails after a partial assignment', async () => {
      const cause = new Error('private setter failed');
      class Result {
        #info: GuardrailResult['info'] = {};
        tripwireTriggered = false;
        writes = 0;
        get info() {
          return this.#info;
        }
        set info(next) {
          this.writes++;
          this.#info = next;
          throw cause;
        }
      }
      const result = new Result();
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      for (const strict of [true, false]) {
        client.raiseGuardrailErrors = strict;
        await expect(prepareRequest(client, 'text', false, undefined)).rejects.toThrow(
          strict ? cause : 'Guardrail decision unavailable'
        );
        expect(result.info.stage_name).toBe('input');
      }
      expect(result.writes).toBe(2);
    });

    it('honors getter-backed tripwires on frozen custom results', async () => {
      class Decision {
        get tripwireTriggered() {
          return true;
        }
        info = Object.freeze({ detail: 'blocked' });
      }
      const result = Object.freeze(new Decision());
      const guard = createGuardrail('Frozen', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(client.runStageGuardrails('input', 'text')).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      expect(result.info).toEqual({ detail: 'blocked' });
    });

    it('reads preflight metadata once and leaves the prepared text writable', async () => {
      const read = vi.fn(() => 'original').mockReturnValueOnce('masked');
      const info = Object.freeze({
        detected_entities: {},
        get checked_text() {
          return read();
        },
      });
      const guard = createGuardrail('Contains PII', () => ({
        tripwireTriggered: false,
        info,
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', 'original');
      expect(client.applyPreflightModifications('original', results)).toBe('masked');
      results[0].info.checked_text = 'prepared';
      expect(read).toHaveBeenCalledOnce();
    });

    it('preserves custom masking and serialization on preflight metadata', async () => {
      class Masked {
        [key: string]: unknown;
        input_text = 'private';
        get detected_entities() {
          return {};
        }
        get checked_text() {
          return 'masked';
        }
        toJSON() {
          return '<redacted>';
        }
      }
      const info = new Masked();
      const guard = createGuardrail('Contains PII', () => ({
        tripwireTriggered: false,
        info,
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', 'private');
      expect(client.applyPreflightModifications('private', results)).toBe('masked');
      expect(JSON.stringify(results)).not.toContain('private');
      expect(results[0].info).not.toBe(info);
    });

    it('preserves redacted preflight text when a proxy also hides field presence', async () => {
      const info = new Proxy(
        { checked_text: 'private', detected_entities: {} },
        {
          get: (target, key) => (key === 'checked_text' ? undefined : Reflect.get(target, key)),
          has: (target, key) => key !== 'checked_text' && Reflect.has(target, key),
        }
      );
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info,
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', 'safe');
      expect(client.applyPreflightModifications('safe', results)).toBe('safe');
      expect(JSON.stringify(results)).not.toContain('private');
    });

    it.each([
      'success',
      'failed',
      'hidden',
      'in-place',
      'irreversible',
      'unavailable',
      'replacement',
    ])('retains a mask generated by the stage setter (%s)', async (kind) => {
      const cause = new Error('mask unavailable');
      class Mask {
        [key: string]: unknown;
        detected_entities = {};
        get checked_text() {
          return '<hidden>';
        }
      }
      const first = {
        tripwireTriggered: false,
        details: (kind === 'replacement' ? new Mask() : {}) as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          if (kind === 'replacement') {
            this.details = Object.assign(new Mask(), next);
            return;
          }
          if (kind === 'in-place' || kind === 'irreversible') {
            next.detected_entities = {};
            this.details = Object.defineProperty(next, 'checked_text', {
              value: '<hidden>',
              configurable: kind === 'in-place',
            });
            return;
          }
          this.details = Object.defineProperty({ ...next, detected_entities: {} }, 'checked_text', {
            enumerable: kind !== 'hidden',
            get() {
              if (kind === 'unavailable') throw cause;
              return '<hidden>';
            },
          });
        },
        get executionFailed() {
          if (kind === 'failed') throw new Error('unavailable');
          return false;
        },
      };
      const checks = [createGuardrail('First', () => first)] as StageGuardrails['pre_flight'];
      client.setGuardrails({ pre_flight: checks, input: [], output: [] });
      const input = 'private example';
      if (kind === 'unavailable') {
        await expect(client.runStageGuardrails('pre_flight', input)).rejects.toBe(cause);
        return;
      }
      const results = await client.runStageGuardrails('pre_flight', input, undefined, false, false);
      if (kind === 'in-place' || kind === 'irreversible') {
        expect(first.info.checked_text).toBe('<hidden>');
        expect(results[0].executionFailed).toBeFalsy();
      }
      if (kind !== 'failed')
        results.push({
          tripwireTriggered: false,
          info: { detected_entities: {}, checked_text: 'private <hidden>' },
        });
      expect(client.applyPreflightModifications(input, results)).toBe('<hidden>');
    });

    it.each([true, false])(
      'reads masks created while deciding on writable metadata (strict=%s)',
      async (strict) => {
        const result = {
          info: {} as GuardrailResult['info'],
          get tripwireTriggered() {
            this.info.detected_entities = { ID: ['private'] };
            this.info.checked_text = '<ID>';
            return false;
          },
        };
        const guard = createGuardrail(
          'Custom',
          () => result
        ) as StageGuardrails['pre_flight'][number];
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        client.raiseGuardrailErrors = strict;
        expect((await prepareRequest(client, 'private', false, undefined)).data).toBe('<ID>');
        expect(
          (await prepareRequest(client, [{ role: 'user', content: 'private' }], false, undefined))
            .data
        ).toEqual([{ role: 'user', content: '<ID>' }]);
        expect(result.info).toEqual({});
      }
    );

    it.each(['merge', 'replace'])(
      'keeps the current redaction when a %s setter throws after writing it',
      async (kind) => {
        const cause = new Error('annotation failed');
        let label = 'first';
        class Result {
          #details: GuardrailResult['info'] = {};
          tripwireTriggered = false;
          writes = 0;
          get info() {
            return this.#details;
          }
          set info(next) {
            this.writes++;
            const masked = {
              ...next,
              detected_entities: { ID: [label === 'first' ? 'alpha' : 'beta'] },
              checked_text: `${label} <ID>`,
            };
            if (kind === 'merge') Object.assign(this.#details, masked);
            else this.#details = masked;
            if (label === 'second') throw cause;
          }
        }
        const result = new Result();
        const guard = createGuardrail(
          'Custom',
          () => result
        ) as StageGuardrails['pre_flight'][number];
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        client.raiseGuardrailErrors = false;
        const first = await prepareRequest(client, 'first alpha', true, undefined);
        label = 'second';
        const second = await prepareRequest(client, 'second beta', true, undefined);
        expect(second.data).toBe('second <ID>');
        expect(second.preflightResults[0].executionFailed).toBe(true);
        expect(second.preflightResults[0].originalException).toBe(cause);
        expect(JSON.stringify(second.preflightResults)).not.toMatch(/beta|second <ID>/);
        expect(first.preflightResults[0].info.checked_text).toBe('first <ID>');
        expect(result.writes).toBe(2);
        await expect(prepareRequest(client, 'second beta', false, undefined)).rejects.toThrow(
          'Guardrail decision unavailable'
        );
        client.raiseGuardrailErrors = true;
        await expect(prepareRequest(client, 'second beta', true, undefined)).rejects.toBe(cause);
      }
    );

    it.each(['own', 'inherited'])(
      'does not recover an %s hidden mask from metadata replaced by the setter',
      async (kind) => {
        for (const messages of [false, true]) {
          let first = true;
          const result = {
            tripwireTriggered: false,
            details: {} as GuardrailResult['info'],
            get info() {
              return this.details;
            },
            set info(next) {
              next.detected_entities = first ? { ID: ['secret'] } : {};
              if (first) {
                const owner = kind === 'own' ? next : {};
                Object.defineProperty(owner, 'checked_text', { value: 'first <ID>' });
                if (kind === 'inherited') Object.setPrototypeOf(next, owner);
              }
              this.details = next;
            },
          };
          const guard = createGuardrail(
            'Custom',
            () => result
          ) as StageGuardrails['pre_flight'][number];
          client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
          const input = (text: string): string | Message[] =>
            messages ? [{ role: 'user', content: text }] : text;
          const before = await prepareRequest(client, input('first secret'), false, undefined);
          first = false;
          const after = await prepareRequest(client, input('second public'), false, undefined);
          expect(before.data).toEqual(input('first <ID>'));
          expect(before.preflightResults[0].info.checked_text).toBe('first <ID>');
          expect(after.data).toEqual(input('second public'));
          expect(after.preflightResults[0].info.checked_text).toBeUndefined();
        }
      }
    );

    it.each([
      ['checked_text', 'setter'],
      ['checked_text', 'decision'],
      ['detected_entities', 'setter'],
      ['detected_entities', 'decision'],
    ])(
      'keeps a deleted %s mask from exposing a previous prototype value after a %s',
      async (key, kind) => {
        const previous = {
          checked_text: 'previous <ID>',
          detected_entities: { ID: ['public'] },
          input_text: 'previous',
          token_usage: 99,
        };
        const info: GuardrailResult['info'] = Object.assign(Object.create(previous), {
          checked_text: 'fresh <ID>',
          detected_entities: {},
          input_text: 'current',
          token_usage: 1,
        });
        function removeFields(record: GuardrailResult['info']) {
          delete record[key];
          delete record.input_text;
          delete record.token_usage;
        }
        function toJSON(this: GuardrailResult) {
          return { text: this.info.input_text };
        }
        const result =
          kind === 'decision'
            ? {
                info,
                toJSON,
                get tripwireTriggered() {
                  removeFields(this.info);
                  return false;
                },
              }
            : {
                tripwireTriggered: false,
                details: info,
                toJSON,
                get info() {
                  return this.details;
                },
                set info(next) {
                  removeFields(next);
                  this.details = next;
                },
              };
        const guard = createGuardrail(
          'Custom',
          () => result
        ) as StageGuardrails['pre_flight'][number];
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        const request = await prepareRequest(client, 'public', false, undefined);
        expect(request.data).toBe('public');
        expect(request.preflightResults[0].info[key]).toBeUndefined();
        expect(request.preflightResults[0].info.input_text).toBeUndefined();
        expect(request.preflightResults[0].info.token_usage).toBeUndefined();
        expect(JSON.stringify(request.preflightResults)).toBe('[{}]');
      }
    );

    it.each(['text', 'input_text'] as const)(
      'applies normalized multi-word masks across %s parts',
      async (type) => {
        const guard = createGuardrail('Custom', () =>
          Object.freeze({
            tripwireTriggered: false,
            info: { detected_entities: { NAME: ['Jane\u00a0Doe'] }, checked_text: '<NAME>' },
          })
        ) as StageGuardrails['pre_flight'][number];
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        const input: Message[] = [
          {
            role: 'user',
            content: [
              { type, text: 'Jane' },
              { type, text: 'Doe' },
            ],
          },
        ];
        const request = await prepareRequest(client, input, false, undefined);
        expect(request.data).toEqual([
          {
            role: 'user',
            content: [
              { type, text: '<NAME>' },
              { type, text: '<NAME>' },
            ],
          },
        ]);
      }
    );

    it.each(['checked_text', 'guardrail_name'])(
      'combines a partial mask with a working check when %s cannot be read',
      async (key) => {
        const literal = { detected_entities: { NAME: ['beta'] }, checked_text: 'alpha <NAME>' };
        const replacement = { detected_entities: {}, checked_text: '<ID> beta' };
        const partialText = key === 'guardrail_name';
        const makeResult = () => ({
          tripwireTriggered: false,
          details: {} as GuardrailResult['info'],
          get info() {
            return this.details;
          },
          set info(next) {
            this.details = Object.defineProperty(
              {
                ...next,
                ...(partialText ? replacement : literal),
              },
              key,
              {
                get() {
                  throw new Error('unavailable');
                },
              }
            );
          },
        });
        const partial = createGuardrail('Partial', makeResult);
        const working = createGuardrail('Working', () => ({
          tripwireTriggered: false,
          info: partialText ? literal : replacement,
        }));
        client.raiseGuardrailErrors = false;
        for (const checks of [
          [partial, working],
          [working, partial],
        ]) {
          client.setGuardrails({
            pre_flight: checks as StageGuardrails['pre_flight'],
            input: [],
            output: [],
          });
          expect((await prepareRequest(client, 'alpha beta', true, undefined)).data).toBe(
            '<ID> <NAME>'
          );
        }
      }
    );

    it('checks partial masks on the actual outgoing message', async () => {
      const makeResult = () => ({
        tripwireTriggered: false,
        details: {} as GuardrailResult['info'],
        get info() {
          return this.details;
        },
        set info(next) {
          this.details = {
            ...next,
            detected_entities: {},
            checked_text: '<ID>',
            get guardrail_name(): string {
              throw new Error('unavailable');
            },
          };
        },
      });
      const guard = createGuardrail('Custom', makeResult) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      client.raiseGuardrailErrors = false;
      expect((await prepareRequest(client, 'private', true, undefined)).data).toBe('<ID>');
      await expect(
        prepareRequest(client, [{ role: 'user', content: 'private' }], true, undefined)
      ).rejects.toThrow('Cannot verify preflight replacement');
    });

    it.each(['assign', 'read', 'spread', 'hidden', 'decision', 'status'])(
      'never sends a previous replacement after a failed preflight %s',
      async (kind) => {
        let fail = false;
        class Result {
          #details: GuardrailResult['info'] = {};
          get tripwireTriggered() {
            if (fail && kind === 'decision') throw new Error('decision failed');
            return false;
          }
          get executionFailed() {
            if (fail && kind === 'status') throw new Error('status failed');
            return false;
          }
          get info() {
            return this.#details;
          }
          set info(next) {
            if (fail && (kind === 'assign' || kind === 'hidden'))
              throw new Error('assignment failed');
            if (fail && (kind === 'decision' || kind === 'status')) {
              this.#details = next;
              return;
            }
            this.#details = {
              ...next,
              detected_entities: { ID: ['alpha'] },
              checked_text: 'first <ID>',
            };
            if (fail && kind === 'read')
              Object.defineProperty(this, 'info', {
                get() {
                  throw new Error('read failed');
                },
              });
          }
        }
        const result = new Result();
        const guard = createGuardrail(
          'Custom',
          () => result
        ) as StageGuardrails['pre_flight'][number];
        client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
        client.raiseGuardrailErrors = false;
        expect((await prepareRequest(client, 'first alpha', true, undefined)).data).toBe(
          'first <ID>'
        );
        fail = true;
        if (kind === 'spread')
          Object.defineProperty(result.info, 'shouldMask', {
            enumerable: true,
            get() {
              throw new Error('mask unavailable');
            },
          });
        if (kind === 'hidden')
          Object.defineProperty(result.info, 'checked_text', { enumerable: false });
        await expect(prepareRequest(client, 'second beta', true, undefined)).rejects.toThrow(
          GuardrailExecutionError
        );
      }
    );

    it('keeps masks private when an unrelated diagnostic prevents assignment', async () => {
      const info = Object.defineProperties(
        {
          get detail() {
            throw new Error('unavailable');
          },
        },
        {
          detected_entities: { value: { ID: ['private'] } },
          checked_text: { value: 'safe <ID>' },
        }
      );
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info,
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      client.raiseGuardrailErrors = false;
      const request = await prepareRequest(client, 'safe private', false, undefined);
      expect(request.data).toBe('safe <ID>');
      expect(request.preflightResults[0].info.checked_text).toBe('safe <ID>');
      expect(JSON.stringify(request.preflightResults)).not.toMatch(/private|safe <ID>/);
    });

    it('retains explicit masks when a second metadata field throws', async () => {
      const cause = new Error('optional mask unavailable');
      class Details {
        [key: string]: unknown;
        detected_entities = { ID: ['private'] };
        get checked_text(): string {
          throw cause;
        }
      }
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info: Object.freeze(new Details()),
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const results = await client.runStageGuardrails(
        'pre_flight',
        'private',
        undefined,
        false,
        false
      );
      expect(client.applyPreflightModifications('private', results)).toBe('<ID>');
      expect(results[0].originalException).toBe(cause);
      expect(results[0].executionFailed).toBe(true);
      expect(JSON.stringify(results)).not.toContain('private');
      results.push({
        tripwireTriggered: false,
        info: { detected_entities: { NAME: ['example'] }, checked_text: 'private <NAME>' },
      });
      expect(client.applyPreflightModifications('private example', results)).toBe('<ID> <NAME>');
    });

    it.each(['frozen', 'proxy', 'failed', 'unchanged'])(
      'keeps valid masks and rejects an unverifiable overlap with %s results',
      async (kind) => {
        const input = 'private example';
        const first = {
          tripwireTriggered: false,
          info: {
            detected_entities: kind === 'unchanged' ? {} : { NAME: ['example'] },
            checked_text: kind === 'unchanged' ? input : 'private <NAME>',
            get detail() {
              if (kind === 'failed') throw new Error('unavailable');
              return 'ok';
            },
          },
        };
        if (kind === 'frozen' || kind === 'proxy') Object.freeze(first);
        const checks = [
          createGuardrail('First', () => (kind === 'proxy' ? new Proxy(first, {}) : first)),
          createGuardrail('Second', () => ({
            tripwireTriggered: false,
            info: { detected_entities: {}, checked_text: '<masked>' },
          })),
        ] as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        const results = await client.runStageGuardrails(
          'pre_flight',
          input,
          undefined,
          false,
          false
        );
        if (kind === 'unchanged') {
          expect(client.applyPreflightModifications(input, results)).toBe('<masked>');
        } else {
          // A replacement that removes the matched literal could also
          // retain part of it. Require evidence of the complete redaction.
          expect(() => client.applyPreflightModifications(input, results)).toThrow(
            GuardrailExecutionError
          );
          results[1].info.checked_text = 'private <NAME>';
          expect(client.applyPreflightModifications(input, results)).toBe('private <NAME>');
        }
      }
    );

    it.each([true, false])(
      'applies disjoint masks from frozen and writable checks (map=%s)',
      async (map) => {
        const checks = [
          createGuardrail('First', () =>
            Object.freeze({
              tripwireTriggered: false,
              info: { detected_entities: { ID: ['private'] } },
            })
          ),
          createGuardrail('Second', () => ({
            tripwireTriggered: false,
            info: {
              detected_entities: map ? { NAME: ['example'] } : {},
              checked_text: 'private <NAME>',
            },
          })),
        ] as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        const input = 'private example';
        const results = await client.runStageGuardrails('pre_flight', input);
        expect(client.applyPreflightModifications(input, results)).toBe('<ID> <NAME>');
      }
    );

    it.each(['alone', 'literal', 'omitted'])(
      'applies a frozen text-only mask to its own turn (%s)',
      async (kind) => {
        const literal = kind === 'literal';
        const input = 'token sample';
        const checks = [
          createGuardrail('Text', (_ctx, text) =>
            Object.freeze({
              tripwireTriggered: false,
              info: {
                ...(kind === 'omitted' ? {} : { detected_entities: {} }),
                checked_text: String(text).replace('token', '<MASKED>'),
              },
            })
          ),
        ];
        if (literal)
          checks.push(
            createGuardrail('Literal', () => ({
              tripwireTriggered: false,
              info: { detected_entities: { ID: ['sample'] } },
            }))
          );
        client.setGuardrails({
          pre_flight: checks as StageGuardrails['pre_flight'],
          input: [],
          output: [],
        });
        const expected = literal ? '<MASKED> <ID>' : '<MASKED> sample';
        const single = await prepareRequest(client, input, false, undefined);
        expect(single.data).toBe(expected);
        const messages: Message[] = [
          { role: 'user', content: '  token sample  ' },
          { role: 'assistant', content: 'response' },
          { role: 'user', content: 'next' },
        ];
        const history = await prepareRequest(client, messages, false, undefined);
        expect(history.data).toEqual([
          { role: 'user', content: `  ${expected}  ` },
          { role: 'assistant', content: 'response' },
          { role: 'user', content: 'next' },
        ]);
        const part = { type: 'input_text', text: input };
        const image = { type: 'input_image', image_url: 'fixture' };
        const parts = await prepareRequest(
          client,
          [{ role: 'user', content: [part, image] }],
          false,
          undefined
        );
        expect(parts.data).toEqual([
          { role: 'user', content: [{ ...part, text: expected }, image] },
        ]);
        await expect(
          prepareRequest(client, [{ role: 'user', content: [part, image, part] }], false, undefined)
        ).rejects.toThrow('multiple text parts');
        const other: Message[] = [{ role: 'user', content: 'next' }];
        expect(client.applyPreflightModifications(other, single.preflightResults)).toEqual(other);
      }
    );

    it.each(['literal', 'text'])(
      'stops when a replacement changes a PII mask (frozen=%s)',
      async (frozen) => {
        const email = 'alice+tag@example.org';
        const text = `Contact ${email}`;
        const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], block: false });
        const checks = [
          createGuardrail('Contains PII', async (_ctx, input) => {
            const result = await pii({}, input, config);
            return frozen === 'literal' ? Object.freeze(result) : result;
          }),
          createGuardrail('Custom', (_ctx, input) => {
            const result = {
              tripwireTriggered: false,
              info: { detected_entities: {}, checked_text: input.replace('+tag', '') },
            };
            return frozen === 'text' ? Object.freeze(result) : result;
          }),
        ] as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        const inputs: (string | Message[])[] = [
          text,
          [{ role: 'user', content: text }],
          [{ role: 'user', content: [{ type: 'input_text', text }] }],
        ];
        for (const strict of [true, false]) {
          client.raiseGuardrailErrors = strict;
          for (const input of inputs) {
            await expect(prepareRequest(client, input, false, undefined)).rejects.toBeInstanceOf(
              GuardrailExecutionError
            );
          }
        }
      }
    );

    it.each([false, true])(
      'combines frozen text replacements only when they agree (same=%s)',
      async (same) => {
        const input = 'alpha beta';
        const checks = ['<KEY> beta', same ? '<KEY> beta' : 'alpha <ID>'].map((checked_text, i) =>
          createGuardrail(String(i), () =>
            Object.freeze({ tripwireTriggered: false, info: { checked_text } })
          )
        ) as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        const inputs: (string | Message[])[] = [input, [{ role: 'user', content: input }]];
        for (const data of inputs) {
          const request = prepareRequest(client, data, false, undefined);
          if (same) expect(JSON.stringify((await request).data)).toContain('<KEY> beta');
          else await expect(request).rejects.toBeInstanceOf(GuardrailExecutionError);
        }
      }
    );

    it.each(['string', 'text', 'input_text'])(
      'matches literals against untrimmed %s content',
      async (kind) => {
        const text = ' Bob and Bob sample';
        const message = (): Message => ({
          role: 'user',
          content: kind === 'string' ? text : [{ type: kind, text }],
        });
        let overlap = false;
        const checks = [
          createGuardrail('Literal', (_ctx, input) => ({
            tripwireTriggered: false,
            info: { detected_entities: { NAME: input.match(/ Bob/g) } },
          })),
          createGuardrail('Text', (_ctx, input) =>
            Object.freeze({
              tripwireTriggered: false,
              info: {
                checked_text: overlap
                  ? input.replace('Bob', 'Bo')
                  : input.replace('sample', '<SAMPLE>'),
              },
            })
          ),
        ] as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        const { data } = await prepareRequest(client, [message()], false, undefined);
        expect(JSON.stringify(data)).toContain('<NAME> and<NAME> <SAMPLE>');
        overlap = true;
        await expect(prepareRequest(client, [message()], false, undefined)).rejects.toBeInstanceOf(
          GuardrailExecutionError
        );
      }
    );

    it.each([true, false])('keeps literal property names as data (frozen=%s)', async (frozen) => {
      const result = {
        tripwireTriggered: false,
        info: { detected_entities: { ID: ['accountA', '__proto__'] }, checked_text: '<ID> <ID>' },
      };
      const check = createGuardrail('Literal', () =>
        frozen ? Object.freeze(result) : result
      ) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [check], input: [], output: [] });
      const input = 'accountA __proto__';
      expect((await prepareRequest(client, input, false, undefined)).data).toBe('<ID> <ID>');
      expect(
        (await prepareRequest(client, [{ role: 'user', content: input }], false, undefined)).data
      ).toEqual([{ role: 'user', content: '<ID> <ID>' }]);
    });

    it('combines a newly matched property name with an existing text redaction', async () => {
      const input = 'first@example.test __proto__';
      const checks = [
        createGuardrail('Text', () => ({
          tripwireTriggered: false,
          info: { detected_entities: {}, checked_text: '<EMAIL> __proto__' },
        })),
        createGuardrail('User', () => ({
          tripwireTriggered: false,
          info: {
            detected_entities: { USER: ['__proto__'] },
            checked_text: 'first@example.test <USER>',
          },
        })),
      ] as StageGuardrails['pre_flight'];
      client.setGuardrails({ pre_flight: checks, input: [], output: [] });
      const prepared = await prepareRequest(client, input, false, undefined);
      expect(prepared.data).toBe('<EMAIL> <USER>');
      expect(prepared.normalizedConversation[0].content).toBe('<EMAIL> <USER>');
    });

    it.each(['frozen', 'rejected'])(
      'combines recovered masks with working text masks for a %s setter',
      async (kind) => {
        const record = {
          tripwireTriggered: false,
          details: { detected_entities: { ID: ['accountA'] } } as GuardrailResult['info'],
          get info() {
            return this.details;
          },
          set info(value) {
            if (kind === 'rejected') throw new Error('rejected');
            this.details = value;
          },
        };
        if (kind === 'frozen') Object.freeze(record);
        const checks = [
          createGuardrail('ID', () => record),
          createGuardrail('Email', () => ({
            tripwireTriggered: false,
            info: { detected_entities: {}, checked_text: '<EMAIL> accountA' },
          })),
        ] as StageGuardrails['pre_flight'];
        client.setGuardrails({ pre_flight: checks, input: [], output: [] });
        client.raiseGuardrailErrors = false;
        await expect(
          prepareRequest(client, 'first@example.test accountA', false, undefined)
        ).rejects.toThrow('Guardrail decision unavailable');
        const { data } = await prepareRequest(
          client,
          'first@example.test accountA',
          true,
          undefined
        );
        expect(data).toBe('<EMAIL> <ID>');
      }
    );

    it('keeps explicit outer masks when a hidden mapping matches an inner label', async () => {
      const input = 'Secret\u2066Name\u2069';
      const hidden = Object.freeze(
        Object.defineProperty({}, 'detected_entities', {
          value: { ID: ['Name'] },
        })
      );
      const checks = [
        createGuardrail('First', () => ({
          tripwireTriggered: false,
          info: { detected_entities: { ID: [input] }, checked_text: '<ID>' },
        })),
        createGuardrail('Second', () => ({ tripwireTriggered: false, info: hidden })),
      ] as StageGuardrails['pre_flight'];
      client.setGuardrails({ pre_flight: checks, input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', input);
      expect(client.applyPreflightModifications(input, results)).toBe('<ID>');
      const messages: Message[] = [{ role: 'user', content: input }];
      expect(client.applyPreflightModifications(messages, results)).toEqual([
        { role: 'user', content: '<ID>' },
      ]);
    });

    it('preserves inherited mappings passed directly to preflight', () => {
      const first = Object.create({ detected_entities: { ID: ['private'] } });
      const second = { detected_entities: { NAME: ['example'] }, checked_text: 'private <NAME>' };
      const results = [first, second].map((info) => ({ tripwireTriggered: false, info }));
      expect(client.applyPreflightModifications('private example', results)).toBe('<ID> <NAME>');
    });

    it('prefers explicit masked text to an earlier inherited default', async () => {
      class Details {
        [key: string]: unknown;
        detected_entities = {};
        get checked_text() {
          return 'private';
        }
      }
      const checks = [new Details(), { detected_entities: {}, checked_text: 'masked' }].map(
        (info, index) =>
          createGuardrail(String(index), () => ({
            tripwireTriggered: false,
            info,
          })) as StageGuardrails['pre_flight'][number]
      );
      client.setGuardrails({ pre_flight: checks, input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', 'private');
      expect(client.applyPreflightModifications('private', results)).toBe('masked');
    });

    it('keeps a preflight decision without probing for hidden metadata', async () => {
      const info = new Proxy(
        {},
        {
          has() {
            throw new Error('private metadata');
          },
        }
      );
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: true,
        info,
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      await expect(
        client.runStageGuardrails('pre_flight', 'text', undefined, false, false)
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    });

    it('skips an absent inherited mapping and applies other preflight masks', async () => {
      class Details {
        [key: string]: unknown;
        get detected_entities() {
          return undefined;
        }
      }
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info: Object.freeze(new Details()),
      })) as StageGuardrails['pre_flight'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [] });
      const results = await client.runStageGuardrails('pre_flight', 'private');
      expect(client.applyPreflightModifications('private', results)).toBe('private');
      results.push({
        tripwireTriggered: false,
        info: { detected_entities: {}, checked_text: 'masked' },
      });
      expect(client.applyPreflightModifications('private', results)).toBe('masked');
    });

    it.each(['info', 'result'])('keeps the %s serializer selected for each field', async (on) => {
      let privateField = true;
      const serialize = vi.fn(() => '<hidden>');
      const info = Object.freeze({
        detail: 'private',
        get toJSON() {
          return privateField ? serialize : undefined;
        },
      });
      const result = Object.freeze({
        tripwireTriggered: false,
        info: on === 'info' ? info : { detail: 'private' },
        get toJSON() {
          return on === 'result' && privateField ? serialize : undefined;
        },
      });
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      const [first] = await client.runStageGuardrails('output', 'first');
      privateField = false;
      await client.runStageGuardrails('output', 'second');
      expect(serialize).not.toHaveBeenCalled();
      expect(JSON.stringify(on === 'info' ? first.info : first)).toBe('"<hidden>"');
    });

    it('serializes SDK failures without exposing the metadata error', async () => {
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info: {
          get detail(): string {
            throw new Error('private detail');
          },
        },
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [reported] = await client.runStageGuardrails('input', 'first', undefined, true, false);
      const serialized = JSON.stringify(reported);
      expect(JSON.parse(serialized)).toHaveProperty('executionFailed', true);
      expect(serialized).not.toContain('private detail');
      expect(serialized).not.toContain('originalException');
    });

    it('keeps caught errors private even with a predeclared exception field', async () => {
      const cause = Object.assign(new Error('failure'), { detail: 'private' });
      class CheckResult {
        tripwireTriggered = false;
        info = {};
        originalException?: Error;
        get executionFailed(): boolean {
          throw cause;
        }
      }
      const result = new CheckResult();
      Object.defineProperty(result, 'originalException', { value: undefined, enumerable: true });
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [reported] = await client.runStageGuardrails('input', 'first', undefined, true, false);
      expect(reported.originalException).toBe(cause);
      expect(JSON.stringify(reported)).not.toContain('private');
      expect(Object.keys(reported)).not.toContain('originalException');
    });

    it.each(['stage_name', 'toJSON'])('reports a failed %s metadata getter', async (key) => {
      const cause = new Error('private');
      const info = Object.defineProperty({ detail: 'private' }, key, {
        enumerable: true,
        get() {
          throw cause;
        },
      });
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info,
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(client.runStageGuardrails('input', 'first')).rejects.toBe(cause);
      const [reported] = await client.runStageGuardrails('input', 'first', undefined, true, false);
      expect(reported.executionFailed).toBe(true);
      expect(reported.info.stage_name).toBe('input');
      if (key === 'toJSON') expect(JSON.stringify(reported)).not.toContain('private');
    });

    it.each([true, false])(
      'keeps computed token usage separate (inherited=%s)',
      async (inherited) => {
        let total = 3;
        const usage = {
          get token_usage() {
            return { total_tokens: total };
          },
        };
        const info = Object.freeze(inherited ? Object.create(usage) : usage);
        const guard = createGuardrail('Custom', () => ({
          tripwireTriggered: false,
          info,
        })) as StageGuardrails['output'][number];
        client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
        const [first] = await client.runStageGuardrails('output', 'one');
        total = 7;
        const [second] = await client.runStageGuardrails('output', 'another');
        expect(first.info.token_usage).toEqual({ total_tokens: 3 });
        expect(second.info.token_usage).toEqual({ total_tokens: 7 });
      }
    );

    it('does not lose a tripwire when an inherited masking field is unavailable', async () => {
      const failure = new Error('mask unavailable');
      class Details {
        [key: string]: unknown;
        get checked_text(): string {
          throw failure;
        }
      }
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: true,
        info: new Details(),
      })) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [guard], input: [], output: [guard] });
      await expect(client.runStageGuardrails('output', 'text')).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
      await expect(client.runStageGuardrails('pre_flight', 'text')).rejects.toBe(failure);
      await expect(
        client.runStageGuardrails('pre_flight', 'text', undefined, false, false)
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    });

    it('captures enumerable symbol metadata used by a redacting serializer', async () => {
      const redact = Symbol('redact');
      let flagged = true;
      const info = {
        get [redact]() {
          return flagged;
        },
        detail: 'private',
        toJSON() {
          return this[redact] ? '<hidden>' : this.detail;
        },
      };
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: flagged,
        info,
      })) as StageGuardrails['output'][number];
      client.setGuardrails({ pre_flight: [], input: [], output: [guard] });
      const [first] = await client.runStageGuardrails('output', 'first', undefined, true);
      flagged = false;
      await client.runStageGuardrails('output', 'last');
      expect(JSON.stringify(first.info)).toBe('"<hidden>"');
    });

    it('reports an unverifiable frozen status and stops strict requests', async () => {
      const failures = new WeakSet<object>();
      const result = Object.freeze({
        tripwireTriggered: false,
        info: {} as GuardrailResult['info'],
        get executionFailed() {
          return failures.has(this) && this.info.stage_name === 'input';
        },
      });
      failures.add(result);
      const guard = createGuardrail('Custom', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(prepareRequest(client, 'text', false, undefined)).rejects.toThrow(
        'Guardrail execution status unavailable'
      );
      client.raiseGuardrailErrors = false;
      const { inputResults } = await prepareRequest(client, 'text', false, undefined);
      expect(inputResults[0]).toMatchObject({ tripwireTriggered: false, executionFailed: true });
      expect(result.info).toEqual({});
    });

    it('keeps a later failure out of a successful result and its JSON', async () => {
      let cause: Error | undefined;
      const result = Object.seal({
        tripwireTriggered: false,
        info: {},
        get executionFailed() {
          return Boolean(cause);
        },
        get originalException() {
          return cause;
        },
      });
      const guard = createGuardrail(
        'Custom',
        () => result as GuardrailResult
      ) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [success] = await client.runStageGuardrails('input', 'first');
      cause = Object.assign(new Error('failure'), { detail: 'private' });
      await expect(client.runStageGuardrails('input', 'second')).rejects.toBe(cause);
      expect(success.originalException).toBeUndefined();
      expect(JSON.stringify(success)).not.toContain('private');
    });

    it('reports unreadable metadata without invoking a serializer missing its redaction context', async () => {
      const serialize = vi.fn(() => 'private');
      const guard = createGuardrail('Custom', () => ({
        tripwireTriggered: false,
        info: {
          get detail(): string {
            throw new Error('private');
          },
        },
        toJSON: serialize,
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [failure] = await client.runStageGuardrails('input', 'text', undefined, true, false);
      expect(JSON.parse(JSON.stringify(failure))).toMatchObject({ executionFailed: true });
      expect(serialize).not.toHaveBeenCalled();
    });

    it('does not consult optional error diagnostics to enforce a tripwire', async () => {
      const guard = createGuardrail('Blocked', () => ({
        tripwireTriggered: true,
        info: {},
        get originalException(): Error {
          throw new Error('Not an execution failure');
        },
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(
        client.runStageGuardrails('input', 'text', undefined, false, false)
      ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
    });

    it('keeps a positive decision if reading the failure status throws', async () => {
      const failure = new Error('status unavailable');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const guard = createGuardrail('Blocked', () => ({
        tripwireTriggered: true,
        info: {},
        toJSON(this: GuardrailResult) {
          return { cause: this.originalException?.message };
        },
        get executionFailed(): boolean {
          throw failure;
        },
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      try {
        await expect(client.runStageGuardrails('input', 'text')).rejects.toBe(failure);
        await expect(
          client.runStageGuardrails('input', 'text', undefined, false, false)
        ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
        const [reported] = await client.runStageGuardrails('input', 'text', undefined, true, false);
        expect(JSON.stringify(reported)).not.toContain('status unavailable');
        expect(JSON.parse(JSON.stringify(reported))).toHaveProperty('executionFailed', true);
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it('retains a known execution failure when reading the decision throws', async () => {
      const failure = new Error('original');
      let includeCause = true;
      const guard = createGuardrail('Failed', () => ({
        get tripwireTriggered(): boolean {
          throw new Error('unavailable');
        },
        info: { input_text: 'private' },
        toJSON(this: GuardrailResult) {
          return this.tripwireTriggered ? '<hidden>' : this.info.input_text;
        },
        executionFailed: true,
        ...(includeCause && { originalException: failure }),
      })) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(client.runStageGuardrails('input', 'text')).rejects.toBe(failure);
      const [reported] = await client.runStageGuardrails('input', 'text', undefined, true, false);
      expect(reported.originalException).toBe(failure);
      expect(JSON.stringify(reported)).not.toContain('private');
      includeCause = false;
      await expect(client.runStageGuardrails('input', 'text', undefined, true)).rejects.toThrow(
        'Guardrail execution failed'
      );
    });

    it('retains the original failure when a custom check computes its status and cause', async () => {
      const first = new Error('first');
      let cause = first;
      const result = new Proxy(
        { tripwireTriggered: false, info: {} },
        {
          get(target, key, receiver) {
            if (key === 'executionFailed') return true;
            if (key === 'originalException') return cause;
            return Reflect.get(target, key, receiver);
          },
        }
      );
      const guard = createGuardrail('Failed', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(client.runStageGuardrails('input', 'first')).rejects.toBe(first);
      const [reported] = await client.runStageGuardrails('input', 'first', undefined, false, false);
      cause = new Error('second');
      expect(reported.originalException).toBe(first);
      expect(Object.keys(reported)).not.toContain('originalException');
    });

    it('keeps readable tripwires when diagnostics cannot be enumerated', async () => {
      const result = new Proxy(
        { tripwireTriggered: true, info: {} },
        {
          ownKeys() {
            throw new Error('private diagnostics');
          },
        }
      );
      const guard = createGuardrail('Private', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      for (const strict of [true, false]) {
        await expect(
          client.runStageGuardrails('input', 'text', undefined, false, strict)
        ).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
      }
    });

    it.each([true, false])(
      'keeps decisions private if reading info fails (positive=%s)',
      async (positive) => {
        const cause = new Error('private');
        const record = {
          tripwireTriggered: positive,
          get info(): GuardrailResult['info'] {
            throw cause;
          },
        };
        const guard = createGuardrail('Custom', () => record) as StageGuardrails['input'][number];
        client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
        await expect(client.runStageGuardrails('input', 'text')).rejects.toBe(cause);
        await expect(
          client.runStageGuardrails('input', 'text', undefined, false, false)
        ).rejects.toBeInstanceOf(positive ? GuardrailTripwireTriggered : GuardrailExecutionError);
        const [reported] = await client.runStageGuardrails('input', 'text', undefined, true, false);
        expect(reported.tripwireTriggered).toBe(positive);
        expect(reported.originalException).toBe(cause);
        expect(JSON.stringify(reported)).not.toContain('private');
      }
    );

    it('reports primitive JavaScript results as execution failures', async () => {
      // @ts-expect-error JavaScript checks can return a boolean instead of a result.
      const guard = createGuardrail('Invalid', () => true) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      await expect(client.runStageGuardrails('input', 'text')).rejects.toThrow(
        'Invalid guardrail result'
      );
      const [failure] = await client.runStageGuardrails('input', 'text', undefined, false, false);
      expect(failure.executionFailed).toBe(true);
    });

    it('preserves hidden diagnostics and custom serialization in reporting mode', async () => {
      const error = new Error('failed');
      const hidden = Object.defineProperties(
        { tripwireTriggered: false, executionFailed: true, info: {} },
        {
          info: { value: { input_text: 'private' }, enumerable: false },
          originalException: { value: error },
        }
      );
      class Redacted {
        tripwireTriggered = false;
        info = { input_text: 'private' };
        toJSON() {
          return '<redacted>';
        }
      }
      client.setGuardrails({
        pre_flight: [],
        input: [
          createGuardrail('Hidden', () => hidden) as StageGuardrails['input'][number],
          createGuardrail('Redacted', () => new Redacted()) as StageGuardrails['input'][number],
        ],
        output: [],
      });
      const results = await client.runStageGuardrails('input', 'text', undefined, false, false);
      expect(results[0].originalException).toBe(error);
      expect(results[0].info).toMatchObject({ stage_name: 'input', input_text: 'private' });
      expect(JSON.parse(JSON.stringify(results))).toEqual([
        { tripwireTriggered: false, executionFailed: true },
        '<redacted>',
      ]);
    });

    it('keeps proxy serialization lazy and respects redacted fields', async () => {
      const serialize = vi.fn(() => '<redacted>');
      const result = new Proxy(
        { tripwireTriggered: false, info: { detail: 'private' }, note: 'private' },
        {
          get(target, key, receiver) {
            if (key === 'toJSON') return serialize;
            if (key === 'note') return '<hidden>';
            return Reflect.get(target, key, receiver);
          },
        }
      );
      const guard = createGuardrail('Redacted', () => result) as StageGuardrails['input'][number];
      client.setGuardrails({ pre_flight: [], input: [guard], output: [] });
      const [checked] = await client.runStageGuardrails('input', 'text');
      expect(checked).toHaveProperty('note', '<hidden>');
      expect(serialize).not.toHaveBeenCalled();
      expect(JSON.stringify(checked)).toBe('"<redacted>"');
    });

    it('throws GuardrailTripwireTriggered when guardrail reports tripwire', async () => {
      client.setGuardrails({
        pre_flight: [
          createGuardrail('Tripwire', async () => ({
            tripwireTriggered: true,
            info: { reason: 'bad' },
          })) as unknown as Parameters<typeof client.setGuardrails>[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });

      await expect(client.runStageGuardrails('pre_flight', 'payload')).rejects.toBeInstanceOf(
        GuardrailTripwireTriggered
      );
    });

    it('suppresses tripwire errors when suppressTripwire=true', async () => {
      client.setGuardrails({
        pre_flight: [
          createGuardrail('Tripwire', async () => ({
            tripwireTriggered: true,
            info: { reason: 'bad' },
          })) as unknown as Parameters<typeof client.setGuardrails>[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });

      const results = await client.runStageGuardrails('pre_flight', 'payload', undefined, true);
      expect(results).toHaveLength(1);
      expect(results[0].tripwireTriggered).toBe(true);
    });

    it('uses the client error policy unless overridden for the stage', async () => {
      client.setGuardrails({
        pre_flight: [
          createGuardrail('Faulty', async () => {
            throw new Error('boom');
          }) as unknown as Parameters<typeof client.setGuardrails>[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });

      await expect(client.runStageGuardrails('pre_flight', 'payload')).rejects.toThrow('boom');
      const failed = [{ ...baseResult, executionFailed: true }];
      await expect(
        client.runStageGuardrails('pre_flight', 'payload', undefined, false, false)
      ).resolves.toMatchObject(failed);
      client.raiseGuardrailErrors = false;
      await expect(client.runStageGuardrails('pre_flight', 'payload')).resolves.toMatchObject(
        failed
      );
      await expect(
        client.runStageGuardrails('pre_flight', 'payload', undefined, false, true)
      ).rejects.toThrow('boom');
    });

    it('does not drop a failed check if recording its error also fails', async () => {
      const failure = new Error('could not record error');
      const log = vi.spyOn(console, 'error').mockImplementation(() => {
        throw failure;
      });
      client.setGuardrails({
        pre_flight: [],
        input: [
          createGuardrail(
            'Faulty',
            vi.fn().mockRejectedValue(new Error('boom'))
          ) as StageGuardrails['input'][number],
        ],
        output: [],
      });
      try {
        await expect(client.runStageGuardrails('input', 'payload')).rejects.toBe(failure);
      } finally {
        log.mockRestore();
      }
    });

    it('creates a conversation-aware context for prompt injection detection guardrails', async () => {
      const guardrail = createGuardrail(
        'Prompt Injection Detection',
        async () => ({
          tripwireTriggered: false,
          info: { observation: 'ok' },
        }),
        { usesConversationHistory: true }
      );
      client.setGuardrails({
        pre_flight: [
          guardrail as unknown as Parameters<typeof client.setGuardrails>[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });
      const spy = vi.spyOn(
        client as unknown as { createContextWithConversation: () => GuardrailLLMContext },
        'createContextWithConversation'
      );

      await client.runStageGuardrails(
        'pre_flight',
        'payload',
        [{ role: 'user', content: 'hi' }],
        false,
        false
      );

      expect(spy).toHaveBeenCalled();
    });

    it('keeps structured client history independent of the JSON fallback nesting limit', () => {
      const content = JSON.parse(`${'['.repeat(65)}"hello"${']'.repeat(65)}`);
      expect(client.normalizeConversationHistory([{ role: 'user', content }])).toEqual([
        { role: 'user', content: 'hello' },
      ]);
    });

    it('exposes conversation history via getters and properties for conversation-aware guardrails', async () => {
      let capturedContext: GuardrailLLMContext | undefined;
      const guardrail = createGuardrail(
        'Jailbreak',
        async (ctx) => {
          capturedContext = ctx;
          return {
            tripwireTriggered: false,
            info: { observation: 'ok' },
          };
        },
        { usesConversationHistory: true }
      );

      client.setGuardrails({
        pre_flight: [
          guardrail as unknown as Parameters<typeof client.setGuardrails>[0]['pre_flight'][0],
        ],
        input: [],
        output: [],
      });

      await client.runStageGuardrails(
        'pre_flight',
        'payload',
        [{ role: 'user', content: 'hi there' }],
        false,
        false
      );

      expect(capturedContext).toBeDefined();
      const ctx = capturedContext as GuardrailLLMContext & {
        getConversationHistory?: () => unknown[];
        conversationHistory?: unknown[];
      };

      // Verify conversation history is accessible via method
      expect(typeof ctx.getConversationHistory).toBe('function');
      expect(Array.isArray(ctx.getConversationHistory?.())).toBe(true);

      // Verify conversation history is also accessible via direct property access
      expect(Array.isArray(ctx.conversationHistory)).toBe(true);
      expect(ctx.conversationHistory).toEqual(ctx.getConversationHistory?.());
    });
  });

  describe('handleLlmResponse', () => {
    it('appends LLM response to conversation history and returns guardrail results', async () => {
      const conversation: TextOnlyMessageArray = [{ role: 'user', content: 'hi' }];
      const outputResult: GuardrailResult = {
        tripwireTriggered: false,
        info: { message: 'All good' },
      };
      interface MockLLMResponse {
        choices: Array<{
          message: {
            role: string;
            content: string;
          };
        }>;
      }

      const runSpy = vi
        .spyOn(
          client as unknown as { runStageGuardrails: () => Promise<GuardrailResult[]> },
          'runStageGuardrails'
        )
        .mockResolvedValue([outputResult]);

      const llmResponse: MockLLMResponse = {
        choices: [{ message: { role: 'assistant', content: 'All good' } }],
      };

      const response = await (
        client as unknown as {
          handleLlmResponse: (
            llmResponse: unknown,
            inputResults: GuardrailResult[],
            outputResults: GuardrailResult[],
            conversation: TextOnlyMessageArray
          ) => Promise<unknown>;
        }
      ).handleLlmResponse(llmResponse as unknown, [], [], conversation);

      expect(runSpy).toHaveBeenCalledWith(
        'output',
        'All good',
        expect.arrayContaining([
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'All good' },
        ]),
        true,
        false
      );
      expect(
        (response as unknown as ResponseWithGuardrailResults).guardrail_results
      ).toBeInstanceOf(GuardrailResultsImpl);
      expect(
        (response as unknown as ResponseWithGuardrailResults).guardrail_results.output
      ).toEqual([outputResult]);
    });
  });
});

describe('GuardrailResultsImpl token usage', () => {
  it('aggregates usage across all stages', () => {
    const results = new GuardrailResultsImpl(
      [
        {
          tripwireTriggered: false,
          info: {
            guardrail_name: 'Jailbreak',
            token_usage: {
              prompt_tokens: 100,
              completion_tokens: 40,
              total_tokens: 140,
            },
          },
        },
      ],
      [],
      [
        {
          tripwireTriggered: false,
          info: {
            guardrail_name: 'NSFW',
            token_usage: {
              prompt_tokens: 50,
              completion_tokens: 30,
              total_tokens: 80,
            },
          },
        },
      ]
    );

    expect(results.totalTokenUsage).toEqual({
      prompt_tokens: 150,
      completion_tokens: 70,
      total_tokens: 220,
    });
  });

  it('returns null totals when no guardrail reports usage', () => {
    const results = new GuardrailResultsImpl(
      [
        {
          tripwireTriggered: false,
          info: {
            guardrail_name: 'Moderation',
          },
        },
      ],
      [],
      []
    );

    expect(results.totalTokenUsage).toEqual({
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
    });
  });
});

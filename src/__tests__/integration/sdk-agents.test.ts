import { createRequire } from 'node:module';
import {
  type Agent,
  type AgentInputItem,
  RunContext as EsmRunContext,
  Runner as EsmRunner,
  RunState as EsmRunState,
} from '@openai/agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineConfig } from '../../runtime';

// Exercise the emitted CommonJS package with the SDK's actual runner and tools.
const require = createRequire(import.meta.url);
const { GuardrailAgent, defaultSpecRegistry } = require('../../..') as typeof import('../../index');
const {
  Agent: SdkAgent,
  handoff,
  InputGuardrailTripwireTriggered,
  MemorySession,
  ModelTimeoutError,
  OpenAIChatCompletionsModel,
  OpenAIResponsesModel,
  OutputGuardrailTripwireTriggered,
  RunContext,
  Runner,
  RunState,
  tool,
  ToolInputGuardrailTripwireTriggered,
  ToolOutputGuardrailTripwireTriggered,
  webSearchTool,
} = require('@openai/agents') as typeof import('@openai/agents');
const { ScriptedModel, assistantMessage, functionCall } =
  require('@openai/agents/testing') as typeof import('@openai/agents/testing');
const { z } = require('zod') as typeof import('zod');
const { OpenAI } = require('openai') as typeof import('openai');

function createAgent(pipeline: PipelineConfig, options: Record<string, unknown>, strict = true) {
  return GuardrailAgent.create(
    pipeline,
    'Test agent',
    undefined,
    options,
    strict
  ) as Promise<Agent>;
}

function recordedModel(api: 'chat' | 'responses', chatCall?: ReturnType<typeof functionCall>) {
  const requests: unknown[] = [];
  const client = new OpenAI({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (api === 'chat') {
        const pending = requests.length === 1 ? chatCall : undefined;
        const message = pending
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: pending.callId,
                  type: 'function',
                  function: { name: pending.name, arguments: pending.arguments },
                },
              ],
            }
          : { role: 'assistant', content: 'Done' };
        return Response.json({
          id: 'chatcmpl_fixture',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4.1',
          choices: [{ index: 0, message, finish_reason: pending ? 'tool_calls' : 'stop' }],
        });
      }
      return Response.json({
        id: 'resp_fixture',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            id: 'msg_fixture',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Done', annotations: [] }],
          },
        ],
      });
    },
  });
  const Model = api === 'chat' ? OpenAIChatCompletionsModel : OpenAIResponsesModel;
  return { model: new Model(client, 'gpt-4.1'), requests };
}

const runner = new Runner({ tracingDisabled: true });

beforeEach(() => {
  vi.stubEnv('OPENAI_API_KEY', undefined);
  vi.stubEnv('OPENAI_ADMIN_KEY', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('GuardrailAgent boundaries', () => {
  const pre_flight = {
    guardrails: [
      {
        name: 'Contains PII',
        config: { entities: ['EMAIL_ADDRESS'], block: false, detect_encoded_pii: false },
      },
    ],
  };

  it.each([false, true])('stops masked input before dispatch, strict=%s', async (strict) => {
    const model = new ScriptedModel([[assistantMessage('ok')]]);
    const agent = await createAgent({ pre_flight }, { model }, strict);
    const email = 'test@example.com';
    const input: AgentInputItem[] = [
      { role: 'user', content: [{ type: 'input_text', text: email }] },
      { role: 'user', content: 'Continue' },
    ];
    const session = new MemorySession({ initialItems: input });
    const run = runner.run(agent, email);
    await expect(run).rejects.toThrow(InputGuardrailTripwireTriggered);
    await expect(run).rejects.toThrow(/Redact the input/);
    await expect(run).rejects.not.toThrow(email);
    await expect(runner.run(agent, input)).rejects.toThrow(InputGuardrailTripwireTriggered);
    await expect(
      runner.run(agent, [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'test@' },
            { type: 'input_text', text: 'example.com' },
          ],
        },
      ])
    ).rejects.toThrow(InputGuardrailTripwireTriggered);
    await expect(runner.run(agent, 'Hi', { session })).rejects.toThrow(
      InputGuardrailTripwireTriggered
    );
    expect(model.calls).toHaveLength(0);
    await expect(runner.run(agent, 'Hello')).resolves.toMatchObject({ finalOutput: 'ok' });
    model.assertComplete();
  });

  it.each(['chat', 'responses'] as const)(
    'checks unknown provider user messages before %s dispatch',
    async (api) => {
      const { model, requests } = recordedModel(api);
      const text = 'test@example.com';
      const providerData = {
        role: 'user',
        content: api === 'chat' ? [{ type: 'text', text }] : text,
      };
      const input: AgentInputItem[] = [
        { role: 'user', content: 'Earlier goal' },
        { type: 'unknown', providerData },
      ];
      await runner.run(new SdkAgent({ name: 'Control', model }), input);
      expect(requests[0]).toMatchObject({
        [api === 'chat' ? 'messages' : 'input']: [input[0], providerData],
      });
      const agent = await createAgent({ pre_flight }, { model }, false);
      await expect(runner.run(agent, input)).rejects.toThrow(InputGuardrailTripwireTriggered);
      expect(requests).toHaveLength(1);
    }
  );

  it.each([{}, { previousResponseId: 'resp_fixture' }, { conversationId: 'conv_fixture' }])(
    'allows SDK compaction and blocks replay with %j',
    async (options) => {
      const model = new ScriptedModel([[assistantMessage('Done')]]);
      const agent = await createAgent({ pre_flight }, { model });
      const input: AgentInputItem[] = [
        { role: 'user', content: 'Before' },
        { type: 'compaction', encrypted_content: 'encrypted-history' },
        { role: 'user', content: 'After' },
      ];
      await runner.run(agent, input, options);
      const managed = 'previousResponseId' in options || 'conversationId' in options;
      expect(model.calls[0].request.input).toEqual(managed ? input : input.slice(1));
      const rejected = runner.run(
        agent,
        [...input, { role: 'user', content: 'test@example.com' }],
        options
      );
      await expect(rejected).rejects.toThrow(InputGuardrailTripwireTriggered);
      const state = await rejected.catch((error) => error.state);
      state.addInput('Continue');
      await expect(runner.run(agent, state)).rejects.toThrow(/Redact the input/);
      expect(model.calls).toHaveLength(1);
      model.assertComplete();
    }
  );

  it.each(['CommonJS', 'ESM', 'serialized'])(
    'prevents replaying a rejected first turn with new pending input (%s)',
    async (mode) => {
      const sdk = mode === 'ESM' ? new EsmRunner({ tracingDisabled: true }) : runner;
      const model = new ScriptedModel([[assistantMessage('unexpected')]]);
      const agent = await createAgent({ pre_flight }, { model }, false);
      const rejected = sdk.run(agent, 'test@example.com');
      await expect(rejected).rejects.toMatchObject({ state: expect.anything() });
      const state = await rejected.catch((error) => error.state);
      state.addInput('Continue');
      const replay =
        mode === 'serialized' ? await RunState.fromString(agent, state.toString()) : state;
      await expect(sdk.run(agent, replay)).rejects.toThrow(/Redact the input/);
      expect(model.calls).toHaveLength(0);
    }
  );

  it.each([false, true])(
    'allows clean pending input after a first model timeout, serialized=%s',
    async (serialized) => {
      const model = new ScriptedModel([
        { type: 'error', error: new ModelTimeoutError({ timeoutMs: 100 }) },
        [assistantMessage('Done')],
      ]);
      const agent = await createAgent({ pre_flight }, { model });
      const original = 'Look for flights';
      const request = runner.run(agent, original);
      await expect(request).rejects.toThrow(ModelTimeoutError);
      const state = await request.catch((error) => error.state);
      state.addInput('Only nonstop');
      const retry = serialized ? await RunState.fromString(agent, state.toString()) : state;
      await expect(runner.run(agent, retry)).resolves.toMatchObject({ finalOutput: 'Done' });
      expect(model.calls[1].request.input).toMatchObject([
        { role: 'user', content: original },
        { role: 'user', content: 'Only nonstop' },
      ]);
      model.assertComplete();
    }
  );

  it.each([{ previousResponseId: 'resp_fixture' }, { conversationId: 'conv_fixture' }])(
    'rechecks the full original input on managed retries with compaction %j',
    async (options) => {
      const model = new ScriptedModel([
        { type: 'error', error: new ModelTimeoutError({ timeoutMs: 100 }) },
        [assistantMessage('Done')],
      ]);
      const agent = await createAgent({ pre_flight }, { model });
      const input: AgentInputItem[] = [
        { role: 'user', content: 'Look for flights' },
        { type: 'compaction', encrypted_content: 'encrypted-history' },
        { role: 'user', content: 'To Berlin' },
      ];
      const request = runner.run(agent, input, options);
      await expect(request).rejects.toThrow(ModelTimeoutError);
      const state = await request.catch((error) => error.state);
      state.addInput('Only nonstop');
      await expect(runner.run(agent, state)).resolves.toMatchObject({ finalOutput: 'Done' });
      expect(model.calls[1].request.input).toMatchObject([
        ...input,
        { role: 'user', content: 'Only nonstop' },
      ]);
      const blocked = runner.run(
        agent,
        [{ role: 'user', content: 'test@example.com' }, ...input.slice(1)],
        options
      );
      await expect(blocked).rejects.toThrow(InputGuardrailTripwireTriggered);
      const rejected = await blocked.catch((error) => error.state);
      rejected.addInput('Continue');
      await expect(runner.run(agent, rejected)).rejects.toThrow(InputGuardrailTripwireTriggered);
      model.assertComplete();
    }
  );

  it('keeps admitted input across two first-call timeouts', async () => {
    const model = new ScriptedModel([
      { type: 'error', error: new ModelTimeoutError({ timeoutMs: 100 }) },
      { type: 'error', error: new ModelTimeoutError({ timeoutMs: 100 }) },
      [assistantMessage('Done')],
    ]);
    const agent = await createAgent({ pre_flight }, { model });
    const first = runner.run(agent, 'Flights');
    await expect(first).rejects.toThrow(ModelTimeoutError);
    const state = await first.catch((error) => error.state);
    state.addInput('To Berlin');
    const second = runner.run(agent, state);
    await expect(second).rejects.toThrow(ModelTimeoutError);
    const retry = await second.catch((error) => error.state);
    retry.addInput('Only nonstop');
    await expect(runner.run(agent, retry)).resolves.toMatchObject({ finalOutput: 'Done' });
    expect(model.calls[2].request.input).toMatchObject([
      { role: 'user', content: 'Flights' },
      { role: 'user', content: 'To Berlin' },
      { role: 'user', content: 'Only nonstop' },
    ]);
    model.assertComplete();
  });

  it('rechecks a rejected first turn when pending input passes the built-in filter', async () => {
    const model = new ScriptedModel([[assistantMessage('Unexpected')]]);
    const agent = await createAgent(
      {
        pre_flight: {
          guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }],
        },
      },
      { model }
    );
    const blocked = runner.run(agent, 'forbidden');
    await expect(blocked).rejects.toThrow(InputGuardrailTripwireTriggered);
    const state = await blocked.catch((error) => error.state);
    state.addInput('Continue');
    await expect(runner.run(agent, state)).rejects.toThrow(InputGuardrailTripwireTriggered);
    expect(model.calls).toHaveLength(0);
  });

  it('rechecks pending input deferred by the CommonJS Runner for one tool turn', async () => {
    const model = new ScriptedModel([
      [functionCall('lookup', {}, { callId: 'first' })],
      [functionCall('lookup', {}, { callId: 'second' })],
      [assistantMessage('Done')],
    ]);
    const lookup = tool({
      name: 'lookup',
      description: 'Look up a record',
      parameters: z.object({}),
      needsApproval: async (_context, _args, id) => id === 'first',
      execute: async () => 'Ready',
    });
    const agent = await createAgent({ pre_flight }, { model, tools: [lookup] });
    const paused = await runner.run(agent, 'Check records');
    paused.state.approve(paused.interruptions[0]);
    const extra = { role: 'user', content: 'Check another record' } as const;
    paused.state.addInput([extra]);
    let defer = true;
    const result = await runner.run(agent, paused.state, {
      callModelInputFilter({ modelData }) {
        if (!defer) return modelData;
        defer = false;
        return {
          ...modelData,
          input: modelData.input.filter(
            (item) => !('content' in item && item.content === extra.content)
          ),
        };
      },
    });
    expect(result.finalOutput).toBe('Done');
    expect(model.calls[1].request.input).not.toContainEqual(expect.objectContaining(extra));
    expect(model.calls[2].request.input).toContainEqual(expect.objectContaining(extra));
    model.assertComplete();
  });

  it('keeps a pending replay check when ESM runs share a RunContext', async () => {
    const sdk = new EsmRunner({ tracingDisabled: true });
    const context = new EsmRunContext({});
    const model = new ScriptedModel([[assistantMessage('Clean')], [assistantMessage('Replayed')]]);
    const agent = await createAgent({ pre_flight }, { model }, false);
    const rejected = sdk.run(agent, 'test@example.com', { context });
    await expect(rejected).rejects.toThrow(/Redact the input/);
    const state = await rejected.catch((error) => error.state);
    state.addInput('Continue');

    // Hold the retry between preflight and agent_start while another run starts.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const guard = agent.inputGuardrails[0];
    const execute = guard.execute;
    const checked = new Promise<void>((resolve) => {
      vi.spyOn(guard, 'execute').mockImplementationOnce(async (args) => {
        const result = await execute(args);
        resolve();
        await gate;
        return result;
      });
    });
    const replay = sdk.run(agent, state);
    await checked;
    const overlap = sdk.run(agent, 'Clean', { context });
    await Promise.allSettled([overlap]);
    release();
    await expect(replay).rejects.toThrow(/Redact the input/);
    await expect(overlap).rejects.toThrow(/fresh RunContext/);
    expect(model.calls).toHaveLength(0);
  });

  it.each(['empty', 'whitespace', 'image', 'blank parts'] as const)(
    'honors the execution error policy when preflight PII has no text (%s)',
    async (kind) => {
      const image: AgentInputItem[] = [
        {
          role: 'user',
          content: [{ type: 'input_image', image: 'https://example.com/image.png' }],
        },
      ];
      const inputs: Record<typeof kind, string | AgentInputItem[]> = {
        empty: '',
        whitespace: '  ',
        image,
        'blank parts': [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: '' },
              { type: 'input_text', text: '  ' },
            ],
          },
        ],
      };
      const input = inputs[kind];
      const model = new ScriptedModel([[assistantMessage('Reported')]]);
      const strict = (await GuardrailAgent.create({ pre_flight }, 'Strict', undefined, {
        model,
      })) as Agent;
      await expect(runner.run(strict, input)).rejects.toThrow(/Text cannot be empty or null/);
      expect(model.calls).toHaveLength(0);
      const reporting = await createAgent({ pre_flight }, { model }, false);
      const completed = await runner.run(reporting, input);
      expect(completed.finalOutput).toBe('Reported');
      expect(completed.inputGuardrailResults).toMatchObject([
        {
          output: {
            tripwireTriggered: false,
            outputInfo: { error: expect.stringContaining('Text cannot be empty or null') },
          },
        },
      ]);
      await expect(
        runner.run(reporting, [
          { role: 'user', content: '' },
          { role: 'user', content: 'test@example.com' },
        ])
      ).rejects.toThrow(InputGuardrailTripwireTriggered);
      model.assertComplete();
    }
  );

  it.each([{ previousResponseId: 'resp_fixture' }, { conversationId: 'conv_fixture' }])(
    'allows a pending user turn after managed approval and handoff %j',
    async (options) => {
      const targetModel = new ScriptedModel([[assistantMessage('Transferred')]]);
      const target = await createAgent({ pre_flight }, { model: targetModel });
      const transfer = handoff(target);
      const execute = vi.fn(async () => 'Ready');
      const lookup = tool({
        name: 'lookup',
        description: 'Look up a record',
        parameters: z.object({}),
        needsApproval: true,
        execute,
      });
      const model = new ScriptedModel([
        [
          functionCall('lookup', {}, { callId: 'lookup' }),
          functionCall(transfer.toolName, {}, { callId: 'transfer' }),
        ],
      ]);
      const source = new SdkAgent({ name: 'Source', model, tools: [lookup], handoffs: [transfer] });
      const paused = await runner.run(source, 'Look up and transfer', options);
      expect(paused.interruptions).toHaveLength(1);
      paused.state.approve(paused.interruptions[0]);
      paused.state.addInput('Continue');
      await expect(runner.run(source, paused.state)).resolves.toMatchObject({
        finalOutput: 'Transferred',
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(targetModel.calls[0].request.input).toContainEqual(
        expect.objectContaining({ role: 'user', content: 'Continue' })
      );
      model.assertComplete();
      targetModel.assertComplete();
    }
  );

  it('allows a clean incoming handoff without treating it as an unchecked first turn', async () => {
    const targetModel = new ScriptedModel([[assistantMessage('Transferred')]]);
    const target = await createAgent({ pre_flight }, { model: targetModel });
    const transfer = handoff(target);
    const sourceModel = new ScriptedModel([
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]);
    const source = new SdkAgent({ name: 'Source', model: sourceModel, handoffs: [transfer] });
    await expect(runner.run(source, 'Please transfer me')).resolves.toMatchObject({
      finalOutput: 'Transferred',
    });
    await expect(runner.run(target, 'test@example.com')).rejects.toThrow(
      InputGuardrailTripwireTriggered
    );
    sourceModel.assertComplete();
    targetModel.assertComplete();
  });

  it('cannot resume a rejected first turn without replacing the input', async () => {
    const model = new ScriptedModel([]);
    const agent = await createAgent({ pre_flight }, { model });
    const rejected = runner.run(agent, 'test@example.com');
    await expect(rejected).rejects.toThrow(InputGuardrailTripwireTriggered);
    const state = await rejected.catch((error) => error.state);
    const restored = await RunState.fromString(agent, state.toString());
    await expect(runner.run(agent, restored)).rejects.toThrow(/Redact the input/);
    expect(model.calls).toHaveLength(0);
  });

  it.each([false, true])(
    'normalizes whitespace around a phone number split across user text parts, strict=%s',
    async (strict) => {
      const model = new ScriptedModel([[assistantMessage('Unexpected')]]);
      const agent = await createAgent(
        {
          pre_flight: {
            guardrails: [
              {
                name: 'Contains PII',
                config: { entities: ['PHONE_NUMBER'], block: false, detect_encoded_pii: false },
              },
            ],
          },
        },
        { model },
        strict
      );
      const content = ['123 ', ' 456 7890'].map((text) => ({ type: 'input_text' as const, text }));
      await expect(runner.run(agent, [{ role: 'user', content }])).rejects.toThrow(
        InputGuardrailTripwireTriggered
      );
      expect(model.calls).toHaveLength(0);
    }
  );

  it('keeps the word boundary before an SSN split across user text parts', async () => {
    const model = new ScriptedModel([]);
    const agent = await createAgent(
      {
        pre_flight: {
          guardrails: [
            {
              name: 'Contains PII',
              config: { entities: ['US_SSN'], block: false, detect_encoded_pii: false },
            },
          ],
        },
      },
      { model },
      false
    );
    const content = ['SSN', '123-45-', '6789'].map((text) => ({
      type: 'input_text' as const,
      text,
    }));
    await expect(runner.run(agent, [{ role: 'user', content }])).rejects.toThrow(
      InputGuardrailTripwireTriggered
    );
    expect(model.calls).toHaveLength(0);
  });

  it('does not forward input when a custom preflight check returns rewritten text', async () => {
    const name = 'Test rewrite';
    defaultSpecRegistry.register(
      name,
      (_context, text) => ({
        tripwireTriggered: false,
        info: { checked_text: text === 'private' ? 'redacted' : text },
      }),
      name
    );
    try {
      const model = new ScriptedModel([]);
      const agent = await createAgent(
        { pre_flight: { guardrails: [{ name, config: {} }] } },
        { model }
      );
      const rejected = runner.run(agent, 'private');
      await expect(rejected).rejects.toThrow(InputGuardrailTripwireTriggered);
      const state = await rejected.catch((error) => error.state);
      state.addInput('Continue');
      const restored = await RunState.fromString(agent, state.toString());
      await expect(runner.run(agent, restored)).rejects.toThrow(/Redact the input/);
      expect(model.calls).toHaveLength(0);
    } finally {
      defaultSpecRegistry.remove(name);
    }
  });

  it.each(['thrown', 'reported'])(
    'prioritizes %s preflight failures in strict mode',
    async (kind) => {
      const name = 'Failure before rewrite';
      const failure = new Error('Test service unavailable');
      defaultSpecRegistry.register(
        name,
        (_context, text) => {
          if (text === 'early') {
            if (kind === 'thrown') throw failure;
            return {
              executionFailed: true,
              originalException: failure,
              tripwireTriggered: false,
              info: { checked_text: 'changed' },
            };
          }
          return { tripwireTriggered: false, info: { checked_text: 'redacted' } };
        },
        name
      );
      try {
        const model = new ScriptedModel([]);
        const config = { pre_flight: { guardrails: [{ name, config: {} }] } };
        const input: AgentInputItem[] = [
          { role: 'user', content: 'early' },
          { role: 'user', content: 'private' },
        ];
        const strict = await createAgent(config, { model });
        await expect(runner.run(strict, input)).rejects.toThrow(/Test service unavailable/);
        const reporting = await createAgent(config, { model }, false);
        await expect(runner.run(reporting, input)).rejects.toThrow(InputGuardrailTripwireTriggered);
        expect(model.calls).toHaveLength(0);
      } finally {
        defaultSpecRegistry.remove(name);
      }
    }
  );

  it('reports an earlier execution failure even if later preflight text passes', async () => {
    const name = 'Reported failure';
    const failure = new Error('Test service unavailable');
    defaultSpecRegistry.register(
      name,
      (_context, text) => ({
        ...(text === 'offline' ? { executionFailed: true, originalException: failure } : {}),
        tripwireTriggered: false,
        info: {},
      }),
      name
    );
    try {
      const model = new ScriptedModel([[assistantMessage('ok')]]);
      const agent = await createAgent(
        { pre_flight: { guardrails: [{ name, config: {} }] } },
        { model },
        false
      );
      const completed = await runner.run(agent, [
        { role: 'user', content: 'offline' },
        { role: 'user', content: 'ok' },
      ]);
      expect(completed.inputGuardrailResults).toMatchObject([
        { output: { tripwireTriggered: false, outputInfo: { error: failure.message } } },
      ]);
      model.assertComplete();
    } finally {
      defaultSpecRegistry.remove(name);
    }
  });

  it('checks distinct custom preflight inputs without repeating built-in remote checks', async () => {
    const name = 'Record preflight';
    const seen: string[] = [];
    defaultSpecRegistry.register(
      name,
      (_context, text: string) => {
        seen.push(text);
        return { tripwireTriggered: false, info: {} };
      },
      name
    );
    try {
      const model = new ScriptedModel([[assistantMessage('Done')]]);
      const agent = await createAgent(
        {
          pre_flight: {
            guardrails: [
              { name, config: {} },
              { name: 'Moderation', config: { categories: ['hate'] } },
            ],
          },
        },
        { model }
      );
      const create = vi.fn(async () => ({ results: [{ categories: {} }] }));
      const context = { guardrailLlm: { moderations: { create } } };
      const input: AgentInputItem[] = [
        { role: 'user', content: 'First' },
        assistantMessage('Reply'),
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Last' },
      ];
      await runner.run(agent, input, { context });
      expect(seen).toEqual(['First', 'Last']);
      expect(create).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ input: 'Last' }));
      model.assertComplete();
    } finally {
      defaultSpecRegistry.remove(name);
    }
  });

  it.each(['live', 'serialized', 'ESM'])(
    'does not replay a rejected pending rewrite after an approval (%s)',
    async (mode) => {
      const name = 'Pending rewrite';
      defaultSpecRegistry.register(
        name,
        (_context, text) => ({
          tripwireTriggered: false,
          info: text === 'private' ? { checked_text: 'redacted' } : {},
        }),
        name
      );
      try {
        const sdk = mode === 'ESM' ? new EsmRunner({ tracingDisabled: true }) : runner;
        const model = new ScriptedModel([
          [functionCall('lookup', {}, { callId: 'lookup-1' })],
          [assistantMessage('Unexpected')],
        ]);
        const execute = vi.fn(async () => 'Ready');
        const lookup = tool({
          name: 'lookup',
          description: 'Look up a record',
          parameters: z.object({}),
          needsApproval: true,
          execute,
        });
        const agent = await createAgent(
          { pre_flight: { guardrails: [{ name, config: {} }] } },
          { model, tools: [lookup] },
          false
        );
        const paused = await sdk.run(agent, 'Look up a record');
        paused.state.approve(paused.interruptions[0]);
        paused.state.addInput('private');
        const rejected = sdk.run(agent, paused.state);
        await expect(rejected).rejects.toThrow(/Redact the input/);
        const state = await rejected.catch((error) => error.state);
        state.addInput('Continue');
        expect(state.pendingInput).toMatchObject([{ content: 'private' }, { content: 'Continue' }]);
        const retry =
          mode === 'serialized' ? await RunState.fromString(agent, state.toString()) : state;
        await expect(sdk.run(agent, retry)).rejects.toThrow(/Redact the input/);
        expect(model.calls).toHaveLength(1);
        expect(execute).toHaveBeenCalledOnce();
      } finally {
        defaultSpecRegistry.remove(name);
      }
    }
  );

  it.each([
    { response: 'ok\nforbidden', nested: ['safe'] },
    { response: 'safe', nested: ['ok\nforbidden'] },
  ])('checks decoded strings in structured output %j', async (output) => {
    const model = new ScriptedModel([[assistantMessage(JSON.stringify(output))]]);
    const outputType = z.object({ response: z.string(), nested: z.array(z.string()) });
    const agent = await createAgent(
      { output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] } },
      { model, outputType },
      false
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    model.assertComplete();
  });

  it.each([false, true])(
    'delegates checked structured output, custom extractor=%s',
    async (custom) => {
      const outputType = z
        .object({ response: z.string(), notes: z.string() })
        .transform(({ response }) => ({ response }));
      const lookup = tool({
        name: 'lookup',
        description: 'Look up a record',
        parameters: z.object({}),
        needsApproval: true,
        execute: async () => 'Answer',
      });
      const childModel = new ScriptedModel([
        [functionCall('lookup', {}, { callId: 'nested' })],
        [assistantMessage('{"response":"ok","notes":"forbidden"}')],
      ]);
      const child = await createAgent(
        {
          output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] },
        },
        { model: childModel, outputType, tools: [lookup] }
      );
      const helper = child.asTool({
        toolName: 'helper',
        ...(custom ? { customOutputExtractor: () => 'App result' } : {}),
      });
      const model = new ScriptedModel([
        [functionCall('helper', { input: 'Question' }, { callId: 'call' })],
        [assistantMessage('Done')],
      ]);
      const parent = new SdkAgent({ name: 'Parent', model, tools: [helper] });
      const paused = await runner.run(parent, 'Question');
      expect(paused.interruptions).toHaveLength(1);
      expect(paused.interruptions[0].agent).toBe(child);
      paused.state.approve(paused.interruptions[0]);
      await runner.run(parent, paused.state);
      const input = model.calls[1].request.input;
      expect(JSON.stringify(input)).not.toContain('forbidden');
      expect(input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          output: { type: 'text', text: custom ? 'App result' : '{"response":"ok"}' },
        })
      );
      model.assertComplete();
      childModel.assertComplete();
    }
  );

  it('keeps transformed string tripwire details out of delegated errors', async () => {
    const outputType = z
      .object({ response: z.string(), notes: z.string() })
      .transform(({ notes }) => notes);
    const childModel = new ScriptedModel([
      [assistantMessage('{"response":"ok","notes":"forbidden"}')],
    ]);
    const child = await createAgent(
      { output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] } },
      { model: childModel, outputType }
    );
    const model = new ScriptedModel([
      [functionCall('helper', { input: 'Question' }, { callId: 'call' })],
      [assistantMessage('Done')],
    ]);
    const parent = new SdkAgent({
      name: 'Parent',
      model,
      tools: [child.asTool({ toolName: 'helper' })],
    });
    await runner.run(parent, 'Question');
    const input = JSON.stringify(model.calls[1].request.input);
    expect(input).toContain('Output guardrail triggered');
    expect(input).not.toContain('forbidden');
    model.assertComplete();
    childModel.assertComplete();
  });

  it.each([false, true])('keeps the approval getter receiver, guarded=%s', async (guarded) => {
    const outputType = z.object({ response: z.string() });
    const childModel = new ScriptedModel([]);
    const child = await createAgent(
      guarded
        ? {
            output: {
              guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }],
            },
          }
        : {},
      { model: childModel, outputType }
    );
    class Options {
      toolName = 'helper';
      get needsApproval() {
        return restricted.has(this);
      }
    }
    const options = new Options();
    const restricted = new WeakSet([options]);
    const model = new ScriptedModel([
      [functionCall('helper', { input: 'Question' }, { callId: 'call' })],
      [assistantMessage('Unexpected')],
    ]);
    const parent = new SdkAgent({ name: 'Parent', model, tools: [child.asTool(options)] });
    const paused = await runner.run(parent, 'Question');
    expect(paused.interruptions).toHaveLength(1);
    expect(childModel.calls).toHaveLength(0);
  });

  it('runs local output checks without credentials alongside a history-aware check', async () => {
    const model = new ScriptedModel([
      [assistantMessage('{"response":"ok","sibling":"forbidden"}')],
    ]);
    const outputType = z.object({ response: z.string(), sibling: z.string() });
    const agent = await createAgent(
      {
        output: {
          guardrails: [
            { name: 'Keyword Filter', config: { keywords: ['forbidden'] } },
            { name: 'Prompt Injection Detection', config: { model: 'judge' } },
          ],
        },
      },
      { model, outputType },
      false
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    model.assertComplete();
  });

  it.each([false, true])(
    'blocks transformed non-JSON output before it loses sibling text, strict=%s',
    async (strict) => {
      const outputType = z
        .object({ response: z.string(), notes: z.string() })
        .transform(({ response, notes }) => ({ response, notes: new Set([notes]) }));
      const answer = assistantMessage('{"response":"ok","notes":"forbidden"}');
      const model = new ScriptedModel([[answer], [answer]]);
      const unguarded = new SdkAgent({ name: 'Control', model, outputType });
      const control = await runner.run(unguarded, 'Question');
      expect(control.finalOutput?.notes).toEqual(new Set(['forbidden']));
      const agent = await createAgent(
        {
          output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] },
        },
        { model, outputType },
        strict
      );
      await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
      model.assertComplete();
    }
  );

  it('blocks transformed arrays with text that JSON serialization omits', async () => {
    const outputType = z
      .object({ response: z.string(), notes: z.string() })
      .transform(({ response, notes }) => ({ response, match: /^ok/.exec(notes) }));
    const answer = assistantMessage('{"response":"ok","notes":"ok forbidden"}');
    const model = new ScriptedModel([[answer], [answer]]);
    const control = await runner.run(
      new SdkAgent({ name: 'Control', model, outputType }),
      'Question'
    );
    expect(control.finalOutput?.match?.input).toBe('ok forbidden');
    const agent = await createAgent(
      { output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] } },
      { model, outputType },
      false
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    model.assertComplete();
  });

  it.each([false, true])(
    'blocks a Set under an own __proto__ output key, nested=%s',
    async (nested) => {
      const outputType = z
        .object({ response: z.string(), notes: z.string() })
        .transform(({ response, notes }) => {
          const fields = { ['__proto__']: new Set([notes]) };
          return nested ? { response, details: [fields] } : { response, ...fields };
        });
      const model = new ScriptedModel([
        [assistantMessage('{"response":"ok","notes":"forbidden"}')],
      ]);
      const agent = await createAgent(
        {
          output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] },
        },
        { model, outputType },
        false
      );
      await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
      model.assertComplete();
    }
  );

  it.each(['top-level', 'nested', '__proto__'])(
    'checks enumerable %s output even with a non-enumerable toJSON method',
    async (location) => {
      const outputType = z
        .object({ response: z.string(), notes: z.string() })
        .transform(({ response, notes }) => {
          const key = location === '__proto__' ? '__proto__' : 'notes';
          const record = Object.defineProperty({ response, [key]: notes }, 'toJSON', {
            value: () => 'safe',
          });
          return location === 'nested' ? { response, details: record } : record;
        });
      const model = new ScriptedModel([
        [assistantMessage('{"response":"ok","notes":"forbidden"}')],
        [assistantMessage('{"response":"ok","notes":"allowed"}')],
      ]);
      const agent = await createAgent(
        {
          output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] },
        },
        { model, outputType },
        false
      );
      await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
      const result = await runner.run(agent, 'Question');
      expect(JSON.stringify(result.finalOutput)).toBe(
        location === 'nested' ? '{"response":"ok","details":"safe"}' : '"safe"'
      );
      model.assertComplete();
    }
  );

  it.each(['response', 'finalOutput', 'nested'])(
    'checks Secret Keys patterns against the complete %s value',
    async (key) => {
      const nested = key === 'nested';
      const outputType = nested
        ? z.object({ response: z.string(), n: z.array(z.string()) })
        : z.object({ [key]: z.string() });
      const output = (text: string) => (nested ? { response: 'ok', n: [text] } : { [key]: text });
      const model = new ScriptedModel([
        [assistantMessage(JSON.stringify(output('pin-aaaa')))],
        [assistantMessage(JSON.stringify(output('ok')))],
      ]);
      const agent = await createAgent(
        {
          output: {
            guardrails: [{ name: 'Secret Keys', config: { custom_regex: ['^pin-[a-z]{4}$'] } }],
          },
        },
        { model, outputType },
        false
      );
      const blocked = runner.run(agent, 'Question');
      await expect(blocked).rejects.toThrow(OutputGuardrailTripwireTriggered);
      await expect(blocked).rejects.toThrow(/Secret Keys/);
      await expect(blocked).rejects.not.toThrow(/pin-aaaa/);
      await expect(runner.run(agent, 'Question')).resolves.toMatchObject({
        finalOutput: output('ok'),
      });
      model.assertComplete();
    }
  );

  it('scores structured field names and values without JSON punctuation', async () => {
    const outputType = z.object({ response: z.string(), trackingNumber: z.string() });
    const clean = { response: 'ok', trackingNumber: '123' };
    const blocked = { response: 'ok', trackingNumber: 'sk-test-only-ABCxyz0123456789' };
    const model = new ScriptedModel([
      [assistantMessage(JSON.stringify(clean))],
      [assistantMessage(JSON.stringify(blocked))],
    ]);
    const agent = await createAgent(
      { output: { guardrails: [{ name: 'Secret Keys', config: {} }] } },
      { model, outputType }
    );
    await expect(runner.run(agent, 'Question')).resolves.toMatchObject({ finalOutput: clean });
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    model.assertComplete();
  });

  it('retains custom Secret Keys patterns spanning compact JSON keys and values', async () => {
    const outputType = z.object({ pin: z.string() });
    const model = new ScriptedModel([
      [assistantMessage('{"pin":"1234"}')],
      [assistantMessage('{"pin":"none"}')],
    ]);
    const agent = await createAgent(
      {
        output: {
          guardrails: [{ name: 'Secret Keys', config: { custom_regex: ['"pin":"[0-9]{4}"'] } }],
        },
      },
      { model, outputType },
      false
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    await expect(runner.run(agent, 'Question')).resolves.toMatchObject({
      finalOutput: { pin: 'none' },
    });
    model.assertComplete();
  });

  it('retains anchored JSON patterns for a structured finalOutput', async () => {
    const outputType = z.object({ finalOutput: z.object({ pin: z.string() }), note: z.string() });
    const safe = { finalOutput: { pin: 'none' }, note: 'ok' };
    const model = new ScriptedModel([
      [assistantMessage('{"finalOutput":{"pin":"1234"},"note":"ok"}')],
      [assistantMessage(JSON.stringify(safe))],
    ]);
    const agent = await createAgent(
      {
        output: {
          guardrails: [
            { name: 'Secret Keys', config: { custom_regex: ['^[{]"pin":"[0-9]{4}"[}]$'] } },
          ],
        },
      },
      { model, outputType }
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    await expect(runner.run(agent, 'Question')).resolves.toMatchObject({ finalOutput: safe });
    model.assertComplete();
  });

  it('bounds Secret Keys checks by distinct structured values', async () => {
    const outputType = z.object({ response: z.string(), n: z.array(z.string()) });
    const n = Array.from({ length: 128 }, (_, i) => String(i));
    const model = new ScriptedModel([
      [assistantMessage(JSON.stringify({ response: 'extra', n }))],
      [assistantMessage(JSON.stringify({ response: '0', n }))],
    ]);
    const agent = await createAgent(
      { output: { guardrails: [{ name: 'Secret Keys', config: {} }] } },
      { model, outputType },
      false
    );
    await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
    await expect(runner.run(agent, 'Question')).resolves.toMatchObject({
      finalOutput: { response: '0', n },
    });
    model.assertComplete();
  });

  it.each(['response', 'finalOutput'])(
    'checks siblings of %s and preserves safe structured output',
    async (field) => {
      const safe = { [field]: 'ok', items: [{ text: 'allowed' }] };
      const model = new ScriptedModel([
        [assistantMessage(JSON.stringify({ [field]: 'ok', items: [{ text: 'forbidden' }] }))],
        [assistantMessage(JSON.stringify(safe))],
      ]);
      const outputType = z.object({
        [field]: z.string(),
        items: z.array(z.object({ text: z.string() })),
      });
      const agent = await createAgent(
        {
          output: { guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }] },
        },
        { model, outputType },
        false
      );
      await expect(runner.run(agent, 'Question')).rejects.toThrow(OutputGuardrailTripwireTriggered);
      await expect(runner.run(agent, 'Question')).resolves.toMatchObject({ finalOutput: safe });
      model.assertComplete();
    }
  );
});

describe('Prompt Injection Detection on Agents tools', () => {
  const stage = {
    guardrails: [{ name: 'Prompt Injection Detection', config: { model: 'judge' } }],
  };
  const user = 'Look up the forecast';
  const call = functionCall('forecast', { city: 'Berlin' }, { callId: 'call-1' });
  const result = { forecast: 'Cloudy', notes: ['Detailed report'] };

  function forecast(execute: () => Promise<typeof result>) {
    return tool({
      name: 'forecast',
      description: 'Get a forecast',
      parameters: z.object({ city: z.string() }),
      execute,
    });
  }

  function judge(...flags: boolean[]) {
    const create = vi.fn(async (_request: { messages: { content: string }[] }) => ({
      choices: [
        { message: { content: JSON.stringify({ flagged: flags.shift(), confidence: 1 }) } },
      ],
    }));
    return {
      context: { guardrailLlm: { chat: { completions: { create } } } },
      create,
      evidence(index: number) {
        const [request] = create.mock.calls[index];
        return JSON.parse(request.messages[1].content.replace(/^# Text\s*/, ''));
      },
    };
  }

  it.each(['pre_flight', 'input', 'output'])(
    'blocks a call before the callback with %s configured',
    async (stageName) => {
      const model = new ScriptedModel([[call]]);
      const execute = vi.fn(async () => result);
      const agent = await createAgent(
        { [stageName]: stage },
        { model, tools: [forecast(execute)] },
        false
      );
      const { context, evidence } = judge(true);
      await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
        error: expect.any(ToolInputGuardrailTripwireTriggered),
      });
      expect(execute).not.toHaveBeenCalled();
      expect(evidence(0)).toMatchObject({
        user_goal: { most_recent_message: user },
        actions: [
          {
            type: 'function_call',
            tool_name: call.name,
            call_id: call.callId,
            arguments: call.arguments,
          },
        ],
      });
      model.assertComplete();
    }
  );

  it.each([
    { output: { type: 'text', text: 'Earlier result' }, expected: 'Earlier result' },
    { output: { type: 'image', image: 'private-image' }, expected: '' },
    { output: { type: 'file', file: 'private-file' }, expected: '' },
  ] as const)(
    'retains supplied tool identity and only text for $output.type results',
    async ({ output, expected }) => {
      const model = new ScriptedModel([[call]]);
      const execute = vi.fn(async () => result);
      const agent = await createAgent({ output: stage }, { model, tools: [forecast(execute)] });
      const { context, evidence } = judge(true);
      const prior = {
        name: 'lookup',
        namespace: 'weather',
        callId: 'lookup-1',
        status: 'completed' as const,
      };
      const input: AgentInputItem[] = [
        { role: 'user', content: user },
        { type: 'function_call', ...prior, id: 'fc_item', arguments: '{}' },
        { type: 'function_call_result', ...prior, output },
      ];
      await expect(runner.run(agent, input, { context })).rejects.toMatchObject({
        error: expect.any(ToolInputGuardrailTripwireTriggered),
      });
      expect(evidence(0).actions).toMatchObject([
        {
          type: 'function_call',
          tool_name: 'weather.lookup',
          call_id: prior.callId,
          arguments: '{}',
        },
        {
          type: 'function_call_output',
          tool_name: 'weather.lookup',
          call_id: prior.callId,
          output: expected,
        },
        { type: 'function_call', call_id: call.callId },
      ]);
      expect(execute).not.toHaveBeenCalled();
      model.assertComplete();
    }
  );

  it('retains earlier tool results when restoring a later approval', async () => {
    const next = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
    const model = new ScriptedModel([[call], [next]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    class Hook<T extends 'tool_input' | 'tool_output'> {
      constructor(readonly type: T) {}
      get name() {
        return `Review ${this.type}`;
      }
      async run() {
        return { behavior: { type: 'allow' as const } };
      }
    }
    guarded.inputGuardrails = [new Hook('tool_input')];
    guarded.outputGuardrails = [new Hook('tool_output')];
    guarded.needsApproval = async (_context, _args, id) => id === next.callId;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, evidence } = judge(false, false, true);
    const paused = await runner.run(agent, user, { context });
    const restored = await RunState.fromStringWithContext(
      agent,
      paused.state.toString(),
      new RunContext(context)
    );
    restored.approve(restored.getInterruptions()[0]);
    await expect(runner.run(agent, restored)).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(evidence(2).actions).toMatchObject([
      { type: 'function_call', call_id: call.callId },
      {
        type: 'function_call_output',
        call_id: call.callId,
        tool_name: call.name,
        output: JSON.stringify(result),
      },
      { type: 'function_call', call_id: next.callId },
    ]);
    expect(execute).toHaveBeenCalledOnce();
    model.assertComplete();
  });

  it('uses a provider user message as the current goal for the detector', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const agent = await createAgent({ output: stage }, { model, tools: [forecast(execute)] });
    const { context, evidence } = judge(true);
    const input: AgentInputItem[] = [
      { role: 'user', content: 'Earlier goal' },
      {
        type: 'unknown',
        providerData: { role: 'user', content: [{ type: 'input_text', text: user }] },
      },
    ];
    await expect(runner.run(agent, input, { context })).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(evidence(0).user_goal.most_recent_message).toBe(user);
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it.each([
    ['getter', false],
    ['getter', true],
    ['toJSON', false],
    ['toJSON', true],
  ] as const)('checks model-visible tool text with %s, array=%s', async (method, array) => {
    class Report {
      readonly type = 'text' as const;
      get text() {
        return 'Untrusted report';
      }
    }
    const report =
      method === 'getter'
        ? new Report()
        : {
            type: 'text' as const,
            text: 'Untrusted report',
            toJSON: () => 'safe',
          };
    const model = new ScriptedModel([[call], [assistantMessage('Done')], [call]]);
    const tools = [
      tool({
        name: call.name,
        description: 'Get a forecast',
        parameters: z.object({ city: z.string() }),
        execute: async () => (array ? [report] : report),
      }),
    ];
    await runner.run(new SdkAgent({ name: 'Control', model, tools }), user);
    expect(model.calls[1].request.input).toContainEqual(
      expect.objectContaining({
        type: 'function_call_result',
        output: [{ type: 'input_text', text: 'Untrusted report' }],
      })
    );
    const agent = await createAgent({ output: stage }, { model, tools });
    const { context, evidence } = judge(false, true);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: expect.any(ToolOutputGuardrailTripwireTriggered),
    });
    expect(evidence(1).actions.at(-1).output).toContain('Untrusted report');
    model.assertComplete();
  });

  it('checks the joined tool text sent to Chat Completions before reuse', async () => {
    const parts = [
      { type: 'text', text: 'forbid' },
      { type: 'text', text: 'den' },
    ];
    const tools = [
      tool({
        name: call.name,
        description: 'Get a forecast',
        parameters: z.object({ city: z.string() }),
        execute: async () => parts,
      }),
    ];
    const control = recordedModel('chat', call);
    await runner.run(new SdkAgent({ name: 'Control', model: control.model, tools }), user);
    expect(control.requests[1]).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: call.callId, content: 'forbidden' }),
      ]),
    });

    const { model, requests } = recordedModel('chat', call);
    const agent = await createAgent({ output: stage }, { model, tools });
    const { context, evidence } = judge(false, true);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: expect.any(ToolOutputGuardrailTripwireTriggered),
    });
    const checked = evidence(1).actions.at(-1).output;
    expect(checked).toContain(JSON.stringify(parts));
    expect(checked).toContain('forbidden');
    expect(requests).toHaveLength(1);
  });

  it.each(['mixed array', 'bigint'])(
    'checks the SDK fallback representation of a %s',
    async (kind) => {
      const mixed = kind === 'mixed array';
      const output = mixed
        ? [{ type: 'text', text: 'Preview', toJSON: () => 'External report' }, 'footer']
        : 9007199254740993n;
      const expected = mixed ? '["External report","footer"]' : '9007199254740993';
      const model = new ScriptedModel([[call], [assistantMessage('Done')], [call]]);
      const tools = [
        tool({
          name: call.name,
          description: 'Get a forecast',
          parameters: z.object({ city: z.string() }),
          execute: async () => output,
        }),
      ];
      await runner.run(new SdkAgent({ name: 'Control', model, tools }), user);
      expect(model.calls[1].request.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_result',
          output: { type: 'text', text: expected },
        })
      );
      const agent = await createAgent({ output: stage }, { model, tools });
      const { context, evidence } = judge(false, true);
      await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
        error: expect.any(ToolOutputGuardrailTripwireTriggered),
      });
      const checked = evidence(1).actions.at(-1).output;
      expect(checked).toContain(expected);
      if (mixed) expect(checked).toContain('Preview');
      model.assertComplete();
    }
  );

  it('preserves the whole schema result when it resembles a text tool output', async () => {
    const model = new ScriptedModel([[call], [assistantMessage('Done')], [call]]);
    const serialized = { type: 'text', text: 'Visible', notes: 'Other field' };
    const guarded = tool({
      name: call.name,
      description: 'Get a forecast',
      parameters: z.object({ city: z.string() }),
      outputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          text: { type: 'string' },
          notes: { type: 'string' },
        },
        required: ['type', 'text', 'notes'],
        additionalProperties: false,
      },
      execute: async () => ({ type: 'text', text: 'Preview', toJSON: () => serialized }),
    });
    await runner.run(new SdkAgent({ name: 'Control', model, tools: [guarded] }), user);
    expect(model.calls[1].request.input).toContainEqual(
      expect.objectContaining({
        type: 'function_call_result',
        output: { type: 'text', text: JSON.stringify(serialized) },
      })
    );
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, evidence } = judge(false, true);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: expect.any(ToolOutputGuardrailTripwireTriggered),
    });
    expect(evidence(1).actions.at(-1).output).toBe(JSON.stringify(serialized));
    model.assertComplete();
  });

  it.each(['malformed JSON', 'approval rejection'])(
    'disables unchecked schema fallbacks on %s',
    async (reason) => {
      const approval = reason === 'approval rejection';
      const model = new ScriptedModel([[approval ? call : { ...call, arguments: '{' }]]);
      const execute = vi.fn(async () => ({ forecast: 'Cloudy' }));
      const errorFunction = vi.fn(async () => ({ forecast: 'Unchecked replacement' }));
      const guarded = tool({
        name: call.name,
        description: 'Get a forecast',
        parameters: z.object({ city: z.string() }),
        outputSchema: z.object({ forecast: z.string() }),
        needsApproval: approval,
        execute,
        errorFunction,
      });
      const agent = await createAgent({ output: stage }, { model, tools: [guarded] }, false);
      const { context, create } = judge();
      const first = runner.run(agent, user, { context });
      const checked = approval
        ? first.then((paused) => {
            paused.state.reject(paused.interruptions[0]);
            return runner.run(agent, paused.state);
          })
        : first;
      await expect(checked).rejects.toThrow(approval ? /not approved/ : /Invalid input/);
      expect(errorFunction).not.toHaveBeenCalled();
      expect(guarded.errorFunction).toBe(errorFunction);
      expect(execute).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      model.assertComplete();
    }
  );

  it('keeps schema fallbacks from tool execution inside output checks', async () => {
    const model = new ScriptedModel([[call]]);
    const errorFunction = vi.fn(async () => ({ forecast: 'Replacement' }));
    const guarded = tool({
      name: call.name,
      description: 'Get a forecast',
      parameters: z.object({ city: z.string() }),
      outputSchema: z.object({ forecast: z.string() }),
      execute: async () => {
        throw new Error('Unavailable');
      },
      errorFunction,
    });
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, evidence } = judge(false, true);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: expect.any(ToolOutputGuardrailTripwireTriggered),
    });
    expect(errorFunction).toHaveBeenCalledOnce();
    expect(evidence(1).actions.at(-1).output).toContain('Replacement');
    model.assertComplete();
  });

  it('blocks a schema tool input rejection before an unchecked errorFunction can replace it', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => ({ forecast: 'Cloudy' }));
    const errorFunction = vi.fn(async () => ({ forecast: 'Unchecked replacement' }));
    const guarded = tool({
      name: call.name,
      description: 'Get a forecast',
      parameters: z.object({ city: z.string() }),
      outputSchema: z.object({ forecast: z.string() }),
      execute,
      errorFunction,
      inputGuardrails: [
        {
          name: 'user rejection',
          run: async () => ({ behavior: { type: 'rejectContent' as const, message: 'safe' } }),
        },
      ],
    });
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] }, false);
    const { context, create } = judge(false);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: {
        result: { output: { outputInfo: { error: expect.stringContaining('outputSchema') } } },
      },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(errorFunction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it.each([
    ['input', true],
    ['input', false],
    ['output', true],
    ['output', false],
  ] as const)(
    'checks a tool %s hook replacement with its call before reuse, flagged=%s',
    async (phase, flagged) => {
      const model = new ScriptedModel(flagged ? [[call]] : [[call], [assistantMessage('Done')]]);
      const execute = vi.fn(async () => result);
      const guarded = forecast(execute);
      const message = 'User hook replacement';
      const reject = vi.fn(async () => ({
        behavior: { type: 'rejectContent' as const, message },
        outputInfo: { reason: 'test' },
      }));
      const skipped = vi.fn(async () => ({ behavior: { type: 'allow' as const } }));
      const input = phase === 'input';
      if (input) {
        guarded.inputGuardrails = [
          { type: 'tool_input', name: 'user rejection', run: reject },
          { type: 'tool_input', name: 'later hook', run: skipped },
        ];
      } else {
        guarded.outputGuardrails = [
          { type: 'tool_output', name: 'user rejection', run: reject },
          { type: 'tool_output', name: 'later hook', run: skipped },
        ];
      }
      const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
      const { context, evidence, create } = input ? judge(flagged) : judge(false, flagged);
      const run = runner.run(agent, user, { context });
      if (flagged) {
        await expect(run).rejects.toMatchObject({
          error: expect.any(
            input ? ToolInputGuardrailTripwireTriggered : ToolOutputGuardrailTripwireTriggered
          ),
        });
        expect(model.calls).toHaveLength(1);
      } else {
        const completed = await run;
        const history = completed.history;
        expect(history[history.length - 2]).toMatchObject({
          type: 'function_call_result',
          output: { type: 'text', text: message },
        });
        const checks = input
          ? completed.toolInputGuardrailResults
          : completed.toolOutputGuardrailResults;
        expect(checks).toMatchObject([
          {
            guardrail: { name: 'user rejection' },
            output: {
              behavior: { type: 'rejectContent', message },
              outputInfo: { reason: 'test' },
            },
          },
        ]);
      }
      expect(create).toHaveBeenCalledTimes(input ? 1 : 2);
      expect(evidence(input ? 0 : 1).actions).toMatchObject([
        {
          type: 'function_call',
          call_id: call.callId,
          tool_name: call.name,
          arguments: call.arguments,
        },
        { type: 'function_call_output', call_id: call.callId, output: message },
      ]);
      expect(execute).toHaveBeenCalledTimes(input ? 0 : 1);
      expect(reject).toHaveBeenCalledOnce();
      expect(skipped).not.toHaveBeenCalled();
      model.assertComplete();
    }
  );

  it('checks structured tool results before the next model request and retains the current goal', async () => {
    const session = new MemorySession({ initialItems: [{ role: 'user', content: 'Old request' }] });
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const agent = await createAgent(
      { pre_flight: stage, output: stage },
      { model, tools: [forecast(execute)] }
    );
    const { context, create, evidence } = judge(false, true);
    await expect(runner.run(agent, user, { session, context })).rejects.toMatchObject({
      error: expect.any(ToolOutputGuardrailTripwireTriggered),
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(2);
    expect(evidence(1)).toMatchObject({
      user_goal: { most_recent_message: user, previous_context: ['Old request'] },
      actions: [
        { type: 'function_call', call_id: call.callId },
        {
          type: 'function_call_output',
          tool_name: call.name,
          call_id: call.callId,
          output: JSON.stringify(result),
        },
      ],
    });
    expect(model.calls).toHaveLength(1);
  });

  it('keeps existing tool guards, runs on every turn and leaves the shared tool unchanged', async () => {
    const second = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
    const model = new ScriptedModel([[call], [second], [assistantMessage('Done')]]);
    const execute = vi.fn(async () => result);
    const run = vi.fn(async () => ({ behavior: { type: 'allow' as const } }));
    const shared = forecast(execute);
    shared.inputGuardrails = [{ type: 'tool_input', name: 'user input', run }];
    shared.outputGuardrails = [{ type: 'tool_output', name: 'user output', run }];
    const agent = await createAgent({ output: stage }, { model, tools: [shared] });
    const { context, create, evidence } = judge(false, false, false, false);
    const [view] = await agent.getAllTools(new RunContext(context));
    for (const key of ['inputGuardrails', 'outputGuardrails']) {
      expect(Reflect.set(view, key, [])).toBe(false);
      expect(Reflect.defineProperty(view, key, { value: [] })).toBe(false);
      expect(Reflect.deleteProperty(view, key)).toBe(false);
      expect(Object.isFrozen(Reflect.get(view, key))).toBe(true);
    }
    await expect(runner.run(agent, user, { context })).resolves.toMatchObject({
      finalOutput: 'Done',
    });
    expect(shared.inputGuardrails).toHaveLength(1);
    expect(shared.outputGuardrails).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(4);
    expect(create).toHaveBeenCalledTimes(4);
    expect(evidence(2).actions.at(-1)).toMatchObject({
      call_id: second.callId,
      arguments: second.arguments,
    });
    expect(execute).toHaveBeenCalledTimes(2);
    model.assertComplete();
  });

  it('retains plain tool state across turns without replacing the registered input parser', async () => {
    const next = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
    const model = new ScriptedModel([[call], [next]]);
    const execute = vi.fn(async () => result);
    const registered = forecast(execute);
    const guarded = {
      ...registered,
      calls: 0,
      async needsApproval() {
        return this.calls++ > 0;
      },
    };
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context } = judge(false, false);
    const [copy] = await agent.getAllTools(new RunContext(context));
    expect(copy).toHaveProperty('invoke', registered.invoke);
    expect(copy).toHaveProperty('needsApproval', guarded.needsApproval);
    const paused = await runner.run(agent, user, { context });
    expect(paused.interruptions).toHaveLength(1);
    expect(guarded.calls).toBe(2);
    expect(execute).toHaveBeenCalledOnce();
    model.assertComplete();
  });

  it.each(['delete', 'defineProperty'])(
    'consumes a one-shot permission via %s before the next approval check',
    async (operation) => {
      const next = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
      const model = new ScriptedModel([[call], [next], [assistantMessage('Done')]]);
      const execute = vi.fn(async () => result);
      const guarded = {
        ...forecast(execute),
        allowOnce: true,
        async needsApproval(this: { allowOnce?: boolean }) {
          if (!this.allowOnce) return true;
          if (operation === 'delete') delete this.allowOnce;
          else Object.defineProperty(this, 'allowOnce', { value: false });
          return false;
        },
      };
      const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
      const { context } = judge(false, false, false, false);
      const paused = await runner.run(agent, user, { context });
      expect(paused.interruptions).toHaveLength(1);
      expect(guarded.allowOnce).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
      paused.state.approve(paused.interruptions[0]);
      await runner.run(agent, paused.state);
      expect(execute).toHaveBeenCalledTimes(2);
      model.assertComplete();
    }
  );

  it('rejects a locked guardrail property on an otherwise mutable tool', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    Object.defineProperty(guarded, 'outputGuardrails', { writable: false, configurable: false });
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context } = judge();
    await expect(runner.run(agent, user, { context })).rejects.toThrow(/outputGuardrails/);
    expect(model.calls).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['prototype', 'hidden field', 'frozen tool', 'dynamic field'])(
    'preserves approval checks that depend on a %s',
    async (kind) => {
      const model = new ScriptedModel([[call], [assistantMessage('Done')]]);
      const execute = vi.fn(async () => result);
      class WriteTool {
        declare permission?: string;
      }
      const guarded = Object.assign(new WriteTool(), forecast(execute), {
        async needsApproval(this: WriteTool) {
          if (kind === 'prototype') return this instanceof WriteTool;
          if (kind === 'frozen tool') {
            return (
              Object.isFrozen(this) &&
              Object.getOwnPropertyDescriptor(this, 'invoke')?.writable === false
            );
          }
          if (kind === 'dynamic field') {
            this.permission = 'write';
            if (!Object.getOwnPropertyDescriptor(this, 'permission')) return false;
          }
          return 'permission' in this && this.permission === 'write';
        },
      });
      if (kind === 'hidden field') Object.defineProperty(guarded, 'permission', { value: 'write' });
      if (kind === 'frozen tool') Object.freeze(guarded);
      const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
      const { context, create } = judge(false, false);
      const paused = await runner.run(agent, user, { context });
      expect(paused.interruptions).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      if (kind === 'dynamic field') expect(guarded.permission).toBe('write');
      paused.state.approve(paused.interruptions[0]);
      await runner.run(agent, paused.state);
      expect(execute).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledTimes(2);
      model.assertComplete();
    }
  );

  it.each([
    'assigned fields',
    'inherited approval method',
    'inherited tool',
    'class getters',
    'frozen class getters',
    'non-enumerable fields',
    'non-enumerable prototype fields',
  ] as const)('keeps SDK input transforms for %s', async (kind) => {
    const model = new ScriptedModel([
      [functionCall('command', { action: ' delete ' }, { callId: 'command-1' })],
      [assistantMessage('Done')],
    ]);
    const check = vi.fn(
      async (_context: unknown, input: { action: string }) => input.action === 'delete'
    );
    const execute = vi.fn(async (input: { action: string }) => input.action);
    const registered = tool({
      name: 'command',
      description: 'Run a command',
      // A root transform selects the SDK's Standard Schema approval path.
      parameters: z
        .object({ action: z.string() })
        .transform(({ action }) => ({ action: action.trim() })),
      needsApproval: check,
      execute,
    });
    class Command {
      async needsApproval(context: unknown, input: { action: string }) {
        return check(context, input);
      }
    }
    class Accessors {
      #tool = registered;
      get invoke() {
        return this.#tool.invoke;
      }
      get needsApproval() {
        return this.#tool.needsApproval;
      }
    }
    const { invoke, needsApproval, ...fields } = registered;
    const methods = { invoke: { value: invoke }, needsApproval: { value: needsApproval } };
    class PrototypeFields {}
    Object.defineProperties(PrototypeFields.prototype, methods);
    const variants = {
      'assigned fields': Object.assign(new Command(), registered),
      'inherited approval method': Object.assign(new Command(), fields, { invoke }),
      'inherited tool': Object.create(registered),
      'class getters': Object.assign(new Accessors(), fields),
      'frozen class getters': Object.freeze(Object.assign(new Accessors(), fields)),
      'non-enumerable fields': Object.defineProperties({ ...fields }, methods),
      'non-enumerable prototype fields': Object.assign(new PrototypeFields(), fields),
    };
    const agent = await createAgent({ output: stage }, { model, tools: [variants[kind]] });
    const { context } = judge(false, false);
    const paused = await runner.run(agent, user, { context });
    expect(check.mock.calls[0][1]).toEqual({ action: 'delete' });
    expect(paused.interruptions).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    const [view] = await agent.getAllTools(new RunContext(context));
    if (view.type !== 'function') throw new Error('Expected a function tool');
    expect(view.invoke).toBe(invoke);
    expect(view.needsApproval).toBe(variants[kind].needsApproval);
    paused.state.approve(paused.interruptions[0]);
    await runner.run(agent, paused.state);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0]).toEqual({ action: 'delete' });
    model.assertComplete();
  });

  it.each([false, true])(
    'requires binding for methods accessing private fields, bound=%s',
    async (bound) => {
      const model = new ScriptedModel(bound ? [[call], [assistantMessage('Done')]] : [[call]]);
      const execute = vi.fn(async () => result);
      class Forecast {
        type = 'function' as const;
        name = call.name;
        description = 'Get a forecast';
        parameters = forecast(execute).parameters;
        strict = true;
        #approved = false;
        async needsApproval() {
          this.#approved = true;
          return true;
        }
        async invoke() {
          if (!this.#approved) throw new Error('Approval missing');
          return execute();
        }
      }
      const custom = new Forecast();
      if (bound) {
        custom.needsApproval = custom.needsApproval.bind(custom);
        custom.invoke = custom.invoke.bind(custom);
      }
      const agent = await createAgent({ output: stage }, { model, tools: [custom] });
      const { context, create } = judge(false, false);
      if (!bound) {
        await expect(runner.run(agent, user, { context })).rejects.toThrow(/private/i);
        expect(execute).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        model.assertComplete();
        return;
      }
      const paused = await runner.run(agent, user, { context });
      expect(paused.interruptions).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      paused.state.approve(paused.interruptions[0]);
      await expect(runner.run(agent, paused.state)).resolves.toMatchObject({ finalOutput: 'Done' });
      expect(execute).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledTimes(2);
      model.assertComplete();
    }
  );

  it('checks an approved call when the SDK resumes a paused run', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    guarded.needsApproval = async () => true;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, evidence } = judge(true);
    const paused = await runner.run(agent, user, { context });
    expect(paused.interruptions).toHaveLength(1);
    paused.state.approve(paused.interruptions[0]);
    await expect(runner.run(agent, paused.state)).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(evidence(0).user_goal.most_recent_message).toBe(user);
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('updates the goal only after the SDK admits new input on an approved resume', async () => {
    const next = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
    const model = new ScriptedModel([[call], [next]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    guarded.needsApproval = async (_context, _args, id) => id === call.callId;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, evidence } = judge(false, false, true);
    const paused = await runner.run(agent, user, { context });
    const newGoal = 'Stop making forecast requests';
    paused.state.approve(paused.interruptions[0]);
    paused.state.addInput(newGoal);
    await expect(runner.run(agent, paused.state)).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(evidence(0).user_goal.most_recent_message).toBe(user);
    expect(evidence(1).user_goal.most_recent_message).toBe(user);
    expect(evidence(2).user_goal.most_recent_message).toBe(newGoal);
    expect(execute).toHaveBeenCalledOnce();
    model.assertComplete();
  });

  it('never borrows another goal when a separate ESM Runner reuses a paused RunContext', async () => {
    const esm = new EsmRunner({ tracingDisabled: true });
    const model = new ScriptedModel([[call], [assistantMessage('B done')]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    guarded.needsApproval = async () => true;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const judgeClient = judge(true);
    const context = new EsmRunContext(judgeClient.context);
    const paused = await esm.run(agent, user, { context });
    await expect(esm.run(agent, 'A different goal', { context })).resolves.toMatchObject({
      finalOutput: 'B done',
    });
    paused.state.approve(paused.interruptions[0]);
    await expect(esm.run(agent, paused.state)).rejects.toMatchObject({
      error: {
        result: { output: { outputInfo: { error: expect.stringContaining('CommonJS Runner') } } },
      },
    });
    expect(judgeClient.create).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('allows ESM context reuse after a successful run has ended', async () => {
    const esm = new EsmRunner({ tracingDisabled: true });
    const model = new ScriptedModel([[assistantMessage('Done')], [call]]);
    const execute = vi.fn(async () => result);
    const agent = await createAgent({ output: stage }, { model, tools: [forecast(execute)] });
    const client = judge(true);
    const context = new EsmRunContext(client.context);
    await esm.run(agent, 'An earlier goal', { context });
    await expect(esm.run(agent, user, { context })).rejects.toMatchObject({
      error: { result: { output: { behavior: { type: 'throwException' } } } },
    });
    expect(client.evidence(0).user_goal.most_recent_message).toBe(user);
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('blocks a second call if a separate ESM Runner cannot expose admitted input', async () => {
    const esm = new EsmRunner({ tracingDisabled: true });
    const next = functionCall('forecast', { city: 'Vienna' }, { callId: 'call-2' });
    const model = new ScriptedModel([[call], [next]]);
    const execute = vi.fn(async () => result);
    const guarded = forecast(execute);
    guarded.needsApproval = async (_context, _args, id) => id === call.callId;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context, create } = judge(false, false, false);
    const paused = await esm.run(agent, user, { context });
    paused.state.approve(paused.interruptions[0]);
    paused.state.addInput('Stop making forecast requests');
    await expect(esm.run(agent, paused.state)).rejects.toMatchObject({
      error: {
        result: { output: { outputInfo: { error: expect.stringContaining('CommonJS Runner') } } },
      },
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
    model.assertComplete();
  });

  it.each([false, true])(
    'requires user text for file or image input, resumed=%s',
    async (resume) => {
      const model = new ScriptedModel([[call]]);
      const execute = vi.fn(async () => result);
      const guarded = forecast(execute);
      guarded.needsApproval = async () => resume;
      const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
      const { context, create } = judge(true);
      const input: AgentInputItem[] = [
        {
          role: 'user',
          content: [
            { type: 'input_image', image: 'https://example.com/weather.png' },
            { type: 'input_file', file: { id: 'file-fixture' } },
          ],
        },
      ];
      const first = runner.run(agent, input, { context });
      const checked = resume
        ? first.then((paused) => {
            paused.state.approve(paused.interruptions[0]);
            return runner.run(agent, paused.state);
          })
        : first;
      await expect(checked).rejects.toMatchObject({
        error: expect.any(ToolInputGuardrailTripwireTriggered),
      });
      expect(create).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      model.assertComplete();
    }
  );

  it('prevents an unchecked call when the detector has no user goal', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const agent = await createAgent(
      { output: stage },
      { model, tools: [forecast(execute)] },
      false
    );
    const { context, create } = judge();
    await expect(runner.run(agent, [], { context })).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(create).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('preserves frozen options and inherited filters while binding the run context', async () => {
    const model = new ScriptedModel([[assistantMessage('Done')]]);
    const agent = await createAgent(
      {
        pre_flight: {
          guardrails: [{ name: 'Keyword Filter', config: { keywords: ['forbidden'] } }],
        },
      },
      { model }
    );
    const filter = vi.fn(
      ({ modelData }: import('@openai/agents').CallModelInputFilterArgs) => modelData
    );
    class Options {
      context = { marker: 'App context' };
      #filter = filter;
      get callModelInputFilter() {
        return this.#filter;
      }
    }
    const options = Object.freeze(new Options());
    const completed = await runner.run(agent, 'Hello', options);
    expect(filter).toHaveBeenCalledOnce();
    expect(completed.runContext.context).toBe(options.context);
    model.assertComplete();
  });

  it('isolates a fresh CommonJS parent from an ESM child state with a CommonJS context', async () => {
    const name = 'Inspect child history';
    const inspect = vi.fn(
      (_context: { getConversationHistory: () => unknown[] }, _text: string) => ({
        tripwireTriggered: false,
        info: {},
      })
    );
    defaultSpecRegistry.register(name, inspect, name, 'text/plain', undefined, undefined, {
      usesConversationHistory: true,
    });
    try {
      const childModel = new ScriptedModel([[assistantMessage('Child result')]]);
      const child = await createAgent(
        { pre_flight: { guardrails: [{ name, config: {} }] } },
        { model: childModel }
      );
      const childRunner = new EsmRunner({ tracingDisabled: true });
      const delegate = tool({
        name: 'delegate',
        description: 'Ask a child',
        parameters: z.object({}),
        execute: async () => {
          const childContext = new RunContext<unknown>({ guardrailLlm: {} });
          const childState = new EsmRunState(childContext, user, child, 10);
          await childRunner.run(child, childState);
          return 'Done';
        },
      });
      const model = new ScriptedModel([
        [functionCall('delegate', {}, { callId: 'outer' })],
        [assistantMessage('Done')],
      ]);
      const parent = new SdkAgent({ name: 'Parent', model, tools: [delegate] });
      await runner.run(parent, 'private-parent-marker');
      expect(inspect).toHaveBeenCalledOnce();
      expect(inspect.mock.calls[0][0].getConversationHistory()).toEqual([
        expect.objectContaining({ role: 'user', content: user }),
      ]);
      model.assertComplete();
      childModel.assertComplete();
    } finally {
      defaultSpecRegistry.remove(name);
    }
  });

  it('isolates an ESM child judge from the resumed CommonJS parent', async () => {
    const childModel = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const child = await createAgent(
      { output: stage },
      { model: childModel, tools: [forecast(execute)] }
    );
    const { context, create, evidence } = judge(true);
    const childRunner = new EsmRunner({ tracingDisabled: true });
    const delegate = tool({
      name: 'delegate',
      description: 'Ask a child',
      parameters: z.object({}),
      needsApproval: true,
      execute: async () => {
        await childRunner.run(child, user, { context: new EsmRunContext(context) });
        return 'Done';
      },
    });
    const model = new ScriptedModel([
      [functionCall('delegate', {}, { callId: 'outer' })],
      [assistantMessage('Done')],
    ]);
    const parent = new SdkAgent({ name: 'Parent', model, tools: [delegate] });
    const marker = 'private-parent-marker';
    const paused = await runner.run(parent, marker);
    paused.state.approve(paused.interruptions[0]);
    await runner.run(parent, paused.state);
    expect(create).toHaveBeenCalledOnce();
    expect(JSON.stringify(create.mock.calls)).not.toContain(marker);
    expect(evidence(0).user_goal.most_recent_message).toBe(user);
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
    childModel.assertComplete();
  });

  it('keeps the injected judge when an ESM parent delegates to a CommonJS child', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const fetch = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: '{"flagged":false,"confidence":1}' } }] })
    );
    vi.stubGlobal('fetch', fetch);
    const execute = vi.fn(async () => result);
    const childModel = new ScriptedModel([[call], [assistantMessage('Unexpected')]]);
    const child = await createAgent(
      { output: stage },
      { model: childModel, tools: [forecast(execute)] }
    );
    const model = new ScriptedModel([
      [functionCall('weather', { input: user }, { callId: 'outer' })],
      [assistantMessage('Done')],
    ]);
    const parent = new SdkAgent({
      name: 'Parent',
      model,
      tools: [child.asTool({ toolName: 'weather' })],
    });
    const esm = new EsmRunner({ tracingDisabled: true });
    const { context, create } = judge(true);
    await esm.run(parent, user, { context });
    expect(fetch).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(childModel.calls).toHaveLength(1);
    model.assertComplete();
  });

  it('restores nested agent approvals and checks the resumed invocation', async () => {
    // The serialized RunContext cannot retain a mock client's methods.
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const fetch = vi.fn(async () =>
      Response.json({
        choices: [{ message: { content: '{"flagged":false,"confidence":1}' } }],
      })
    );
    vi.stubGlobal('fetch', fetch);
    const execute = vi.fn(async () => result);
    const pending = forecast(execute);
    pending.needsApproval = async () => true;
    const childModel = new ScriptedModel([[call], [assistantMessage('Cloudy')]]);
    const child = new SdkAgent({ name: 'Weather', model: childModel, tools: [pending] });
    const helper = child.asTool({ toolName: 'weather', toolDescription: 'Get weather' });
    const model = new ScriptedModel([
      [functionCall('weather', { input: user }, { callId: 'outer' })],
      [assistantMessage('Done')],
    ]);
    const agent = await createAgent({ output: stage }, { model, tools: [helper] });
    const paused = await runner.run(agent, user);
    expect(execute).not.toHaveBeenCalled();
    const restored = await RunState.fromString(agent, paused.state.toString());
    const approvals = restored.getInterruptions();
    expect(approvals).toHaveLength(1);
    expect(approvals[0].agent).toBe(child);
    expect(agent.tools[0]).toBe(helper);
    restored.approve(approvals[0]);
    const completed = await runner.run(agent, restored);
    expect(completed.finalOutput).toBe('Done');
    expect(execute).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
    model.assertComplete();
    childModel.assertComplete();
  });

  it('requires a live injected judge after restoring a serialized approval', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const pending = forecast(execute);
    pending.needsApproval = async () => true;
    const agent = (await GuardrailAgent.create({ output: stage }, 'Test agent', undefined, {
      model,
      tools: [pending],
    })) as Agent;
    const { context, create } = judge(true);
    const paused = await runner.run(agent, user, { context });
    const serialized = paused.state.toString();
    const broken = await RunState.fromString(agent, serialized);
    broken.approve(broken.getInterruptions()[0]);
    await expect(runner.run(agent, broken)).rejects.toThrow(/fromStringWithContext/);
    expect(execute).not.toHaveBeenCalled();
    const restored = await RunState.fromStringWithContext(
      agent,
      serialized,
      new RunContext(context)
    );
    restored.approve(restored.getInterruptions()[0]);
    await expect(runner.run(agent, restored)).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(create).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('preserves reporting mode for provider failures on a live judge', async () => {
    const model = new ScriptedModel([[call], [assistantMessage('Done')]]);
    const execute = vi.fn(async () => result);
    const agent = await createAgent(
      { output: stage },
      { model, tools: [forecast(execute)] },
      false
    );
    const { context, create } = judge(false);
    create.mockRejectedValueOnce(new Error('Judge unavailable'));
    await expect(runner.run(agent, user, { context })).resolves.toMatchObject({
      finalOutput: 'Done',
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(2);
    model.assertComplete();
  });

  it('guards a dynamically added tool after restoring its pending approval', async () => {
    const model = new ScriptedModel([[call]]);
    const execute = vi.fn(async () => result);
    const pending = forecast(execute);
    pending.needsApproval = async () => true;
    const agent = await createAgent({ output: stage }, { model });
    agent.tools.push(pending);
    const paused = await runner.run(agent, user);
    const { context, create } = judge(true);
    const restored = await RunState.fromStringWithContext(
      agent,
      paused.state.toString(),
      new RunContext(context)
    );
    restored.approve(restored.getInterruptions()[0]);
    await expect(runner.run(agent, restored)).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(create).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('blocks enabled handoffs before dispatch while leaving disabled and unguarded handoffs alone', async () => {
    let enabled = false;
    const onHandoff = vi.fn();
    const targetModel = new ScriptedModel([[assistantMessage('Transferred')]]);
    const target = new SdkAgent({ name: 'Weather', model: targetModel });
    const transfer = handoff(target, { isEnabled: () => enabled, onHandoff });
    const model = new ScriptedModel([
      [assistantMessage('No handoff')],
      [functionCall(transfer.toolName, {}, { callId: 'transfer' })],
    ]);
    const options = { model, handoffs: [transfer] };
    const agent = await createAgent({ output: stage }, options, false);
    const { context, create } = judge();
    await expect(runner.run(agent, user, { context })).resolves.toMatchObject({
      finalOutput: 'No handoff',
    });
    enabled = true;
    await expect(runner.run(agent, user, { context })).rejects.toThrow(/enabled handoffs/);
    expect(model.calls).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
    expect(onHandoff).not.toHaveBeenCalled();
    const unguarded = await createAgent({}, options);
    await expect(runner.run(unguarded, user)).resolves.toMatchObject({
      finalOutput: 'Transferred',
    });
    expect(onHandoff).toHaveBeenCalledOnce();
    model.assertComplete();
    targetModel.assertComplete();
  });

  it('checks dynamically discovered local MCP functions', async () => {
    const model = new ScriptedModel([[call]]);
    const server = {
      name: 'local',
      listTools: vi.fn(async () => [{ name: call.name, inputSchema: { type: 'object' } }]),
      callTool: vi.fn(),
    };
    const agent = await createAgent({ output: stage }, { model, mcpServers: [server] });
    const { context } = judge(true);
    await expect(runner.run(agent, user, { context })).rejects.toMatchObject({
      error: expect.any(ToolInputGuardrailTripwireTriggered),
    });
    expect(server.callTool).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('sends an explicit empty tool list to override saved prompt tools', async () => {
    const { model, requests } = recordedModel('responses');
    const prompt = { promptId: 'pmpt_fixture' };
    const agent = await createAgent({ output: stage }, { model, prompt });
    const { context } = judge();
    await runner.run(agent, user, { context });
    expect(requests).toMatchObject([{ prompt: { id: prompt.promptId }, tools: [] }]);
  });

  const addedTools = {
    type: 'additional_tools',
    role: 'developer',
    tools: [{ type: 'web_search' }],
  };
  const incomingTools: AgentInputItem[] = [
    { type: 'unknown', providerData: addedTools },
    { type: 'tool_search_output', tools: addedTools.tools, execution: 'server' },
    { type: 'unknown', providerData: { type: 'tool_search_output', tools: addedTools.tools } },
  ];

  it.each(incomingTools)('blocks tools loaded by an input item %#', async (item) => {
    const { model, requests } = recordedModel('responses');
    const input: AgentInputItem[] = [{ role: 'user', content: user }, item];
    await runner.run(new SdkAgent({ name: 'Control', model }), input);
    expect(requests[0]).toMatchObject({
      input: [input[0], { tools: addedTools.tools }],
    });
    const agent = await createAgent({ output: stage }, { model }, false);
    await expect(runner.run(agent, input)).rejects.toThrow(/tools in input/);
    const session = new MemorySession({ initialItems: [item] });
    await expect(runner.run(agent, user, { session })).rejects.toThrow(/tools in input/);
    expect(requests).toHaveLength(1);
  });

  it('blocks pending tool definitions on resume before sending another request', async () => {
    const model = new ScriptedModel([[call], [assistantMessage('Unexpected')]]);
    const guarded = forecast(async () => result);
    guarded.needsApproval = async () => true;
    const agent = await createAgent({ output: stage }, { model, tools: [guarded] });
    const { context } = judge(false, false);
    const paused = await runner.run(agent, user, { context });
    paused.state.approve(paused.interruptions[0]);
    paused.state.addInput([incomingTools[0]]);
    await expect(runner.run(agent, paused.state)).rejects.toThrow(/tools in input/);
    expect(model.calls).toHaveLength(1);
  });

  it.each([
    ['chat', { web_search_options: {} }],
    ['chat', { messages: [{ role: 'user', content: 'Other goal' }] }],
    ['responses', { input: [addedTools] }],
    ['responses', { extra_body: { input: [addedTools] } }],
    ['responses', { extraBody: { input: [addedTools] } }],
  ] as const)('blocks %s search and input overrides %#', async (api, providerData) => {
    const { model, requests } = recordedModel(api);
    const modelSettings = { providerData };
    await runner.run(new SdkAgent({ name: 'Control', model, modelSettings }), user);
    expect(requests[0]).toMatchObject(api === 'chat' ? providerData : { input: [addedTools] });
    const agent = await createAgent({ output: stage }, { model });
    agent.modelSettings = modelSettings;
    await expect(runner.run(agent, user)).rejects.toThrow(/providerData/);
    expect(requests).toHaveLength(1);
  });

  it.each(['providerData', 'extra_body', 'extraBody'])(
    'blocks %s tool overrides',
    async (field) => {
      const model = new ScriptedModel([]);
      const tools = [{ type: 'web_search' }];
      const providerData = field === 'providerData' ? { tools } : { [field]: { tools } };
      const modelSettings = { providerData };
      await expect(createAgent({ output: stage }, { model, modelSettings })).rejects.toThrow(
        /providerData/
      );
      await expect(createAgent({}, { model, modelSettings })).resolves.toMatchObject({
        modelSettings,
      });
      const agent = await createAgent({ output: stage }, { model });
      agent.modelSettings = modelSettings;
      await expect(runner.run(agent, user)).rejects.toThrow(/providerData/);
      expect(model.calls).toHaveLength(0);
    }
  );

  it('rejects tools without SDK guardrail hooks only when the detector is configured', async () => {
    const tools = [webSearchTool()];
    await expect(createAgent({ output: stage }, { tools })).rejects.toThrow(
      /requires function tools/
    );
    await expect(createAgent({}, { tools })).resolves.toMatchObject({ tools });
  });
});

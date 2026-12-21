import assert from 'node:assert/strict';
import { AzureOpenAI, OpenAI } from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuardrailsBaseClient } from '../../base-client';
import { PIIEntity } from '../../checks/pii';
import { GuardrailTripwireTriggered } from '../../exceptions';
import { defaultSpecRegistry } from '../../registry';
import { Chat } from '../../resources/chat/chat';
import { Responses } from '../../resources/responses/responses';

class PreflightClient extends GuardrailsBaseClient {
  constructor(resource: OpenAI, block: boolean) {
    super();
    this._resourceClient = resource;
    this.context = this.createDefaultContext();
    const spec = defaultSpecRegistry.get('Contains PII');
    assert(spec);
    this.guardrails = {
      pre_flight: [
        spec.instantiate({
          entities: [PIIEntity.EMAIL_ADDRESS],
          block,
          detect_encoded_pii: true,
        }),
      ],
      input: [],
      output: [],
    };
  }

  protected createDefaultContext() {
    return { guardrailLlm: this._resourceClient };
  }

  protected overrideResources(): void {
    // Resource adapters are constructed explicitly in these tests.
  }
}

afterEach(() => vi.restoreAllMocks());

describe.each(['OpenAI', 'Azure'] as const)('%s PII size rejection in preflight', (provider) => {
  describe.each(['chat', 'responses'] as const)('%s', (api) => {
    it.each([false, true])(
      'blocks before transmission with block=%s, regardless of execution-error policy',
      async (block) => {
        const fetch = vi.fn();
        const resource =
          provider === 'Azure'
            ? new AzureOpenAI({
                apiKey: 'test-key',
                endpoint: 'https://example.invalid',
                apiVersion: '2024-10-21',
                fetch,
              })
            : new OpenAI({ apiKey: 'test-key', fetch });
        const client = new PreflightClient(resource, block);
        for (const raiseGuardrailErrors of [false, true]) {
          client.raiseGuardrailErrors = raiseGuardrailErrors;
          const text = '%78'.repeat(10_001);
          const pending =
            api === 'chat'
              ? new Chat(client).completions.create({
                  model: 'test-model',
                  messages: [{ role: 'user', content: text }],
                })
              : new Responses(client).create({ model: 'test-model', input: text });
          await expect(pending).rejects.toBeInstanceOf(GuardrailTripwireTriggered);
          expect(fetch).not.toHaveBeenCalled();
        }
      }
    );
  });
});

describe.each(['chat', 'responses'] as const)('%s PII transmission', (api) => {
  it('sends only masked text for plain, invisible and encoded addresses', async () => {
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json(api === 'chat' ? { choices: [] } : { output: [] })
    );
    const resource = new OpenAI({ apiKey: 'test-key', fetch });
    const client = new PreflightClient(resource, false);
    const text =
      '👩‍💻 Ａ jane@example.org, alice\u2063@example.org, test%40example.org, YWxpY\r\n2VAZXhhbXBsZS5vcmc= ✈️';
    const expected = '👩‍💻 Ａ <EMAIL_ADDRESS>, <EMAIL_ADDRESS>, <EMAIL_ADDRESS>, <EMAIL_ADDRESS> ✈️';

    if (api === 'chat') {
      await new Chat(client).completions.create({
        model: 'test-model',
        messages: [{ role: 'user', content: text }],
      });
    } else {
      await new Responses(client).create({ model: 'test-model', input: text });
    }

    expect(fetch).toHaveBeenCalledOnce();
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(api === 'chat' ? body.messages[0].content : body.input).toBe(expected);
  });
});

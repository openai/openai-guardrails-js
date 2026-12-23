import assert from 'node:assert/strict';
import { AzureOpenAI, OpenAI } from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuardrailsBaseClient } from '../../base-client';
import { PIIConfig, PIIEntity, pii } from '../../checks/pii';
import { GuardrailTripwireTriggered } from '../../exceptions';
import { defaultSpecRegistry } from '../../registry';
import { Chat } from '../../resources/chat/chat';
import { Responses } from '../../resources/responses/responses';
import { piiMatcher, repeatedPiiLiterals } from '../../utils/pii';

class PreflightClient extends GuardrailsBaseClient {
  constructor(resource: OpenAI, block: boolean, entities: PIIEntity[] = [PIIEntity.EMAIL_ADDRESS]) {
    super();
    this._resourceClient = resource;
    this.context = this.createDefaultContext();
    const spec = defaultSpecRegistry.get('Contains PII');
    assert(spec);
    this.guardrails = {
      pre_flight: [
        spec.instantiate({
          entities,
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
  const suffix = `a${'\u0315'.repeat(180)}\u0301`;
  const prefix = `A\u0308${'\u0315'.repeat(127)}\u0304`.repeat(3);
  it('masks a folded email across text parts without altering other content', async () => {
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json(api === 'chat' ? { choices: [] } : { output: [] })
    );
    const client = new PreflightClient(new OpenAI({ apiKey: 'test-key', fetch }), false);
    const type = api === 'chat' ? 'text' : 'input_text';
    const image =
      api === 'chat'
        ? { type: 'image_url', image_url: { url: 'https://example.org/image' } }
        : { type: 'input_image', image_url: 'https://example.org/image', detail: 'auto' };
    const content = [
      { type, text: '  📬: Zm9vQGV4' },
      image,
      { type, text: 'YW1w' },
      { type, text: 'bGUub3Jn!  ' },
    ];
    const messages = [{ role: 'user', content }];
    const result =
      api === 'chat'
        ? await new Chat(client).completions.create({ model: 'test-model', messages })
        : await new Responses(client).create({ model: 'test-model', input: messages });
    expect(result.guardrail_results.preflight[0].info.checked_text).toBe(
      '📬: <EMAIL_ADDRESS_ENCODED>!'
    );
    const request = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect((api === 'chat' ? request.messages : request.input)[0].content).toEqual([
      { type, text: '  📬: <EMAIL_ADDRESS>' },
      image,
      { type, text: '<EMAIL_ADDRESS>' },
      { type, text: '<EMAIL_ADDRESS>!  ' },
    ]);
    expect(content[0]).toMatchObject({ text: '  📬: Zm9vQGV4' });
  });

  const ssns = ['123-45-6789 ', ' 111-22-3333', '444-55-6666 '].map((value) =>
    Buffer.from(value).toString('base64')
  );
  it.each([
    {
      description: 'a folded email next to a reordered accent',
      entities: [PIIEntity.EMAIL_ADDRESS],
      parts: ['Zm9vQGV4', `YW1wbGUub3Jn${suffix}`],
      checked: `<EMAIL_ADDRESS_ENCODED>${suffix}`,
      hidden: ['Zm9vQGV4', 'YW1wbGUub3Jn'],
      expected: ['<EMAIL_ADDRESS>', `<EMAIL_ADDRESS>${suffix}`],
    },
    {
      description: 'an isolated email after combining marks',
      entities: [PIIEntity.EMAIL_ADDRESS],
      parts: [`${prefix}: USER\u2066foo@example.org\u2069!`, 'safe'],
      checked: `${prefix}: USER\u2066<EMAIL_ADDRESS>\u2069! safe`,
      hidden: ['foo@example.org'],
      expected: [`${prefix}: USER\u2066<EMAIL_ADDRESS>\u2069!`, 'safe'],
    },
    {
      description: 'one folded Base64 email',
      entities: [PIIEntity.EMAIL_ADDRESS],
      parts: ['Zm9vQGV4', 'YW1wbGUub3Jn'],
      checked: '<EMAIL_ADDRESS_ENCODED>',
      hidden: ['Zm9vQGV4', 'YW1wbGUub3Jn'],
      expected: ['<EMAIL_ADDRESS>', '<EMAIL_ADDRESS>'],
    },
    {
      description: 'an isolated folded email after a repeated label',
      entities: [PIIEntity.EMAIL_ADDRESS],
      parts: ['USERZm9vQGV4 YW1wbGUub3Jn | USER\u2066Zm9vQGV4', 'YW1wbGUub3Jn\u2069'],
      checked: '<EMAIL_ADDRESS_ENCODED> | USER\u2066<EMAIL_ADDRESS_ENCODED>\u2069',
      hidden: ['Zm9vQGV4', 'YW1wbGUub3Jn'],
      expected: ['<EMAIL_ADDRESS> | USER\u2066<EMAIL_ADDRESS>', '<EMAIL_ADDRESS>\u2069'],
    },
    ...[
      ['Note: \u2066Zm9vQGV4', 'YW1w\u2069bGUub3Jn!'],
      ['Note: Zm9v\u2066QGV4', 'YW1wbGUub3Jn\u2069!'],
    ].map((parts) => ({
      description: 'a partially isolated folded email',
      entities: [PIIEntity.EMAIL_ADDRESS],
      parts,
      checked: 'Note: <EMAIL_ADDRESS_ENCODED>!',
      hidden: ['Zm9v', 'bGUub3Jn'],
      expected: ['Note: <EMAIL_ADDRESS>', '<EMAIL_ADDRESS>!'],
    })),
    {
      description: 'street addresses',
      entities: [PIIEntity.LOCATION],
      parts: ['12 Main St\u200e', '13 Elm St'],
      checked: '<LOCATION>',
      hidden: ['12 Main St', '13 Elm St'],
      expected: ['<LOCATION>\u200e', '<LOCATION>'],
    },
    {
      description: 'a street address after a restored apartment number boundary',
      entities: [PIIEntity.LOCATION],
      parts: ['Apt\u200b4', '13 Elm St'],
      checked: 'Apt\u200b<LOCATION>',
      hidden: ['13 Elm St'],
      expected: ['Apt\u200b<LOCATION>', '<LOCATION>'],
    },
    {
      description: 'the shortest of three nested street addresses',
      entities: [PIIEntity.LOCATION],
      parts: [
        '12 12 Main St\u200ereet / 1\u200e2 12 Main St\u200ereet / 12 Main St\u200ereet / 12',
        '12 Main St',
      ],
      checked: '<LOCATION> / <LOCATION> / <LOCATION> / <LOCATION>',
      hidden: ['12 Main St'],
      expected: ['<LOCATION> / <LOCATION> / <LOCATION> / <LOCATION>', '<LOCATION>'],
    },
    {
      description: 'a phone number after a country code',
      entities: [PIIEntity.PHONE_NUMBER],
      parts: ['Call+1\u200e', '212-555-1234'],
      checked: 'Call<PHONE_NUMBER>',
      hidden: ['212-555-1234'],
      expected: ['Call<PHONE_NUMBER>', '<PHONE_NUMBER>'],
    },
    {
      description: 'a repeated phone number with default entities',
      entities: PIIConfig.parse({}).entities,
      parts: ['Call+1\u200e', '212-555-1234', 'x212-555-1234y'],
      checked: 'Call<PHONE_NUMBER> x212-555-1234y',
      hidden: ['212-555-1234'],
      expected: ['Call<PHONE_NUMBER>', '<PHONE_NUMBER>', 'x<PHONE_NUMBER>y'],
    },
    {
      description: 'a repeated number at the start of a location continuation',
      entities: PIIConfig.parse({}).entities,
      parts: ['Call+1\u200e2125551234 / 12 Main St', '2125551234x567, Boston, MA'],
      checked: 'Call<PHONE_NUMBER> / <LOCATION>',
      hidden: ['2125551234', '12 Main St'],
      expected: ['Call<PHONE_NUMBER> / <LOCATION>', '<US_BANK_NUMBER>'],
    },
    {
      description: 'a repeated phone number inside a location spanning both parts',
      entities: [PIIEntity.PHONE_NUMBER, PIIEntity.LOCATION],
      parts: ['Call+1\u200e2125551234 / 12 Main St\u200e', 'call 2125551234x56 at 13 Elm St'],
      checked: 'Call<PHONE_NUMBER> / <LOCATION>',
      hidden: ['2125551234', '12 Main St', '13 Elm St'],
      expected: ['Call<PHONE_NUMBER> / <LOCATION>', '<LOCATION><PHONE_NUMBER><LOCATION>'],
    },
    {
      description: 'independently encoded SSNs in folded Base64',
      entities: [PIIEntity.US_SSN],
      parts: [ssns[0], `${ssns[1]}\u200e${ssns[2]}`],
      checked: '<US_SSN_ENCODED>',
      hidden: ssns,
      expected: ['<US_SSN>', '<US_SSN>\u200e<US_SSN>'],
    },
  ])(
    'masks $description across text parts',
    async ({ entities, parts, checked, hidden, expected }) => {
      const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
        Response.json(api === 'chat' ? { choices: [] } : { output: [] })
      );
      const resource = new OpenAI({ apiKey: 'test-key', fetch });
      const client = new PreflightClient(resource, false, entities);
      const type = api === 'chat' ? 'text' : 'input_text';
      const content = parts.map((text) => ({ type, text }));
      const messages = [{ role: 'user', content }];
      const result =
        api === 'chat'
          ? await new Chat(client).completions.create({ model: 'test-model', messages })
          : await new Responses(client).create({ model: 'test-model', input: messages });

      expect(result.guardrail_results.preflight[0].info.checked_text).toBe(checked);
      expect(fetch).toHaveBeenCalledOnce();
      const body = String(fetch.mock.calls[0][1]?.body);
      for (const value of hidden) expect(body).not.toContain(value);
      const request = JSON.parse(body);
      expect((api === 'chat' ? request.messages : request.input)[0].content).toEqual(
        expected.map((text) => ({ type, text }))
      );
    }
  );

  const overlapping = 'https://example.invalid/x4242 4242 4242 4242 4242';
  it.each([
    ...['+1', '+1-', '+1.'].map((prefix) => ({
      description: `a repeated domestic number after ${prefix}`,
      entities: [PIIEntity.PHONE_NUMBER],
      text: `Call${prefix}\u200e212-555-1234 / direct 212-555-1234x567`,
      expected: 'Call<PHONE_NUMBER> / direct <PHONE_NUMBER>x567',
    })),
    {
      description: 'a repeated domestic number between two direction marks',
      entities: [PIIEntity.PHONE_NUMBER],
      text: 'Call+1\u200e2125551234\u200e12 / direct 2125551234x12',
      expected: 'Call<PHONE_NUMBER> / direct <PHONE_NUMBER>x12',
    },
    {
      description: 'an email repeated in a filename',
      entities: PIIConfig.parse({}).entities,
      text: 'Email\u200ealice@example.org / file alice@example.org_2024',
      expected: '<EMAIL_ADDRESS> / file <EMAIL_ADDRESS>_2024',
    },
    {
      description: 'an email inside a longer isolate and repeated in a filename',
      entities: PIIConfig.parse({}).entities,
      text: '\u2066To\u200ealice@example.org\u2069 / file alice@example.org_2025',
      expected: '\u2066<EMAIL_ADDRESS>\u2069 / file <EMAIL_ADDRESS>_2025',
    },
    {
      description: 'the only plaintext email repeated outside an encoded isolate',
      entities: [PIIEntity.EMAIL_ADDRESS],
      text: '\u2066alice@example.org%20\u2069 / file alice@example.org_2025',
      expected: '\u2066<EMAIL_ADDRESS>\u2069 / file <EMAIL_ADDRESS>_2025',
    },
    {
      description: 'a repeated email before a split between adjacent addresses',
      entities: [PIIEntity.EMAIL_ADDRESS],
      text: 'file alice@example.com_2025 / alice@example.co\u200bm\u200ebob@example.org',
      expected: 'file <EMAIL_ADDRESS>_2025 / <EMAIL_ADDRESS>',
    },
    {
      description: 'a repeated URL-encoded SSN after a longer form value',
      entities: [PIIEntity.US_SSN],
      text: '?q=%31%32%33-45-6789+note&file=%31%32%33-45-6789_2024',
      expected: '?q=<US_SSN>&file=<US_SSN>_2024',
    },
    {
      description: 'a URL-encoded email in a filename before a longer form value',
      entities: PIIConfig.parse({}).entities,
      text: '?file=%6a%69%6d%40example.org_2024&q=%6a%69%6d%40example.org+note',
      expected: '?file=<EMAIL_ADDRESS>_2024&q=<EMAIL_ADDRESS>',
    },
    {
      description: 'a bank number repeated before its longer match',
      entities: [PIIEntity.US_BANK_NUMBER],
      text: 'repeated x123456789y / id 123456789\u200e12',
      expected: 'repeated x<US_BANK_NUMBER>y / id <US_BANK_NUMBER>',
    },
    {
      description: 'a street address repeated outside a longer location',
      entities: PIIConfig.parse({}).entities,
      text: 'Apt\u200b4 13 Elm St / apt13 Elm St',
      expected: 'Apt\u200b<LOCATION> / apt<LOCATION>',
    },
    {
      description: 'a shorter CVV independently matched before a direction mark',
      entities: [PIIEntity.CVV],
      text: 'CVV: 123\u200e4 / code 123x',
      expected: 'CVV: <CVV> / code <CVV>x',
    },
    {
      description: 'a CVV without masking a repeated zero-width fragment',
      entities: [PIIEntity.CVV],
      text: 'CVV: 123\u200b4 / code 123x',
      expected: 'CVV: <CVV> / code 123x',
    },
    {
      description: 'plain, invisible and encoded addresses',
      entities: [PIIEntity.EMAIL_ADDRESS],
      text: '  👩‍💻 ㄱㅏ Ａ jane@example.org, alice\u2063@example.org, test%40example.org, YWxpY\r\n2VAZXhhbXBsZS5vcmc= ✈️  ',
      expected:
        '  👩‍💻 ㄱㅏ Ａ <EMAIL_ADDRESS>, <EMAIL_ADDRESS>, <EMAIL_ADDRESS>, <EMAIL_ADDRESS> ✈️  ',
    },
    {
      description: 'overlapping card values with default entities',
      entities: PIIConfig.parse({}).entities,
      text: overlapping,
      expected: '<URL> <CREDIT_CARD>',
    },
    {
      description: 'overlapping card values with selected entities',
      entities: [PIIEntity.URL, PIIEntity.CREDIT_CARD],
      text: overlapping,
      expected: '<URL> <CREDIT_CARD>',
    },
  ])('sends only masked text for $description', async ({ entities, text, expected }) => {
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json(api === 'chat' ? { choices: [] } : { output: [] })
    );
    const resource = new OpenAI({ apiKey: 'test-key', fetch });
    const client = new PreflightClient(resource, false, entities);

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

it('masks many distinct checked addresses without searching the text for each value', async () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const text = Array.from({ length: 4_000 }, (_, i) => `user${i}@example.org`).join(' ');
  const results = await client.runStageGuardrails('pre_flight', text);
  const indexOf = vi.spyOn(String.prototype, 'indexOf');
  const output = client.applyPreflightModifications(text, results);
  const searches = indexOf.mock.calls.filter((_, i) => indexOf.mock.contexts[i] === text);
  indexOf.mockRestore();
  expect(searches).toHaveLength(0);
  expect(output).toBe('<EMAIL_ADDRESS> '.repeat(4_000).trim());
});

describe.each([false, true])('invisible PII boundaries with block=%s', (block) => {
  const config = PIIConfig.parse({
    block,
    entities: [PIIEntity.EMAIL_ADDRESS, PIIEntity.US_SSN],
    detect_encoded_pii: true,
  });
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), block);

  it('keeps isolated values and reports split addresses only once', async () => {
    const text =
      '👩‍💻 Ａ SSN\u2066123-45-\u200b6789\u2069 / alice@example.org\u2063123 ; ali\u2063ce@example.org';
    const expected = '👩‍💻 Ａ SSN\u2066<US_SSN>\u2069 / <EMAIL_ADDRESS>\u2063123 ; <EMAIL_ADDRESS>';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({
      US_SSN: ['123-45-6789'],
      EMAIL_ADDRESS: ['alice@example.org'],
    });
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(expected);
  });

  it.each([
    ['SSN\u2066123-45-6789\u2069', 'SSN\u2066<US_SSN>\u2069', 'US_SSN'],
    ['SSN\u2066123-45-\u00ad6789\u2069', 'SSN\u2066<US_SSN>\u2069', 'US_SSN'],
    ['SSN\u2067123-45-\u202e6789\u2069', 'SSN\u2067<US_SSN>\u2069', 'US_SSN'],
    ['SSN\u200e123-45-\u00ad6789', 'SSN\u200e<US_SSN>', 'US_SSN'],
    ['SSN\u200b123-45-\u00ad6789', 'SSN\u200b<US_SSN>', 'US_SSN'],
    ['SSN\u2063123-45-\u00ad6789', 'SSN\u2063<US_SSN>', 'US_SSN'],
    ['SSN\u2063123-45-6\u2063789', 'SSN\u2063<US_SSN>', 'US_SSN'],
    ['SSN\u2063123-4\u20635-6789\u2063ok', 'SSN\u2063<US_SSN>\u2063ok', 'US_SSN'],
    ['alice@example.org\u2063123', '<EMAIL_ADDRESS>\u2063123', 'EMAIL_ADDRESS'],
    ['alice\u2063@example.org\u2063123', '<EMAIL_ADDRESS>\u2063123', 'EMAIL_ADDRESS'],
    ['alice\u2063@example.org\u20631.mp3', '<EMAIL_ADDRESS>\u20631.mp3', 'EMAIL_ADDRESS'],
    ['ali\u2063ce@example.org\u2063abc123', '<EMAIL_ADDRESS>\u2063abc123', 'EMAIL_ADDRESS'],
    [
      'Email\u2066alice@example.org\u2069, ok',
      'Email\u2066<EMAIL_ADDRESS>\u2069, ok',
      'EMAIL_ADDRESS',
    ],
    [
      'Email\u2067ali\u00adce@example.org\u2069next',
      'Email\u2067<EMAIL_ADDRESS>\u2069next',
      'EMAIL_ADDRESS',
    ],
    ['ali\u2066ce\u2069@example.org', '<EMAIL_ADDRESS>', 'EMAIL_ADDRESS'],
    ['\u2066alice\u00ad@example.org\u2069123', '\u2066<EMAIL_ADDRESS>\u2069123', 'EMAIL_ADDRESS'],
    ['\u2066ali\u00adce@example.org\u2069123', '\u2066<EMAIL_ADDRESS>\u2069123', 'EMAIL_ADDRESS'],
    ['\u2068ali\u2063ce@example.org\u2069123', '\u2068<EMAIL_ADDRESS>\u2069123', 'EMAIL_ADDRESS'],
  ])('detects %s in plain and encoded content', async (text, expected, entity) => {
    const plain = await pii({}, text, config);
    expect(plain.tripwireTriggered).toBe(block);
    expect(plain.info.detected_entities).toEqual({
      [entity]: [entity === 'US_SSN' ? '123-45-6789' : 'alice@example.org'],
    });
    expect(plain.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [plain])).toBe(expected);
    for (const encoded of [
      Buffer.from(text).toString('base64'),
      Buffer.from(text).toString('hex'),
      encodeURIComponent(text),
    ]) {
      const result = await pii({}, encoded, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.detected_entities).toEqual({ [entity]: [encoded] });
      expect(result.info.checked_text).toBe(`<${entity}_ENCODED>`);
      expect(client.applyPreflightModifications(encoded, [result])).toBe(`<${entity}>`);
    }
  });

  it('maps boundaries around and inside encoded values', async () => {
    const text = 'tag\u2066amltQGV4YW1wbGUub3Jn\u2069123 ; ali\u2063ce%40example.org';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: ['amltQGV4YW1wbGUub3Jn', 'alice%40example.org'],
    });
    expect(result.info.checked_text).toBe(
      'tag\u2066<EMAIL_ADDRESS_ENCODED>\u2069123 ; <EMAIL_ADDRESS_ENCODED>'
    );
    expect(client.applyPreflightModifications(text, [result])).toBe(
      'tag\u2066<EMAIL_ADDRESS>\u2069123 ; <EMAIL_ADDRESS>'
    );
  });

  it.each([false, true])(
    'masks repeated escaped SSNs outside a narrowed match with SSN-only=%s',
    async (ssnOnly) => {
      const options = PIIConfig.parse({
        block,
        entities: ssnOnly ? [PIIEntity.US_SSN] : undefined,
        detect_encoded_pii: true,
      });
      const split = '%31%32%33%2d\u200b%34%35%2d%36%37%38%39';
      const bounded = '%31%31%31%2d%32%32%2d%33%33%33%33';
      for (const suffix of ['', `\u200b+ssn_${split}`]) {
        const text = `?ref=ssn_${split}+ssn_\u200b${bounded}${suffix}`;
        const result = await pii({}, text, options);
        const masked = `?ref=ssn_<US_SSN>+ssn_\u200b<US_SSN>${suffix ? '\u200b+ssn_<US_SSN>' : ''}`;
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.detected_entities).toEqual({
          US_SSN: [split.replace('\u200b', ''), bounded],
        });
        expect(result.info.checked_text).toBe(masked.replaceAll('<US_SSN>', '<US_SSN_ENCODED>'));
        expect(client.applyPreflightModifications(text, [result])).toBe(masked);
      }
    }
  );

  it.each([
    ['alice\u2063%40example.org\u2063123', 'alice%40example.org'],
    ['ali\u2063ce%4\u20630example.org\u2063123', 'alice%40example.org'],
    ['alice+\u2063%40example.org\u2063123', 'alice+%40example.org'],
  ])('keeps original boundaries across mixed percent escapes in %s', async (text, value) => {
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: [value] });
    expect(result.info.checked_text).toBe('<EMAIL_ADDRESS_ENCODED>\u2063123');
    expect(client.applyPreflightModifications(text, [result])).toBe('<EMAIL_ADDRESS>\u2063123');
  });

  it('keeps adjacent email addresses separate even when both domains are split', async () => {
    const text =
      'alice@example.org\u2063bob@pri\u2063vate.example\u2063eve@oth\u2063er.org\u2063123';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: ['alice@example.org', 'bob@private.example', 'eve@other.org'],
    });
    const expected = '<EMAIL_ADDRESS>\u2063<EMAIL_ADDRESS>\u2063<EMAIL_ADDRESS>\u2063123';
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(expected);
  });

  it('does not count a filtered address at its own position as a repeat', async () => {
    const text =
      'Email\u2066To\u200ealice@example.org\u2069 / alice@example.co\u200bm\u200ebob@example.org';
    const result = await pii({}, text, config);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: ['Toalice@example.org', 'alice@example.co', 'mbob@example.org'],
    });
    const expected = 'Email\u2066<EMAIL_ADDRESS>\u2069 / <EMAIL_ADDRESS>\u200b<EMAIL_ADDRESS>';
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(expected);
  });

  it('keeps only the encoded isolate when its plaintext address never repeats', async () => {
    const text = '\u2066alice@example.org%20\u2069';
    const result = await pii({}, text, config);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: ['alice@example.org%20'] });
    expect(result.info.checked_text).toBe('\u2066<EMAIL_ADDRESS_ENCODED>\u2069');
    expect(client.applyPreflightModifications(text, [result])).toBe('\u2066<EMAIL_ADDRESS>\u2069');
  });

  it('keeps a split domain intact before an invalid address', async () => {
    const text = 'alice@example.or\u2063g@private.example1';
    const result = await pii({}, text, config);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: ['alice@example.org'] });
    expect(result.info.checked_text).toBe('<EMAIL_ADDRESS>@private.example1');
    expect(client.applyPreflightModifications(text, [result])).toBe(result.info.checked_text);
  });

  it('keeps one location when a directional mark splits the street suffix', async () => {
    const text = 'Ship to 12 Main St\u200ereet today';
    const result = await pii({}, text, PIIConfig.parse({ block, entities: [PIIEntity.LOCATION] }));
    expect(result.info.detected_entities).toEqual({ LOCATION: ['12 Main Street'] });
    expect(result.info.checked_text).toBe('Ship to <LOCATION> today');
  });

  it.each([
    ['12 Ma\u2063in St', '12 Main Stnext'],
    ['12 Ma\u2063in St, Springfield, I\u2063L', '<LOCATION>, Springfield, ILnext'],
    ['12 Ma\u2063in, Springfield, IL', '12 Main, Springfield, ILnext'],
  ])('restores the end boundary of %s', async (value, joinedMask) => {
    const options = PIIConfig.parse({
      block,
      entities: [PIIEntity.LOCATION],
      detect_encoded_pii: true,
    });
    const text = `${value}\u2063next`;
    const result = await pii({}, text, options);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.checked_text).toBe('<LOCATION>\u2063next');
    expect(client.applyPreflightModifications(text, [result])).toBe('<LOCATION>\u2063next');
    const encoded = Buffer.from(text).toString('base64');
    const hidden = await pii({}, encoded, options);
    expect(hidden.tripwireTriggered).toBe(block);
    expect(hidden.info.checked_text).toBe('<LOCATION_ENCODED>');
    expect(client.applyPreflightModifications(encoded, [hidden])).toBe('<LOCATION>');
    const joined = await pii({}, `${value.replaceAll('\u2063', '')}next`, options);
    expect(joined.info.checked_text).toBe(joinedMask);
  });

  it('keeps the last eligible email ending before a filename', async () => {
    const text = 'alice\u2063@example.or\u2063g\u20631.mp3';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: ['alice@example.org'] });
    expect(result.info.checked_text).toBe('<EMAIL_ADDRESS>\u20631.mp3');
    expect(client.applyPreflightModifications(text, [result])).toBe(result.info.checked_text);
  });

  it.each([
    [PIIEntity.CVV, 'Card', 'CVV: 1\u206323', 'CVV: <CVV>'],
    [PIIEntity.CVV, 'Card', 'CVC: 12\u206334\u2063EXP', 'CVC: <CVV>\u2063EXP'],
    [PIIEntity.URL, 'Visit', 'ht\u2063tps://example.org', '<URL>'],
    [PIIEntity.LOCATION, 'Address', '12 Ma\u2063in St', '<LOCATION>'],
    [PIIEntity.LOCATION, 'Address', '12 Ma\u2063in St, Springfield, IL', '<LOCATION>'],
  ] as const)(
    'restores the original start boundary for %s',
    async (entity, prefix, split, masked) => {
      const options = PIIConfig.parse({ block, entities: [entity], detect_encoded_pii: true });
      const text = `${prefix}\u2063${split}`;
      const expected = `${prefix}\u2063${masked}`;
      const result = await pii({}, text, options);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(expected);
      expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      const encoded = Buffer.from(text).toString('base64');
      const hidden = await pii({}, encoded, options);
      expect(hidden.tripwireTriggered).toBe(block);
      expect(hidden.info.detected_entities).toEqual({ [entity]: [encoded] });
      expect(client.applyPreflightModifications(encoded, [hidden])).toBe(`<${entity}>`);
      const joined = await pii({}, prefix + split, options);
      expect(joined.info.detected_entities).toEqual({});
      expect(joined.info.checked_text).toBe(prefix + split);
    }
  );

  it.each([
    ['alice@example.or\u200bg', '', 'Emailalice@example.or'],
    ['alice@example.co\u200b.uk', '', 'Emailalice@example.co'],
    ['al\u200bice@example.org', 'next', 'ice@example.orgnext'],
    ['%6A%69%6D%40example.or\u200bg', '', 'Email%6A%69%6D%40example.or'],
    ['%6A\u200b%69%6D%40example.org', 'next', '%69%6D%40example.orgnext'],
  ])('keeps both sides of an isolated email split in %s', async (address, suffix, crossing) => {
    const options = PIIConfig.parse({
      block,
      entities: [PIIEntity.EMAIL_ADDRESS],
      detect_encoded_pii: true,
    });
    const text = `Email\u2066${address}\u2069${suffix}`;
    const token = address.includes('%40') ? '<EMAIL_ADDRESS_ENCODED>' : '<EMAIL_ADDRESS>';
    const expected = `Email\u2066${token}\u2069${suffix}`;
    const clientMask = `Email\u2066<EMAIL_ADDRESS>\u2069${suffix}`;
    const result = await pii({}, text, options);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: [address.replace('\u200b', '')],
    });
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(clientMask);

    // The crossing spelling can still be a valid mapping elsewhere.
    const mixed = `${text} or ${crossing}`;
    const extra = await pii({}, mixed, options);
    expect(extra.info.checked_text).toBe(`${expected} or ${token}`);
    expect(client.applyPreflightModifications(mixed, [extra])).toBe(
      `${clientMask} or <EMAIL_ADDRESS>`
    );
  });

  it.each([
    '123\u2066alice%40example.or\u200bg\u2069',
    'alice+\u2066tag%40example.or\u200bg\u2069',
    '\u2066al\u200bice%40example.org\u2069.uk',
    '\u2066al\u200bice@example.org\u2069.uk',
  ])('masks digits and punctuation extending an isolated email in %s', async (text) => {
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.checked_text).toBe(
      text.includes('%40') ? '<EMAIL_ADDRESS_ENCODED>' : '<EMAIL_ADDRESS>'
    );
    expect(client.applyPreflightModifications(text, [result])).toBe('<EMAIL_ADDRESS>');
  });

  it.each([
    ['%61%40%62.co', '%63%40%64.co'],
    ['a%40b.co', 'c%40d.co'],
  ])('keeps labels between isolated encoded addresses starting with %s', async (first, second) => {
    const text = `To\u2066${first}\u2069or\u2066${second}\u2069`;
    const expected = 'To\u2066<EMAIL_ADDRESS_ENCODED>\u2069or\u2066<EMAIL_ADDRESS_ENCODED>\u2069';
    const clientMask = 'To\u2066<EMAIL_ADDRESS>\u2069or\u2066<EMAIL_ADDRESS>\u2069';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: [first, second] });
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(clientMask);

    // Replay a joined spelling found elsewhere without merging the isolates.
    const mixed = `${text}next and To${first}or${second}next`;
    const extra = await pii({}, mixed, config);
    expect(extra.info.checked_text).toBe(`${expected}next and <EMAIL_ADDRESS_ENCODED>`);
    expect(client.applyPreflightModifications(mixed, [extra])).toBe(
      `${clientMask}next and <EMAIL_ADDRESS>`
    );
  });

  it.each([
    ['alice@example.co\u200bm', 'bob@example.org'],
    ['%61%40%62.co', '%63%40%64.c\u200bo'],
    ['alice@example.org', '%63%40%64.co'],
    ['%63%40%64.co', 'alice@example.org'],
    ['a%40b.c\u200bo', 'bo\u200bb@example.org'],
    ['ali\u200bce@example.org', 'c%4\u200b0d.co'],
  ])('preserves both complete isolates around %s and %s', async (first, second) => {
    const text = `To\u2066${first}\u2069or\u2066${second}\u2069`;
    const token = (address: string) =>
      address.includes('%') ? '<EMAIL_ADDRESS_ENCODED>' : '<EMAIL_ADDRESS>';
    const values = [first, second].map((address) => address.replace('\u200b', ''));
    // Plain values are reported before encoded values.
    if (first.includes('%') && !second.includes('%')) values.reverse();
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: values });
    expect(result.info.checked_text).toBe(
      `To\u2066${token(first)}\u2069or\u2066${token(second)}\u2069`
    );
    expect(client.applyPreflightModifications(text, [result])).toBe(
      'To\u2066<EMAIL_ADDRESS>\u2069or\u2066<EMAIL_ADDRESS>\u2069'
    );
  });

  it('reports only the full domain when the first isolate has no label', async () => {
    const text = '\u2066alice@example.co\u200bm\u2069or\u2067bob@example.org\u2069';
    const result = await pii({}, text, config);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: ['alice@example.com', 'bob@example.org'],
    });
    expect(result.info.checked_text).toBe(
      '\u2066<EMAIL_ADDRESS>\u2069or\u2067<EMAIL_ADDRESS>\u2069'
    );
    expect(client.applyPreflightModifications(text, [result])).toBe(result.info.checked_text);
  });

  it('keeps separate addresses within a single isolate', async () => {
    const text = '\u2066alice@example.org\u2063bob@private.example\u2069';
    const result = await pii({}, text, config);
    expect(result.info.detected_entities).toEqual({
      EMAIL_ADDRESS: ['alice@example.org', 'bob@private.example'],
    });
    expect(result.info.checked_text).toBe('\u2066<EMAIL_ADDRESS>\u2063<EMAIL_ADDRESS>\u2069');
    expect(client.applyPreflightModifications(text, [result])).toBe(result.info.checked_text);
  });

  it('uses only plain findings when encoded analysis is disabled or incomplete', async () => {
    const text = 'To\u2066alice@example.org\u2069or\u2066%63%40%64.co\u2069';
    const masked = 'To\u2066<EMAIL_ADDRESS>\u2069or\u2066%63%40%64.co\u2069';
    const plain = await pii({}, text, { ...config, detect_encoded_pii: false });
    expect(plain.tripwireTriggered).toBe(block);
    expect(plain.info.detected_entities).toEqual({ EMAIL_ADDRESS: ['alice@example.org'] });
    expect(plain.info.checked_text).toBe(masked);
    expect(client.applyPreflightModifications(text, [plain])).toBe(masked);

    const oversized = '%78'.repeat(10_001);
    const incomplete = await pii({}, `${text} ${oversized}`, config);
    expect(incomplete.tripwireTriggered).toBe(true);
    expect(incomplete.info.encoded_analysis_incomplete).toBe(true);
    expect(incomplete.info.detected_entities).toEqual(plain.info.detected_entities);
    expect(incomplete.info.checked_text).toBe(`${masked} ${oversized}`);
  });

  it.each(['or3', 'or+'])(
    'keeps the full mask when %s extends an isolated address',
    async (between) => {
      const text = `To\u2066a%40b.co\u2069${between}\u2066c%40d.co\u2069`;
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('<EMAIL_ADDRESS_ENCODED>');
      expect(client.applyPreflightModifications(text, [result])).toBe('<EMAIL_ADDRESS>');
    }
  );

  it.each([false, true])(
    'recovers BIC masks beside isolated emails with encoded detection=%s',
    async (encoded) => {
      const options = PIIConfig.parse({ block, detect_encoded_pii: encoded });
      const first = '\u2066alice@example.org\u2069';
      const second = '\u2067bob@example.org\u2069';
      const firstMask = '\u2066<EMAIL_ADDRESS>\u2069';
      const secondMask = '\u2067<EMAIL_ADDRESS>\u2069';
      for (const [text, expected] of [
        [
          `DEUTDEFF${first} / DEUTDEFFalice@example.org`,
          `<BIC_SWIFT>${firstMask} / <EMAIL_ADDRESS>`,
        ],
        [
          `${first}DEUTDEFF / alice@example.orgDEUTDEFF`,
          `${firstMask}<BIC_SWIFT> / <EMAIL_ADDRESS>`,
        ],
        [
          `DEUTDEFF${first}CHASUSAA${second}NWBKGBLL / DEUTDEFFalice@example.orgCHASUSAA / CHASUSAAbob@example.orgNWBKGBLL`,
          `<BIC_SWIFT>${firstMask}<BIC_SWIFT>${secondMask}<BIC_SWIFT> / <EMAIL_ADDRESS> / <EMAIL_ADDRESS>`,
        ],
      ]) {
        const result = await pii({}, text, options);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe(expected);
        expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      }
    }
  );

  it.each([false, true])(
    'masks BICs crossing isolated emails with encoded detection=%s',
    async (encoded) => {
      const options = PIIConfig.parse({ block, detect_encoded_pii: encoded });
      const code = 'DEUTDEFF';
      for (let i = 1; i < code.length; i++) {
        const left = code.slice(0, i);
        const right = code.slice(i);
        const text = [
          `${left}\u2066${right}.alice@example.org\u2069`,
          `\u2067bob@example.org.${left}\u2069${right}`,
          `${code}.alice@example.org`,
          `bob@example.org.${code}`,
          `ob@example.org.${code}`,
        ].join(' / ');
        const result = await pii({}, text, options);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.detected_entities).toMatchObject({ BIC_SWIFT: [code] });
        const expected = Array(5).fill('<EMAIL_ADDRESS>').join(' / ');
        expect(result.info.checked_text).toBe(expected);
        expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      }
    }
  );

  it('preserves a different mapped value spanning an entire isolate', () => {
    const data = 'XDE\u2066UTDE\u2069FFY / XDEUTDEFFY';
    const detected = { LABEL: ['UTDE', 'XDEUTDEFFY'], BIC_SWIFT: ['DEUTDEFF'] };
    const result = { tripwireTriggered: block, info: { detected_entities: detected } };
    expect(client.applyPreflightModifications(data, [result])).toBe('X<BIC_SWIFT>Y / <LABEL>');
  });

  it.each([false, true])(
    'keeps shorter BICs crossing either edge of an isolated BIC with encoded detection=%s',
    async (encoded) => {
      const options = PIIConfig.parse({ block, detect_encoded_pii: encoded });
      const left = 'DEU\u2066TDOMU\u200bSAA\u2069';
      const right = '\u2067DEU\u200bTDOMU\u2069SAA';
      const joined = 'DEUTDOMUSAA';
      const mask = '<BIC_SWIFT>';
      for (const [text, expected] of [
        [`${left} / ${joined}`, `${mask} / ${mask}`],
        [`${joined} / ${right}`, `${mask} / ${mask}`],
        [`${right} / ${joined} / ${left}`, `${mask} / ${mask} / ${mask}`],
        [`DEU\u2066TDOMUSAA\u2069 / ${joined}`, `DEU\u2066${mask}\u2069 / ${mask}`],
        [`${joined} / \u2067DEUTDOMU\u2069SAA`, `${mask} / \u2067${mask}\u2069SAA`],
      ]) {
        const result = await pii({}, text, options);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe(expected);
        expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      }
    }
  );

  it('keeps a label even when its merged spelling matches a different address', async () => {
    const text = 'Email\u2066alice@example.org\u2069, ok Emailalice@example.org';
    const expected = 'Email\u2066<EMAIL_ADDRESS>\u2069, ok <EMAIL_ADDRESS>';
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.checked_text).toBe(expected);
    expect(client.applyPreflightModifications(text, [result])).toBe(expected);
  });

  it.each([
    [
      PIIEntity.EMAIL_ADDRESS,
      'alice+\u2066tag@example.org\u2069',
      'alice+tag@example.org',
      'tag@example.org',
    ],
    [
      PIIEntity.EMAIL_ADDRESS,
      'first.\u2067last@example.org\u2069',
      'first.last@example.org',
      'last@example.org',
    ],
    [
      PIIEntity.EMAIL_ADDRESS,
      '123\u2066tag@example.or\u200bg\u2069',
      '123tag@example.org',
      'tag@example.org',
    ],
    [
      PIIEntity.EMAIL_ADDRESS,
      'alice+\u2066tag@example.or\u200bg\u2069',
      'alice+tag@example.org',
      'tag@example.org',
    ],
    [PIIEntity.US_BANK_NUMBER, '1234\u206656789012\u2069', '123456789012', '56789012'],
    [PIIEntity.US_BANK_NUMBER, '\u206612345678\u20699012', '123456789012', '12345678'],
  ] as const)(
    'protects the whole %s when an isolate encloses one part',
    async (entity, text, full, part) => {
      const options = PIIConfig.parse({ block, entities: [entity] });
      const result = await pii({}, text, options);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.detected_entities).toEqual({ [entity]: [full] });
      expect(result.info.checked_text).toBe(`<${entity}>`);
      expect(client.applyPreflightModifications(text, [result])).toBe(`<${entity}>`);
      const mixed = `${text} and ${part}`;
      const extra = await pii({}, mixed, options);
      expect(client.applyPreflightModifications(mixed, [extra])).toBe(
        `<${entity}> and <${entity}>`
      );
    }
  );

  it.each([
    [PIIEntity.CVV, 'CVV: ', '1\u206323', 'EXP'],
    [PIIEntity.CVV, 'security code=', '12\u206334', 'EXP'],
    [PIIEntity.BIC_SWIFT, 'BIC: ', 'XY\u2063ZZDEFF', 'next'],
    [PIIEntity.BIC_SWIFT, 'SWIFT ', 'XY\u2063ZZDEFF', 'NEXT'],
    [PIIEntity.BIC_SWIFT, 'bank code: ', 'XY\u2063ZZDEFF123', 'next'],
  ] as const)(
    'uses the required %s prefix and original code boundary',
    async (entity, prefix, split, suffix) => {
      const options = PIIConfig.parse({ block, entities: [entity], detect_encoded_pii: true });
      const code = `${split}\u2063${suffix}`;
      const text = prefix + code;
      const result = await pii({}, text, options);
      const expected = `${prefix}<${entity}>\u2063${suffix}`;
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.detected_entities).toEqual({ [entity]: [split.replace('\u2063', '')] });
      expect(result.info.checked_text).toBe(expected);
      expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      const encoded = Buffer.from(text).toString('base64');
      const hidden = await pii({}, encoded, options);
      expect(hidden.tripwireTriggered).toBe(block);
      expect(hidden.info.checked_text).toBe(`<${entity}_ENCODED>`);
      const unrelated = await pii({}, code, options);
      expect(unrelated.info.detected_entities).toEqual({});
      expect(unrelated.info.checked_text).toBe(code);
    }
  );

  it.each([
    [PIIEntity.CREDIT_CARD, '4242-4242-4242-4242'],
    [PIIEntity.PHONE_NUMBER, '212-555-1234'],
    [PIIEntity.US_PASSPORT, 'A12345678'],
    [PIIEntity.IP_ADDRESS, '192.0.2.1'],
    [PIIEntity.US_BANK_NUMBER, '12345678'],
    [PIIEntity.IBAN_CODE, 'GB82WEST12345698765432'],
    [PIIEntity.BIC_SWIFT, 'DEUTDEFF'],
  ] as const)('handles a repeated separator around and inside %s', async (entity, value) => {
    const options = PIIConfig.parse({ block, entities: [entity], detect_encoded_pii: true });
    const split = `${value.slice(0, 2)}\u2063${value.slice(2)}`;
    for (const [before, after] of [
      ['Label\u2063', ''],
      ['', '\u2063next'],
      ['Label\u2063', '\u2063next'],
    ]) {
      const text = before + split + after;
      const expected = `${before}<${entity}>${after}`;
      const result = await pii({}, text, options);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.detected_entities).toEqual({ [entity]: [value] });
      expect(result.info.checked_text).toBe(expected);
      expect(client.applyPreflightModifications(text, [result])).toBe(expected);
      const encoded = Buffer.from(text).toString('base64');
      const hidden = await pii({}, encoded, options);
      expect(hidden.tripwireTriggered).toBe(block);
      expect(hidden.info.detected_entities).toEqual({ [entity]: [encoded] });
      expect(client.applyPreflightModifications(encoded, [hidden])).toBe(`<${entity}>`);
    }
  });

  it('masks a dense run and its final overlapping digits without enumerating every window', async () => {
    const options = PIIConfig.parse({ block, entities: [PIIEntity.CREDIT_CARD] });
    const cards = Array.from({ length: 8 }, (_, i) => String(i).repeat(16));
    const digits = `${cards.join('')}9`;
    const text = `Label\u2063${Array.from(digits).join('\u2063')}\u2063next`;
    const result = await pii({}, text, options);
    const masked = client.applyPreflightModifications(text, [result]);
    expect(result.tripwireTriggered).toBe(block);
    expect(result.info.detected_entities).toEqual({
      CREDIT_CARD: [...cards, digits.slice(-16)],
    });
    expect(result.info.checked_text).toBe(masked);
    expect(masked).toBe(`Label\u2063${'<CREDIT_CARD>\u2063'.repeat(cards.length)}next`);
  });
});

it('uses the current message and keeps masks from multiple preflight checks', async () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const address = 'jane@example.org';
  const results = await client.runStageGuardrails('pre_flight', `Send: ${address}`);
  const changed = [{ role: 'user' as const, content: `${address} first` }];
  expect(client.applyPreflightModifications(changed, results)).toEqual([
    { role: 'user', content: '<EMAIL_ADDRESS> first' },
  ]);
  const extra = { tripwireTriggered: false, info: { detected_entities: { LABEL: ['Send'] } } };
  expect(client.applyPreflightModifications(`Send: ${address}`, [...results, extra])).toBe(
    '<LABEL>: <EMAIL_ADDRESS>'
  );
});

it('masks literal suffixes, repeats and contextual values embedded in larger tokens', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const results = [
    {
      tripwireTriggered: false,
      info: {
        detected_entities: {
          EMAIL_ADDRESS: ['user@example.org', 'xuser@example.org.uk'],
          CVV: ['123'],
          US_SSN: ['123456789'],
        },
      },
    },
  ];
  const text = '👩‍💻 xuser@example.org xuser@example.org.uk CVV 123 copy x123y 123456789';
  expect(client.applyPreflightModifications(text, results)).toBe(
    '👩‍💻 x<EMAIL_ADDRESS> <EMAIL_ADDRESS> CVV <CVV> copy x<CVV>y <US_SSN>'
  );
});

it('masks repeated copies of a single long value', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const email = `${'x'.repeat(100_000)}@example.org`;
  const results = [
    { tripwireTriggered: false, info: { detected_entities: { EMAIL_ADDRESS: [email] } } },
  ];
  expect(client.applyPreflightModifications(`${email}, ${email}`, results)).toBe(
    '<EMAIL_ADDRESS>, <EMAIL_ADDRESS>'
  );
});

it.each(['x', 'y'])(
  'avoids repeated full comparisons on long email near misses ending in %s',
  async (last) => {
    const run = 'x'.repeat(64_000);
    const address = `${run}@b.${run.slice(1)}${last}`;
    const text = `${run}${run} ${address}`;
    const result = await pii({}, text, PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS] }));
    const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
    const indexOf = vi.spyOn(String.prototype, 'indexOf');
    const masked = client.applyPreflightModifications(text, [result]);
    const searches = indexOf.mock.calls.filter((_, i) => indexOf.mock.contexts[i] === text);
    indexOf.mockRestore();
    expect(searches.every(([key]) => key.length === 1)).toBe(true);
    expect(masked).toBe(`${run}${run} <EMAIL_ADDRESS>`);
  }
);

it('keeps unusually long and ordinary values in the same mask', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const addresses = [
    `${'x'.repeat(1_000_000)}@example.org`,
    'a@b.co',
    'b@c.co',
    'c@d.co',
    'd@e.co',
    'e@f.co',
  ];
  const results = [
    { tripwireTriggered: false, info: { detected_entities: { EMAIL_ADDRESS: addresses } } },
  ];
  expect(client.applyPreflightModifications(addresses.join(' '), results)).toBe(
    addresses.map(() => '<EMAIL_ADDRESS>').join(' ')
  );
});

it.each([
  [25, 40_000],
  [125, 8_000],
  [800, 800],
  [1_200, 800],
])('shares one scan for %i addresses with %i-character runs', async (count, length) => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const addresses = Array.from({ length: count }, (_, i) => `x${i}${'x'.repeat(length)}@x.co`);
  const text = addresses.join(' ');
  const result = await pii({}, text, PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS] }));
  const indexOf = vi.spyOn(String.prototype, 'indexOf');
  const masked = client.applyPreflightModifications(text, [result]);
  const searches = indexOf.mock.contexts.filter((context) => context === text);
  indexOf.mockRestore();
  expect(searches).toHaveLength(0);
  expect(masked).toBe(addresses.map(() => '<EMAIL_ADDRESS>').join(' '));
});

it('checks coverage when direct and shared searches emit matches out of start order', () => {
  const long = 'z'.repeat(9_000);
  const text = `abcdefghij|${long}`;
  const spans = [
    { start: 3, end: 9 },
    { start: 4, end: 6 },
    { start: 11, end: text.length },
  ].map(({ start, end }) => ({ start, end, firstSpace: end, lastSpace: start }));
  const literals = new Map(
    [long, 'de', 'abcdef', 'efghi'].map((value) => [value, { starts: new Set<number>() }])
  );
  expect(repeatedPiiLiterals(text, literals, spans)).toEqual(new Set(['abcdef']));
});

it('retains overlapping opportunities for long values searched directly', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const group = '4'.repeat(4_096);
  const prefix = 'x'.repeat(8_192) + group;
  const value = `${group} ${group}`;
  const detected = { PREFIX: [prefix], VALUE: [value] };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  expect(client.applyPreflightModifications(`${prefix} ${value}`, results)).toBe(
    '<PREFIX> <VALUE>'
  );
});

it('keeps only the furthest displaced tail for one periodic literal', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const value = '42'.repeat(15_000);
  const text = `${value.repeat(2)}42`;
  const results = [{ tripwireTriggered: false, info: { detected_entities: { VALUE: [value] } } }];
  expect(piiMatcher({ [value]: '<VALUE>' })(text)).toHaveLength(3);
  expect(client.applyPreflightModifications(text, results)).toBe('<VALUE><VALUE>');
});

it('masks periodic locations without rescanning overlapping intervals', async () => {
  const count = 16_000;
  const text = [2 * count, count, 3].map((n) => '1 St '.repeat(n).trim()).join('|');
  const result = await pii({}, text, PIIConfig.parse({}));
  const expected = '<LOCATION>|<LOCATION>|<LOCATION>';
  expect(result.info.checked_text).toBe(expected);
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const indexOf = vi.spyOn(String.prototype, 'indexOf');
  const masked = client.applyPreflightModifications(text, [result]);
  const searches = indexOf.mock.calls.filter((_, i) => indexOf.mock.contexts[i] === text);
  indexOf.mockRestore();
  expect(searches.every(([key]) => key.length === 1)).toBe(true);
  expect(masked).toBe(expected);
});

it.each([3, 1_800])(
  'skips interior occurrences of the shorter location with %i repeats',
  async (n) => {
    const locations = [256_000, n].map((count) => '1 St '.repeat(count).trim());
    const text = locations.join('|');
    const result = await pii({}, text, PIIConfig.parse({}));
    expect(result.info.detected_entities).toEqual({ LOCATION: locations });
    const mappings = Object.fromEntries(locations.map((value) => [value, '<LOCATION>']));
    expect(piiMatcher(mappings)(text)).toHaveLength(2);
    const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
    expect(client.applyPreflightModifications(text, [result])).toBe('<LOCATION>|<LOCATION>');
  }
);

it('masks a periodic location with hundreds of shorter suffixes', async () => {
  const counts = [124_400, ...Array.from({ length: 400 }, (_, i) => i + 2)];
  const text = counts.map((n) => '1 St '.repeat(n).trim()).join('|');
  const result = await pii({}, text, PIIConfig.parse({}));
  const expected = counts.map(() => '<LOCATION>').join('|');
  expect(result.info.checked_text).toBe(expected);
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  expect(client.applyPreflightModifications(text, [result])).toBe(expected);
});

it('recovers a shorter eligible suffix when several longer suffixes lose', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const detected = { FIRST: ['prefixabcde'], LONG: ['abcdef1'], MEDIUM: ['def1'], TAIL: ['f1'] };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  expect(client.applyPreflightModifications('prefixabcdef1', results)).toBe('<FIRST><TAIL>');
});

it('recovers an interior match when a later direct match wins an equal-length tie', () => {
  const first = 'x'.repeat(9_000);
  const second = `${'y'.repeat(4_498)}tail${'z'.repeat(4_498)}`;
  const detected = { SECOND: [`!${second}`], FIRST: [`${first}!`], TAIL: ['tail'] };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  expect(client.applyPreflightModifications(`${first}!${second}`, results)).toBe('<FIRST><TAIL>');
});

it.each([200, 400, 512])('keeps one span per address with %i nested suffixes', (count) => {
  const addresses = Array.from({ length: count }, (_, i) => `${'x'.repeat(i + 1)}@example.org`);
  const repeated = `${addresses.at(-1)} `.repeat(4_000);
  const text = `${addresses.join(' ')} ${repeated}`;
  const mappings = Object.fromEntries(addresses.map((value) => [value, '<EMAIL_ADDRESS>']));
  const indexOf = vi.spyOn(String.prototype, 'indexOf');
  const spans = piiMatcher(mappings)(text);
  const searches = indexOf.mock.contexts.filter((context) => context === text);
  indexOf.mockRestore();
  expect(searches).toHaveLength(0);
  expect(spans).toHaveLength(count + 4_000);

  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const results = [
    { tripwireTriggered: false, info: { detected_entities: { EMAIL_ADDRESS: addresses } } },
  ];
  expect(client.applyPreflightModifications(text, results)).toBe(
    '<EMAIL_ADDRESS> '.repeat(count + 4_000)
  );
});

it('retains a shorter suffix when a crossing match displaces its longer match', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const detected = { FIRST: ['xyzfo'], LONG: ['foo1'], TAIL: ['o1'] };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  expect(client.applyPreflightModifications('xyzfoo1', results)).toBe('<FIRST><TAIL>');
});

it('keeps one span per address with nested prefixes', () => {
  const addresses = Array.from({ length: 50 }, (_, i) => `a@b.${'x'.repeat(i + 2)}`);
  const repeated = `${addresses.at(-1)} `.repeat(8_000);
  const text = `${addresses.join(' ')} ${repeated}`;
  const mappings = Object.fromEntries(addresses.map((value) => [value, '<EMAIL_ADDRESS>']));
  expect(piiMatcher(mappings)(text)).toHaveLength(8_050);
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const results = [
    { tripwireTriggered: false, info: { detected_entities: { EMAIL_ADDRESS: addresses } } },
  ];
  expect(client.applyPreflightModifications(text, results)).toBe('<EMAIL_ADDRESS> '.repeat(8_050));
});

it('retains a shorter prefix when a crossing match displaces its longer match', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const detected = { FIRST: ['o1xyz'], LONG: ['foo1'], HEAD: ['fo'] };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  expect(client.applyPreflightModifications('foo1xyz', results)).toBe('<HEAD><FIRST>');
});

it('skips repeated interior values when recovering a crossing at an isolate edge', () => {
  const address = `F.${'1'.repeat(100_000)}@example.org`;
  const normalized = `DEUTDEF${address}`;
  const match = piiMatcher({
    [address]: '<EMAIL_ADDRESS>',
    [normalized]: '<EMAIL_ADDRESS>',
    DEUTDEFF: '<BIC_SWIFT>',
    111: '<CVV>',
  });
  expect(match(normalized, `DEUTDEF\u2066${address}\u2069`)).toHaveLength(2);
});

it.each([true, false])(
  'bounds scans of crossing emails with a related isolate=%s',
  async (related) => {
    const n = 80;
    const addresses = Array.from(
      { length: n },
      (_, i) => `${'x'.repeat(i + 1)}@a.${'y'.repeat(n - i + 1)}`
    );
    const left = 'x'.repeat(n - 1);
    const right = 'y'.repeat(n);
    const crossing = `${left}${related ? '\u2066x@a.yy\u2069' : 'x@a.yy'}${right}_ `;
    const text = `${addresses.join(' ')} ${crossing.repeat(n)}${related ? '' : '\u2066a@b.co\u2069'}`;
    const normalized = text.replace(/[\u2066\u2069]/g, '');
    const result = await pii({}, text, PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS] }));
    const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
    const slices = vi.spyOn(String.prototype, 'slice');
    const masked = client.applyPreflightModifications(text, [result]);
    const scanned = slices.mock.calls.reduce(
      (total, [start, end], i) =>
        slices.mock.contexts[i] === normalized
          ? total + (end ?? normalized.length) - (start ?? 0)
          : total,
      0
    );
    slices.mockRestore();
    expect(scanned).toBeLessThanOrEqual(3 * text.length);
    const tail = related
      ? `${left}\u2066<EMAIL_ADDRESS>\u2069${right}_ `.repeat(n)
      : `${'<EMAIL_ADDRESS>y_ '.repeat(n)}\u2066<EMAIL_ADDRESS>\u2069`;
    expect(masked).toBe('<EMAIL_ADDRESS> '.repeat(n) + tail);
  }
);

it('limits replay across different lengths at the same winner edge', async () => {
  const n = 40;
  const digits = '1'.repeat(4 * n);
  const addresses = [];
  for (let j = 2; j <= n; j++) {
    const suffix = `@${digits}.${'y'.repeat(j)}`;
    addresses.push('x'.repeat(2 * n - 2 * j + 2) + suffix, `x${suffix}`);
  }
  const crossing = `a@b.${'z'.repeat(4 * n + 4)}${'x'.repeat(2 * n)}@${digits}.${'y'.repeat(n)}_ |`;
  const text = `CVV: 111 |${addresses.join(' ')} ${crossing.repeat(n)}`;
  const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS, PIIEntity.CVV] });
  const result = await pii({}, text, config);
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const slices = vi.spyOn(String.prototype, 'slice');
  const masked = client.applyPreflightModifications(text, [result]);
  const searched = slices.mock.calls.reduce(
    (total, [start, end], i) =>
      slices.mock.contexts[i] === text ? total + (end ?? text.length) - (start ?? 0) : total,
    0
  );
  slices.mockRestore();
  // Two sides per accepted match plus one pass for output construction.
  expect(searched).toBeLessThanOrEqual(3 * text.length);
  const tail = `<EMAIL_ADDRESS>${'<CVV>'.repeat(Math.floor(digits.length / 3))}_ |`;
  expect(masked).toBe(
    `CVV: <CVV> |${'<EMAIL_ADDRESS> '.repeat(addresses.length)}${tail.repeat(n)}`
  );
});

it('resolves a chain of displaced email suffixes without full-message replays', async () => {
  const count = 128;
  const addresses = Array.from(
    { length: count },
    (_, i) => `user${String(i).padStart(3, '0')}@${'d'.repeat(2 * (count - i))}.ox`
  );
  const values = addresses.flatMap((address, i) =>
    i ? [address, `x${address}`] : [`x${address}`]
  );
  const text = `${values.join(' ')} x${addresses.join('')}`;
  const result = await pii({}, text, PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS] }));
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const bytes = vi.spyOn(globalThis, 'Uint8Array');
  const words = vi.spyOn(globalThis, 'Uint32Array');
  const output = client.applyPreflightModifications(text, [result]);
  const full = [...bytes.mock.calls, ...words.mock.calls].filter(
    // The typed array constructor has multiple overloads. Match only length arguments.
    (args: readonly unknown[]) => args[0] === text.length
  );
  bytes.mockRestore();
  words.mockRestore();
  expect(full.length).toBeLessThanOrEqual(3);
  expect(output).toBe(
    `${'<EMAIL_ADDRESS> '.repeat(values.length)}${'<EMAIL_ADDRESS>'.repeat(count - 1)}`
  );
});

it('replays only uncovered alternatives when nested prefixes and suffixes cross', async () => {
  const addresses = [];
  for (let i = 1; i <= 32; i++) {
    for (let j = 2; j <= 32; j++) {
      addresses.push(`${'x'.repeat(i)}@b.${'y'.repeat(j)}`);
    }
  }
  const local = 'x'.repeat(64);
  addresses.push(`${local}@b.yy`);
  const crossing = `${local}@b.${'y'.repeat(32)}_ `;
  const text = `${addresses.join(' ')} ${crossing.repeat(400)}`;
  const mappings = Object.fromEntries(addresses.map((value) => [value, '<EMAIL_ADDRESS>']));
  expect(piiMatcher(mappings)(text)).toHaveLength(addresses.length + 2 * 400);

  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const results = await client.runStageGuardrails('pre_flight', text);
  expect(client.applyPreflightModifications(text, results)).toBe(
    '<EMAIL_ADDRESS> '.repeat(addresses.length) + '<EMAIL_ADDRESS>_ '.repeat(400)
  );
});

it('keeps earlier ties and uncovered suffixes across several crossing matches', () => {
  const client = new PreflightClient(new OpenAI({ apiKey: 'test-key' }), false);
  const detected = {
    FIRST: ['xxxa'],
    SECOND: ['xaa'],
    AC: ['ac'],
    CC: ['cc'],
    C: ['c', 'z'],
    A: ['a'],
  };
  const results = [{ tripwireTriggered: false, info: { detected_entities: detected } }];
  expect(client.applyPreflightModifications('xxxaaccz', results)).toBe('<FIRST><AC><C><C>');
  // The second 'cc' is still eligible when the first loses to 'ac'.
  expect(client.applyPreflightModifications('xxxaaccc', results)).toBe('<FIRST><AC><CC>');
});

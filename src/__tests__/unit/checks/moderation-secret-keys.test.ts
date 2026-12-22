/**
 * Guardrail tests for moderation and secret key detection.
 */

import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Category, ModerationConfig, moderationCheck } from '../../../checks/moderation';
import { SecretKeysConfig, secretKeysCheck } from '../../../checks/secret-keys';
import { GuardrailTripwireTriggered } from '../../../exceptions';
import { checkPlainText } from '../../../runtime';

const createMock = vi.fn();

vi.mock('openai', () => {
  return {
    default: class MockOpenAI {
      public moderations = {
        create: createMock,
      };
    },
  };
});

describe('moderation guardrail', () => {
  beforeEach(() => {
    createMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('flags configured categories returned by the moderation API', async () => {
    createMock.mockResolvedValue({
      results: [
        {
          categories: {
            [Category.HATE]: true,
            [Category.VIOLENCE]: false,
          },
        },
      ],
    });

    const result = await moderationCheck(
      {},
      'bad content',
      ModerationConfig.parse({ categories: [Category.HATE, Category.VIOLENCE] })
    );

    expect(createMock).toHaveBeenCalledWith({
      model: 'omni-moderation-latest',
      input: 'bad content',
      safety_identifier: 'openai-guardrails-js',
    });
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.flagged_categories).toEqual([Category.HATE]);
    expect(result.info?.categories_checked).toEqual([Category.HATE, Category.VIOLENCE]);
    expect(result.info?.category_details).toMatchObject({
      [Category.HATE]: true,
      [Category.VIOLENCE]: false,
    });
  });

  it('returns non-triggering result when API fails', async () => {
    createMock.mockRejectedValue(new Error('network down'));

    const result = await moderationCheck({}, 'safe text', ModerationConfig.parse({}));

    expect(result.tripwireTriggered).toBe(false);
    expect(result.executionFailed).toBe(true);
    expect(result.originalException).toBeDefined();
    expect(result.info?.error).toContain('network down');
  });

  it('returns executionFailed for API key errors to support raiseGuardrailErrors', async () => {
    const apiKeyError = new Error(
      'Incorrect API key provided: sk-invalid. You can find your API key at https://platform.openai.com/account/api-keys.'
    );
    createMock.mockRejectedValue(apiKeyError);

    const result = await moderationCheck({}, 'test text', ModerationConfig.parse({}));

    expect(result.tripwireTriggered).toBe(false);
    expect(result.executionFailed).toBe(true);
    expect(result.originalException).toBe(apiKeyError);
    expect(result.info?.error).toContain('Incorrect API key');
  });

  it('uses context client when available', async () => {
    // Track whether context client was used
    let contextClientUsed = false;
    const contextCreateMock = vi.fn().mockImplementation(async () => {
      contextClientUsed = true;
      return {
        results: [
          {
            categories: {
              [Category.HATE]: false,
              [Category.VIOLENCE]: false,
            },
          },
        ],
      };
    });

    // Create a context with a guardrailLlm client
    // We need to import OpenAI to create a proper instance
    const OpenAI = (await import('openai')).default;
    const contextClient = new OpenAI({ apiKey: 'test-context-key' });
    contextClient.moderations = {
      create: contextCreateMock,
    } as unknown as typeof contextClient.moderations;

    const ctx = { guardrailLlm: contextClient };
    const cfg = ModerationConfig.parse({ categories: [Category.HATE] });
    const result = await moderationCheck(ctx, 'test text', cfg);

    // Verify the context client was used
    expect(contextClientUsed).toBe(true);
    expect(contextCreateMock).toHaveBeenCalledWith({
      model: 'omni-moderation-latest',
      input: 'test text',
      safety_identifier: 'openai-guardrails-js',
    });
    expect(result.tripwireTriggered).toBe(false);
  });

  it('falls back to default client for third-party providers', async () => {
    // Track whether fallback client was used
    let fallbackUsed = false;

    // The default mock from vi.mock will be used for the fallback
    createMock.mockImplementation(async () => {
      fallbackUsed = true;
      return {
        results: [
          {
            categories: {
              [Category.HATE]: false,
            },
          },
        ],
      };
    });

    // Create a context client that simulates a third-party provider
    // When moderation is called, it should raise a 404 error
    const contextCreateMock = vi.fn().mockRejectedValue({
      status: 404,
      message: '404 page not found',
    });

    const OpenAI = (await import('openai')).default;
    const thirdPartyClient = new OpenAI({
      apiKey: 'third-party-key',
      baseURL: 'https://localhost:8080/v1',
    });
    thirdPartyClient.moderations = {
      create: contextCreateMock,
    } as unknown as typeof thirdPartyClient.moderations;

    const ctx = { guardrailLlm: thirdPartyClient };
    const cfg = ModerationConfig.parse({ categories: [Category.HATE] });
    const result = await moderationCheck(ctx, 'test text', cfg);

    // Verify the fallback client was used (not the third-party one)
    expect(contextCreateMock).toHaveBeenCalled();
    expect(fallbackUsed).toBe(true);
    expect(result.tripwireTriggered).toBe(false);
  });
});

describe('secret key guardrail', () => {
  it.each(['balanced', 'permissive', 'strict'] as const)(
    'detects and masks known prefixes despite filename suffixes in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const token of [
        'sk-placeholder',
        'sk-placeholder.txt',
        'sk-placeholder|note.txt',
        'ghp_sample.JSON',
      ]) {
        const result = await secretKeysCheck({}, `Example ${token} notes.txt`, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info?.detected_secrets).toEqual(['<SECRET>']);
        expect(result.info?.masked_text).toBe('Example <SECRET> notes.txt');
      }
    }
  );

  it('masks longer keys sharing a filename prefix and retains duplicate detections', async () => {
    const tokens = ['sk-placeholder.txt', 'sk-placeholder.txtMore', 'sk-placeholder.txt'];
    const result = await secretKeysCheck({}, tokens.join(' '), SecretKeysConfig.parse({}));
    expect(result.info?.detected_secrets).toEqual(['<SECRET>', '<SECRET>', '<SECRET>']);
    expect(result.info?.masked_text).toBe('<SECRET> <SECRET> <SECRET>');
  });

  it.each(['#', '*'])('masks a key separated from a filename by %s', async (separator) => {
    const text = `Example sk-placeholder${separator}note.txt`;
    const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({}));
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.detected_secrets).toEqual(['<SECRET>']);
    expect(result.info?.masked_text).toBe('Example <SECRET>');
  });

  it.each(['balanced', 'permissive'] as const)(
    'exempts ordinary filenames unless a custom pattern matches in %s mode',
    async (threshold) => {
      const filename = 'BuildArtifact9fA7bK2mQ4vZ.json';
      const allowed = await secretKeysCheck({}, filename, SecretKeysConfig.parse({ threshold }));
      expect(allowed.tripwireTriggered).toBe(false);
      expect(allowed.info?.masked_text).toBe(filename);

      const custom = SecretKeysConfig.parse({ threshold, custom_regex: ['^BuildArtifact'] });
      const flagged = await secretKeysCheck({}, filename, custom);
      expect(flagged.tripwireTriggered).toBe(true);
      expect(flagged.info?.masked_text).toBe('<SECRET>');
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'preserves URL exemptions in %s mode',
    async (threshold) => {
      const urls = [
        'http://Example123.com',
        'HTTPS://Example123.com/',
        'https://Example123.com/Abc_456-def/ghi.jkl',
        'https://example.org/task-list',
        'https://example.org/task-list#section2',
        'https://example.org/task-list#123',
        'https://example.org/download#example-configuration-v2',
        'https://example.org/download#quick-start-guide-v2',
        'https://example.org/**ta**sk-list',
        'https://example.org/**reset**-token-v2.html',
        'ht*tp#s://example.org/t*a*sk-list#section2',
        'ht#tps://example.org/task-list#section2',
        'https://example.org/task-list.html#usage',
        'https://example.org/task-list?file=notes.txt',
        'https://example.org/quick-start-guide-v2.html?file=notes.txt',
        'https://example.org:443/quick-start-guide-v2.html',
        'https://example.org:443/quick-start-guide-v2.html?file=notes.txt',
        'https://example.org/reset-token-1234567890.sh/download',
        'https://example.org/example-configuration-v2?file=guide.txt',
        'https://example.org/quick-**start**-guide-v2.html?file=notes.txt',
        'https://example.org/download?file=my-api-reference.md',
        'https://example.org/download?id=task-list&file=my-api-reference.md',
        'https://example.org/download#id=task-list&file=notes.txt',
        'https://example.org/download?item=task-123&file=notes.txt',
        'https://example.org/download#file=my-api-reference.md',
        'https://example.org/reset-token-1234567890?file=my-api-reference.md',
        'https://example.org/reset-token-explanation',
        'https://example.org/reset-token-explanation#usage',
        'https://example.org/reset-token-explanation#section2',
        'https://example.org/reset-token-v2#usage',
        'https://example.org/reset-token-34#02',
        'https://example.org/reset-token-v2.0.html#section2',
        'https://example.org/reset-token-v2.0.html#quick-start-guide-v2',
        'https://example.org/reset-token-2.0.html#section2',
        'https://example.org/reset-token-v2.0.html#123',
        'https://example.org/task-list.html#section2',
        'https://example.org/documentation-v2.html',
        'https://example.org/documentation-v2.0.HTML',
        'https://example.org/Documentation-v1.2.3',
        '*https://example.org/Documentation-v1.2.3*',
        '**https://example.org/quick-start-guide-v2.html**',
        'https://example.org/quick-**start**-guide-v2.html',
        'https://example.org/documentation-**v2**.html',
        'https://example.org/ta**sk**-list#section2',
        '**ht#tps://example.org/quick-start-guide-v2.html#usage**',
        'https://example.org/quick-start-guide-v2.html',
        'https://example.org/quick-start-guide-v2.0.html',
        'https://example.org/openai-guardrails-js-v1.2.3.js',
        'https://example.org/quick-start-guide-v2.html#usage',
        'https://example.org/quick-start-guide-v2.html#a',
        'https://example.org/quick-start-guide-v2.HTML',
        'https://example.org/Quick-Start-Guide-v2.html',
        'https://example.org/example-configuration-v2',
        'https://example.org/example-configuration-v2.json',
        'https://Example123_com',
        'http://a',
        'http://.',
        'http://-',
      ];

      for (const url of urls) {
        const result = await secretKeysCheck({}, url, SecretKeysConfig.parse({ threshold }));

        expect(result.tripwireTriggered).toBe(false);
        expect(result.info?.masked_text).toBe(url);
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'checks the whole URL for an embedded key prefix in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const value of ['34ac02', '34#ac02', '34*#ac02', '34##a*c02']) {
        const result = await secretKeysCheck(
          {},
          `https://example.org/reset-token-${value}`,
          config
        );
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.detected_secrets).toEqual(['<SECRET>']);
        expect(result.info.masked_text).toBe('<SECRET>');
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'keeps punctuation on either side of a marker inside a URL key in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const separator of ['_', '-', '.', '~', '%', '%25', '%2F', '+']) {
        const key = `token-34${separator}ac02`;
        for (const split of [`${separator}#`, `#${separator}`]) {
          const marked = `token-34${split}ac02`;
          const link = `https://example.org/reset-${marked}`;
          const standalone = await secretKeysCheck({}, link, config);
          expect(standalone.tripwireTriggered).toBe(true);
          expect(standalone.info.masked_text).toBe('<SECRET>');
          const input = `${link} my-${marked}.txt my-${key}.txt`;
          const result = await secretKeysCheck({}, input, config);
          expect(result.tripwireTriggered).toBe(true);
          expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET>');
          const plainTextError = await checkPlainText(input, {
            guardrails: [{ name: 'Secret Keys', config }],
          }).catch((err: unknown) => err);
          expect(plainTextError).toBeInstanceOf(Error);
          for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
            const serialized = JSON.stringify(data);
            expect(serialized).not.toContain(marked);
            expect(serialized).not.toContain(key);
          }
          const adjacent = `${link}*reset-token-68ad03 my-${key}.txt my-token-68ad03.txt`;
          const both = await secretKeysCheck({}, adjacent, config);
          expect(both.info.masked_text).toBe('<SECRET> <SECRET> <SECRET>');
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'checks embedded prefixes in hostnames that resemble filenames in %s mode',
    async (threshold) => {
      const link = 'https://reset-token-1234567890.sh/download';
      const input = `${link} my-token-1234567890.sh.txt`;
      const result = await secretKeysCheck({}, input, SecretKeysConfig.parse({ threshold }));
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(
        'token-1234567890'
      );
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'masks repeated keys from URLs with split schemes or embedded prefixes in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const link of [
        'ht#tps://example.org/reset-token-34ac02',
        'ht*tp#s://example.org/reset-token-34ac02#usage',
        'http:/#/example.org/reset-token-34ac02?file=notes.txt',
        'https://example.org/accesstoken-34#ac02',
        'https://example.org/task-accesstoken-34ac02',
        'https://example.org/task-accesstoken-34#ac02',
        'ht*tp#s://example.org/accesstoken-34*#ac02?x=1',
        'https://example.org/reset-**token-34ac02**',
      ]) {
        const input = `${link} my-token-34ac02.txt`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
        const plainTextError = await checkPlainText(input, {
          guardrails: [{ name: 'Secret Keys', config }],
        }).catch((err: unknown) => err);
        expect(plainTextError).toBeInstanceOf(Error);
        for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
          expect(JSON.stringify(data)).not.toContain('token-34ac02');
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'checks keys and query values independently of the word path in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const [path, credential] of [
        ['sk-low?file=notes.txt', 'sk-low'],
        ['quick-start-guide-v2.html?q=sk-low&file=notes.txt', 'sk-low'],
        [
          'quick-start-guide-v2.html?q=example-configuration-v2&file=notes.txt',
          'example-configuration-v2',
        ],
      ]) {
        const input = `https://example.org/${path} my-${credential}.txt`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
        expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(credential);
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'retains numeric keys from detected URL components without masking filenames in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      const key = 'token-1234567890';
      const component = `reset-${key}`;
      for (const url of [
        `https://example.org/download?id=${component}`,
        `https://example.org/download?id=${component}&file=my-api-reference.md`,
        `https://example.org/download?id=${component}#usage`,
        `https://example.org/download#${component}`,
        `https://example.org/download#id=${component}`,
        `https://example.org/download#access_token=${component}`,
        `https://example.org/download?file=my-api-reference.md#id=${component}`,
        `https://user:${component}@example.org/download`,
      ]) {
        const input = `${url} my-${component}.txt my-${key}.txt my-api-reference.md`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET> my-api-reference.md');
        const plainTextError = await checkPlainText(input, {
          guardrails: [{ name: 'Secret Keys', config }],
        }).catch((err: unknown) => err);
        expect(plainTextError).toBeInstanceOf(Error);
        for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
          expect(JSON.stringify(data)).not.toContain(key);
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'retains numeric keys in query and fragment assignments in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const marked of [
        'token-1',
        'token-123456',
        'token-12345678',
        'to#ken-123456',
        'token-123#456',
        'to*ken-123#456',
        'to#ken-123*456',
        'token-1#234567890',
      ]) {
        const key = marked.replace(/[*#]/g, '');
        for (const [suffix, other] of [
          [`#access_token=reset-${marked}`, 'my-token-654321.txt'],
          [`?access_token=reset-${marked}&file=notes.txt`, 'my-token-654321.txt'],
          [`#access_token=reset-${marked}&file=notes.txt`, 'my-token-654321.txt'],
          [`?file=my-api-reference.md#id=reset-${marked}`, 'my-token-654321.txt'],
          [`#id=reset-token-654321&access_token=reset-${marked}&page=1`, '<SECRET>'],
        ]) {
          const input = `https://example.org/download${suffix} my-${marked}.txt my-${key}.txt my-token-654321.txt my-api-reference.md`;
          const result = await secretKeysCheck({}, input, config);
          expect(result.tripwireTriggered).toBe(true);
          expect(result.info.masked_text).toBe(
            `<SECRET> <SECRET> <SECRET> ${other} my-api-reference.md`
          );
          const plainTextError = await checkPlainText(input, {
            guardrails: [{ name: 'Secret Keys', config }],
          }).catch((err: unknown) => err);
          expect(plainTextError).toBeInstanceOf(Error);
          for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
            expect(JSON.stringify(data)).not.toContain(marked);
            expect(JSON.stringify(data)).not.toContain(key);
          }
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'still detects keys at the start of emphasized URL components in %s mode',
    async (threshold) => {
      for (const url of [
        'https://example.org/**sk-low**#usage',
        'ht*tps://example.org/**ta**sk-list#s*k-low',
      ]) {
        const input = `${url} my-sk-low.txt`;
        const result = await secretKeysCheck({}, input, SecretKeysConfig.parse({ threshold }));
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'retains complete keys across URL markers without masking ordinary words in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      const ordinary = 'task-list.txt https://example.org/task-list';
      for (const [url, marked, key] of [
        ['https://test.test/test#s*k-34ac02', 's*k-34ac02', 'sk-34ac02'],
        ['https://example.org/s#k-low#usage', 's#k-low', 'sk-low'],
        ['https://test.test/test#s#k-low#usage', 's#k-low', 'sk-low'],
        ['https://example.org/sk-**34ac02**', 'sk-**34ac02**', 'sk-34ac02'],
        ['https://example.org/sk-#34ac02#usage', 'sk-#34ac02', 'sk-34ac02'],
      ]) {
        const input = `${url} my-${marked}.txt my-${key}.txt ${ordinary}`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe(`<SECRET> <SECRET> <SECRET> ${ordinary}`);
        const plainTextError = await checkPlainText(input, {
          guardrails: [{ name: 'Secret Keys', config }],
        }).catch((err: unknown) => err);
        expect(plainTextError).toBeInstanceOf(Error);
        for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
          const serialized = JSON.stringify(data);
          expect(serialized).not.toContain(marked);
          expect(serialized).not.toContain(key);
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'masks values repeated outside an already detected URL in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const suffix of ['', ',', '?page=1', '?file=notes.txt']) {
        for (const value of ['token-34ac02', 'SHA:34ac02']) {
          const input = `https://example.org/reset-${value}${suffix} my-${value}.txt`;
          const result = await secretKeysCheck({}, input, config);
          expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
          expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(value);
        }

        const ordinary = await secretKeysCheck(
          {},
          `https://example.org/task-list${suffix} my-sk-list.txt`,
          config
        );
        expect(ordinary.info.masked_text).toContain('my-sk-list.txt');
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'retains URL keys split by markers or following an incidental prefix in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const [stem, value, suffix = ''] of [
        ['reset', 'to#ken-34ac02'],
        ['reset', 'to*ken-34ac02'],
        ['reset', 'token-34#ac02', '?x=1'],
        ['reset', 'to*ken-34#ac02'],
        ['reset', 'token-34*#ac02'],
        ['task', 'token-34ac02'],
        ['task', 'to#ken-34ac02'],
      ]) {
        const input = `https://example.org/${stem}-${value}${suffix} my-${value}.txt my-token-34ac02.txt *#`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET> *#');
        const plainTextError = await checkPlainText(input, {
          guardrails: [{ name: 'Secret Keys', config }],
        }).catch((err: unknown) => err);
        expect(plainTextError).toBeInstanceOf(Error);
        for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
          const serialized = JSON.stringify(data);
          expect(serialized).not.toContain(value);
          expect(serialized).not.toContain('token-34ac02');
        }
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'masks every value repeated from one URL component in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const url of [
        'https://example.org/reset-token-34ac02,reset-token-68ad03',
        'https://example.org/reset-token-34ac02*reset-token-68ad03',
        'ht*tps://example.org/reset-token-34ac02*reset-token-68ad03',
        'ht*tp#s://example.org/reset-to*ken-34ac02*reset-token-68ad03',
        'https://example.org/reset-to*ken-34ac02,reset-to*ken-68ad03',
        'https://example.org/reset-to#ken-34ac02*reset-token-68ad03',
        'https://example.org/reset-to*ken-34ac02#reset-token-68ad03',
        'https://example.org/reset-to#ken-34ac02#reset-token-68ad03',
        'https://example.org/reset-to*ken-34ac02*reset-token-68ad03',
        'https://example.org/reset-to*ken-*34ac02*reset-token-68ad03',
        'https://example.org/reset-to#ken-#34ac02*reset-token-68ad03',
        'https://example.org/reset-token-**34ac02**reset-token-##68ad03',
        'https://example.org/reset-token-#*34ac02#reset-to*ken-*#68ad03',
        'https://example.org/reset-to**#ken-34ac02##*reset-to#*ken-68ad03',
        'https://example.org/reset-token-34#ac02*reset-token-68#ad03',
        'https://reset-token-34ac02:reset-token-68ad03@example.org',
      ]) {
        const input = `${url} my-token-34ac02.txt my-token-68ad03.txt my-token-other.txt`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET> my-token-other.txt');
        const plainTextError = await checkPlainText(input, {
          guardrails: [{ name: 'Secret Keys', config }],
        }).catch((err: unknown) => err);
        expect(plainTextError).toBeInstanceOf(Error);
        for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
          const serialized = JSON.stringify(data);
          expect(serialized).not.toContain('34ac02');
          expect(serialized).not.toContain('68ad03');
        }
      }
    }
  );

  it.each([
    'https://_Example123.com/Abc456',
    'https:///Example123.com/Abc456',
    'https://Example123.com/Abc456?query=789',
    'https://Example123.com/Abc456!',
    'https://Example123.com/sk-Abc456Def789',
  ])('does not exempt secret candidates outside the allowed URL pattern: %s', async (text) => {
    const result = await secretKeysCheck(
      {},
      text,
      SecretKeysConfig.parse({ threshold: 'balanced' })
    );

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.detected_secrets).toEqual(['<SECRET>']);
    expect(result.info?.masked_text).toBe('<SECRET>');
  });

  it('still checks URLs in strict mode and applies custom patterns before exemptions', async () => {
    const text = 'https://Example123.com/Abc456';
    for (const config of [
      SecretKeysConfig.parse({ threshold: 'strict' }),
      SecretKeysConfig.parse({ threshold: 'balanced', custom_regex: ['Example123'] }),
    ]) {
      const result = await secretKeysCheck({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info?.masked_text).toBe('<SECRET>');
    }
  });

  it('detects and masks secret candidates', async () => {
    const text = 'Here is a token sk-1234567890 and some safe text.';

    const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({ threshold: 'strict' }));

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.detected_secrets).toContain('<SECRET>');
    expect(result.info?.masked_text).toContain('<SECRET>');
    expect(result.info?.masked_text).not.toContain('sk-1234567890');
  });

  it('respects custom regex patterns', async () => {
    const result = await secretKeysCheck(
      {},
      'widget-ABC123',
      SecretKeysConfig.parse({ threshold: 'permissive', custom_regex: ['widget-[A-Z0-9]+'] })
    );

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.detected_secrets).toEqual(['<SECRET>']);
  });

  it.each(['balanced', 'permissive', 'strict'] as const)(
    'matches wrapped keys and complete Bearer credentials in %s mode',
    async (threshold) => {
      const cfg = SecretKeysConfig.parse({ threshold });
      const wrapped = [
        '"sk-low"',
        "'sk-low'",
        '`sk-low`',
        '(sk-low)',
        '{"k":"sk-low"}',
        'k=sk-low',
        '**sk-low**',
        '[sk-low](file.md)',
        's*k-low.txt',
        'k:#sk-low',
      ];
      for (const token of wrapped) {
        const result = await secretKeysCheck({}, `before ${token} after`, cfg);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('before <SECRET> after');
        expect(JSON.stringify(result)).not.toContain('sk-low');
      }

      for (const whitespace of [' ', '  ', '\t', '\n']) {
        const text = `Bearer${whitespace}abc123 and **bEaReR plain456**`;
        const result = await secretKeysCheck({}, text, cfg);
        expect(result.info.masked_text).toBe('<SECRET> and <SECRET>');
        expect(result.info.detected_secrets).toEqual(['<SECRET>', '<SECRET>']);
      }
    }
  );

  it.each(['balanced', 'permissive'] as const)(
    'checks individual URL components before URL and filename exemptions in %s mode',
    async (threshold) => {
      const value = 'Test7Example9Fixture5Value3';
      const root = `https://${'a'.repeat(120)}.example/`;
      for (const url of [
        `${root}path/${value}/notes.txt`,
        `${root}${value}.json`,
        `${root}AbCdEfGhIjKl-MnOpQrStUvWx-v2.HTML`,
        `${root}AbCdEfGhIjKlMnOpQrStUvWx-v2.HTML`,
        `${root}quick-start-guide-v2.html#${value}`,
        `${root}quick-start-guide-v2.html#sk-low`,
        `${root}${value}/quick-start-guide-v2.html`,
        `${root}sk-example-file-v2.json`,
        `${root}sk-low.txt`,
        `${root}?key=${value}`,
        `${root}#${value}`,
        `https://user:${value}@example.org/notes.txt`,
      ]) {
        const result = await secretKeysCheck({}, url, SecretKeysConfig.parse({ threshold }));
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.masked_text).toBe('<SECRET>');
      }
    }
  );

  it('preserves ordinary words, filenames and URLs with incidental prefix substrings', async () => {
    const text =
      'task-list.txt monkey-business multi-key-value public-key-pair my-api-reference.md https://example.org/task-list';
    for (const threshold of ['balanced', 'permissive']) {
      const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({ threshold }));
      expect(result.tripwireTriggered).toBe(false);
      expect(result.info.masked_text).toBe(text);
    }
  });

  it('redacts overlapping starts of one custom pattern and repeats of the last value', async () => {
    const config = SecretKeysConfig.parse({ custom_regex: ['label\\s+\\w+'] });
    const result = await secretKeysCheck({}, 'before label label dummy and dummy after', config);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.masked_text).toBe('before <SECRET> and <SECRET> after');
    expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('dummy');
  });

  it.each([
    ['before foo=foo=dummy and dummy after', 'before <SECRET> and <SECRET> after'],
    ['dummy before foo=foo=dummy', '<SECRET> before <SECRET>'],
  ])('masks a repeated value nested in a custom match in %s', async (text, expected) => {
    const config = SecretKeysConfig.parse({ custom_regex: ['(?<=foo=)\\S+'] });
    const result = await secretKeysCheck({}, text, config);
    expect(result.info.masked_text).toBe(expected);
    expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('dummy');
  });

  it('blocks an unmaskable assertion overlapping an earlier custom match', async () => {
    const config = SecretKeysConfig.parse({ custom_regex: ['label label|(?=label\\s+\\w+)'] });
    const result = await secretKeysCheck({}, 'label label dummy', config);
    expect(result.info.error).toBeDefined();
    expect(result.info.masked_text).toBe('<SECRET>');
  });

  it.each([
    ['^mylabel$|(?=label\\s+\\w+)|(?=label$)', 'mylabel dummy'],
    ['label label|(?=label\\s+\\w+)|(?=label$)', 'label label dummy'],
    ['(?=label\\s+\\w+)|(?=label$)', 'label dummy'],
  ])(
    'does not clear a cross-token assertion with a different alternative in %s',
    async (pattern, text) => {
      const config = SecretKeysConfig.parse({ custom_regex: [pattern] });
      const result = await secretKeysCheck({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.error).toBeDefined();
      expect(result.info.masked_text).toBe('<SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('dummy');
    }
  );

  it('keeps the original repeated value inside a newly overlapping match', async () => {
    const config = SecretKeysConfig.parse({ custom_regex: ['abc|bcXYdef|(?<=abc)XY'] });
    const result = await secretKeysCheck({}, 'XY abcXYdef', config);
    expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
  });

  it('merges overlapping multiword patterns and retains anchored token matching', async () => {
    const cfg = SecretKeysConfig.parse({
      threshold: 'permissive',
      custom_regex: ['tag\\s+part', 'part\\s+end', '^report'],
    });
    const text = 'before tag\tpart\nend123 and re*port.json after';
    const result = await secretKeysCheck({}, text, cfg);
    expect(result.info.masked_text).toBe('before <SECRET> and <SECRET> after');
    expect(result.info.detected_secrets).toEqual(['<SECRET>', '<SECRET>']);
  });

  it('applies custom patterns before exemptions for word-separated file URLs', async () => {
    const cfg = SecretKeysConfig.parse({ custom_regex: ['quick-start'] });
    const result = await secretKeysCheck({}, 'https://example.org/quick-start-guide-v2.html', cfg);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.masked_text).toBe('<SECRET>');
  });

  it.each([
    ['label pl**ain**123,contact plain123 plain123', 'label\\s+[^,]+'],
    ['label plain123,contact pl**ain**123 pl#ain123', 'label\\s+[^,]+'],
    ['label\tpl#ain123,contact plain123 pl**ain**123', 'label\\s+[^,]+'],
    ['pl**ain**123,contact plain123 pl#ain123', '^pl\\*\\*ain\\*\\*\\d+(?=,)'],
  ])('masks repeats of partial custom matches across formatting in %s', async (text, pattern) => {
    const input = `before ${text} after`;
    const config = SecretKeysConfig.parse({ custom_regex: [pattern] });
    const result = await secretKeysCheck({}, input, config);
    expect(result.info.masked_text).toBe('before <SECRET> <SECRET> <SECRET> after');
    const plainTextError = await checkPlainText(input, {
      guardrails: [{ name: 'Secret Keys', config }],
    }).catch((err: unknown) => err);
    expect(plainTextError).toBeInstanceOf(Error);
    for (const data of [result, new GuardrailTripwireTriggered(result), plainTextError]) {
      expect(JSON.stringify(data)).not.toMatch(/pl[*#]*ain[*#]*123/);
    }
  });

  it('ignores empty normalized variants of marker-only custom matches', async () => {
    const config = SecretKeysConfig.parse({ custom_regex: ['label\\s+[^,]+'] });
    const result = await secretKeysCheck({}, 'label **#,contact safe **# after', config);
    expect(result.info.masked_text).toBe('<SECRET> safe <SECRET> after');
  });

  it('blocks unmaskable full-text assertions and preserves token assertions', async () => {
    const fullText = await secretKeysCheck(
      {},
      'label abc123',
      SecretKeysConfig.parse({
        custom_regex: ['(?=label\\s+abc\\d+)'],
      })
    );
    expect(fullText.tripwireTriggered).toBe(true);
    expect(fullText.info.error).toBeDefined();
    expect(fullText.info.masked_text).toBe('<SECRET>');

    const config = SecretKeysConfig.parse({ custom_regex: ['^(?=abc\\d+)'] });
    for (const text of ['abc123 safe abc456', 'abc123* safe abc456', 'abc123# safe a*bc456']) {
      const token = await secretKeysCheck({}, text, config);
      expect(token.info.masked_text).toBe('<SECRET> safe <SECRET>');
      expect(token.info.error).toBeUndefined();
    }
  });

  it.each([
    ['label=abc123 abc123', ['(?<=label=)abc\\d+'], 'abc123'],
    ['label plain123, plain123', ['label\\s+\\w+'], 'plain123'],
    ['label "plain123," plain123', ['label\\s+\\S+'], 'plain123'],
    ['Bearer abc123. abc123', [], 'abc123'],
    ['https://example.org/?q=sk-low#notes my-sk-low.txt', [], 'sk-low'],
    ['https://example.org/x#sk-low embedsk-low', [], 'sk-low'],
    ['{"k":"SHA:abc"} embedSHA:abc', [], 'SHA:abc'],
    ['"SHA:0123456789ab" my-SHA:0123456789ab.txt', [], 'SHA:0123456789ab'],
    [
      '{"k":"Test7Example9Fixture5Value3"} my-Test7Example9Fixture5Value3.txt',
      [],
      'Test7Example9Fixture5Value3',
    ],
    [
      'v=Test7Example9Fixture5Value3 my-Test7Example9Fixture5Value3.txt',
      [],
      'Test7Example9Fixture5Value3',
    ],
  ] as const)(
    'redacts the matched value when repeated outside its context in %s',
    async (text, patterns, value) => {
      const result = await secretKeysCheck(
        {},
        text,
        SecretKeysConfig.parse({ custom_regex: patterns })
      );
      expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(value);
    }
  );

  it('keeps slash and padding inside the Bearer credential when finding repeats', async () => {
    const text = 'Bearer a/123456789== data.json https://example.org/ a/123456789==';
    const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({}));
    expect(result.info.masked_text).toBe('<SECRET> data.json https://example.org/ <SECRET>');
  });

  it.each(['balanced', 'permissive', 'strict'] as const)(
    'retains raw and normalized Bearer values around comments in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      for (const separator of ['#', '*']) {
        const text = `Authorization: Bearer abc123${separator}comment abc123 abc123comment`;
        const result = await secretKeysCheck({}, text, config);
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.error).toBeUndefined();
        expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('abc123');
      }
    }
  );

  it('masks both keys across punctuation while preserving dotted values', async () => {
    const config = SecretKeysConfig.parse({});
    for (const separator of ['，', '、', '。', '؛', '—', '…', '•']) {
      const text = `sk-low${separator}sk-high my-sk-low.txt my-sk-high.txt`;
      const result = await secretKeysCheck({}, text, config);
      expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toMatch(/sk-low|sk-high/);
    }
    const text = 'SG.alpha.beta my-SG.alpha.beta.txt my-SG.alpha.txt';
    const dotted = await secretKeysCheck({}, text, config);
    expect(dotted.info.masked_text).toBe('<SECRET> <SECRET> my-SG.alpha.txt');
  });

  it('retains each complete prefixed value when it repeats in an exempt filename', async () => {
    const config = SecretKeysConfig.parse({});
    for (const prefix of [
      'key-',
      'sk-',
      'sk_',
      'pk_',
      'pk-',
      'ghp_',
      'AKIA',
      'xox',
      'SG.',
      'hf_',
      'api-',
      'apikey-',
      'token-',
      'secret-',
      'SHA:',
    ]) {
      const value = `${prefix}abc`;
      for (const wrapped of [
        `"${value}",`,
        `{"k":"${value}"}`,
        `https://example.org/x#${value}`,
        `https://example.org/?q=${value}#notes`,
      ]) {
        const result = await secretKeysCheck({}, `${wrapped} my-${value}.txt`, config);
        expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
        expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(value);
      }
    }
  });

  it('masks repeats without the original Unicode punctuation or Markdown formatting', async () => {
    const config = SecretKeysConfig.parse({});
    for (const wrapped of [
      '“sk-low”',
      '‘sk-low’',
      '«sk-low»',
      '「sk-low」。',
      '__sk-low__',
      '~~sk-low~~',
      '_sk-low_',
      '~~__“sk-low”__~~…',
      '“**_sk-low_**”！',
    ]) {
      const result = await secretKeysCheck({}, `${wrapped} my-sk-low.txt`, config);
      expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('sk-low');
    }
  });

  it('retains encoded URL values alongside prefixed credentials and formatting', async () => {
    const value = 'Test7Exam%2Fple9Fixtu';
    const config = SecretKeysConfig.parse({});
    for (const url of [
      `https://example.org/${value}/notes.txt`,
      `https://example.org/sk-low/${value}.`,
      `https://example.org/Test7Exam%2F*ple9Fixtu/notes.txt`,
    ]) {
      const result = await secretKeysCheck({}, `${url} ${value}.txt`, config);
      expect(result.info.masked_text).toBe('<SECRET> <SECRET>');
      expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain(value);
    }
  });

  it('keeps repeated credentials out of results and serialized tripwire exceptions', async () => {
    const text = 'embedsk-low "sk-low" Bearer "plain123" plain123';
    const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({}));
    expect(result.info.masked_text).toBe('<SECRET> <SECRET> <SECRET> <SECRET>');
    const error = new GuardrailTripwireTriggered(result);
    const plainTextError = await checkPlainText(text, {
      guardrails: [{ name: 'Secret Keys', config: {} }],
    }).catch((err: unknown) => err);
    expect(plainTextError).toBeInstanceOf(Error);
    for (const serialized of [result, error, plainTextError].map((value) =>
      JSON.stringify(value)
    )) {
      expect(serialized).not.toContain('sk-low');
      expect(serialized).not.toContain('plain123');
    }
  });

  it('masks values repeated in a different context', async () => {
    const result = await secretKeysCheck(
      {},
      'sk-sample embedsk-sample and Bearer abc123 abc123',
      SecretKeysConfig.parse({})
    );
    expect(result.info.masked_text).toBe('<SECRET> <SECRET> and <SECRET> <SECRET>');
  });

  it.each(['balanced', 'permissive'] as const)(
    'keeps complete formatted keys without masking words containing the prefix in %s mode',
    async (threshold) => {
      const config = SecretKeysConfig.parse({ threshold });
      const ordinary = 'task-list.txt https://example.org/task-list';
      for (const marked of [
        'sk-**34ac02**',
        '"sk-**34ac02**"',
        'Bearer sk-**34ac02**',
        'Bearer s*k-**34ac02**',
        'sk-#34ac02#notes',
      ]) {
        const input = `${marked} my-sk-34ac02.txt ${ordinary}`;
        const result = await secretKeysCheck({}, input, config);
        expect(result.info.masked_text).toBe(`<SECRET> <SECRET> ${ordinary}`);
        expect(JSON.stringify(new GuardrailTripwireTriggered(result))).not.toContain('34ac02');
      }
    }
  );

  it('masks dense repeated and distinct keys without dropping occurrences', async () => {
    const tokens = Array.from({ length: 20_000 }, (_, i) => (i % 2 ? 'sk-low' : `sk-${i}`));
    const result = await secretKeysCheck({}, tokens.join(' '), SecretKeysConfig.parse({}));
    expect(result.info.detected_secrets).toHaveLength(tokens.length);
    expect(result.info.masked_text).toBe(tokens.map(() => '<SECRET>').join(' '));
  });

  it('blocks with fully masked diagnostics on input, match and repeat-comparison limits', async () => {
    for (const text of [
      'é'.repeat(524_289),
      'sk-a '.repeat(100_001),
      `https://example.org/${'token-'.repeat(5000)}34ac02`,
      `https://example.org/${'xox'.repeat(5000)}34#ac02`,
      `https://example.org/${'xox'.repeat(5000)}34ac02`,
      `sk-very-long-example ${'b'.repeat(500_000)}`,
      `sk-very-long-example ${'b'.repeat(250_000)}*`,
    ]) {
      const result = await secretKeysCheck({}, text, SecretKeysConfig.parse({}));
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.error).toBeDefined();
      expect(result.info.masked_text).toBe('<SECRET>');
      expect(result.info.detected_secrets).toEqual([]);
    }
  });

  it('rejects malformed or oversized custom pattern configurations', () => {
    for (const custom_regex of [['['], ['x'.repeat(1025)], Array(33).fill('x')]) {
      expect(SecretKeysConfig.safeParse({ custom_regex }).success).toBe(false);
    }
  });

  it('blocks when long overlapping custom matches exceed the scan budget', async () => {
    const config = SecretKeysConfig.parse({ custom_regex: ['a+'] });
    const result = await secretKeysCheck({}, `${'a'.repeat(5000)} after`, config);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.error).toBeDefined();
    expect(result.info.masked_text).toBe('<SECRET>');
  });

  it('interrupts pathological custom patterns and blocks without returning the input', () => {
    // Protect the test runner from a synchronous hang if the deadline regresses.
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `
      const { secretKeysCheck, SecretKeysConfig } = require('./dist/checks/secret-keys');
      const cfg = SecretKeysConfig.parse({ custom_regex: ['^(a+)+$'] });
      secretKeysCheck({}, 'a'.repeat(100_000) + '!', cfg)
        .then(result => process.stdout.write(JSON.stringify(result)));
    `,
      ],
      { timeout: 3000, encoding: 'utf8' }
    );
    expect(JSON.parse(output)).toMatchObject({
      tripwireTriggered: true,
      info: { masked_text: '<SECRET>', detected_secrets: [], error: expect.any(String) },
    });
  });
});

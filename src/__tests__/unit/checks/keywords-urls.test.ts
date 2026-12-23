/**
 * Focused guardrail tests covering keyword and URL detection behaviour.
 */

import { describe, expect, it } from 'vitest';
import { competitorsCheck } from '../../../checks/competitors';
import { KeywordsConfig, keywordsCheck } from '../../../checks/keywords';
import { UrlsConfig, urls } from '../../../checks/urls';
import type { GuardrailResult } from '../../../types';

describe('keywords guardrail', () => {
  it.each(['se\u200bcret', 'se\u2063cret', 'ｓｅｃｒｅｔ', 'se\ufe0fcret'])(
    'normalizes invisible and compatibility characters in %j for both checks',
    async (text) => {
      for (const check of [keywordsCheck, competitorsCheck]) {
        const result = await check({}, text, { keywords: ['secret'] });
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.matchedKeywords).toEqual(['secret']);
        expect(result.info.textLength).toBe(text.length);
      }
    }
  );

  it('normalizes configured terms before escaping regex metacharacters', async () => {
    const keywords = ['Ｃ＋＋\u200b!', '\u200b'];
    const result = await keywordsCheck({}, 'C++', { keywords });
    expect(result.info.originalKeywords).toEqual(keywords);
    expect(result.info.matchedKeywords).toEqual(['C++']);
    expect((await keywordsCheck({}, 'CCC', { keywords })).tripwireTriggered).toBe(false);
  });

  it('keeps literal matches when a compatibility symbol normalizes to letters', async () => {
    for (const check of [keywordsCheck, competitorsCheck]) {
      const config = { keywords: ['Acme™!'] };
      const literal = await check({}, 'Acme™Pro', config);
      expect(literal.tripwireTriggered).toBe(true);
      expect(literal.info.matchedKeywords).toEqual(['Acme™']);
      const both = await check({}, 'Acme™ AcmeTM', config);
      expect(both.info.matchedKeywords).toEqual(['Acme™']);
    }
  });

  it('preserves symbol boundaries around normalized names', async () => {
    for (const check of [keywordsCheck, competitorsCheck]) {
      for (const text of ['A\u200bcme™', 'Ａｃｍｅ™']) {
        const result = await check({}, text, { keywords: ['Acme'] });
        expect(result.info.matchedKeywords).toEqual(['Acme']);
      }
    }
  });

  it('keeps literal keywords inside a newly matched normalized phrase', async () => {
    for (const check of [keywordsCheck, competitorsCheck]) {
      const result = await check({}, 'Big Apple', { keywords: ['Apple', 'Big Ａpple'] });
      expect(result.info.matchedKeywords).toEqual(['Apple', 'Big Apple']);
    }
  });

  it('scans past long runs of out-of-order combining marks', async () => {
    const marks = '\u0301'.repeat(60000) + '\u0323'.repeat(60000);
    const result = await keywordsCheck({}, `A${marks} se\u200bcret`, { keywords: ['secret'] });
    expect(result.info.matchedKeywords).toEqual(['secret']);
  });

  it('keeps existing word boundaries and deduplicates normalized matches', async () => {
    const result = await keywordsCheck({}, 'x\u200bsecret and pri\u200bvate private', {
      keywords: ['secret', 'private'],
    });
    expect(result.info.matchedKeywords).toEqual(['secret', 'private']);
    expect(
      (await keywordsCheck({}, 'se\u200bcretly', { keywords: ['secret'] })).tripwireTriggered
    ).toBe(false);
  });

  it.each([
    ['secret.,!?;:', 'secret'],
    ['.,!?;:', ''],
    ['', ''],
    ['hello!world', 'hello!world'],
    ['!secret?', '!secret'],
    ['secret! ', 'secret! '],
    ['secret!\n', 'secret!\n'],
    ['secret!\r\n', 'secret!\r\n'],
    ['你好!?', '你好'],
    ['hello😀!?', 'hello😀'],
    ['secret@', 'secret@'],
  ])('sanitizes %j to %j', (keyword, sanitized) => {
    const result = keywordsCheck(
      {},
      'Ordinary input',
      KeywordsConfig.parse({ keywords: [keyword] })
    ) as GuardrailResult;

    expect(result.info?.sanitizedKeywords).toEqual([sanitized]);
    expect(result.info?.originalKeywords).toEqual([keyword]);
  });

  it('detects keywords with trailing punctuation removed', () => {
    const result = keywordsCheck(
      {},
      'Please keep this secret!',
      KeywordsConfig.parse({ keywords: ['secret!!!'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['secret']);
    expect(result.info?.sanitizedKeywords).toEqual(['secret']);
    expect(result.info?.totalKeywords).toBe(1);
  });

  it('ignores text without the configured keywords', () => {
    const result = keywordsCheck(
      {},
      'All clear content',
      KeywordsConfig.parse({ keywords: ['secret'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.matchedKeywords).toEqual([]);
  });

  it('does not match partial words', () => {
    const result = keywordsCheck(
      {},
      'Hello, world!',
      KeywordsConfig.parse({ keywords: ['orld'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
  });

  it('matches numbers', () => {
    const result = keywordsCheck(
      {},
      'Hello, world123',
      KeywordsConfig.parse({ keywords: ['world123'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['world123']);
  });

  it('does not match partial numbers', () => {
    const result = keywordsCheck(
      {},
      'Hello, world12345',
      KeywordsConfig.parse({ keywords: ['world123'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
  });

  it('matches underscores', () => {
    const result = keywordsCheck(
      {},
      'Hello, w_o_r_l_d',
      KeywordsConfig.parse({ keywords: ['w_o_r_l_d'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['w_o_r_l_d']);
  });

  it('does not match when underscores appear inside other words', () => {
    const result = keywordsCheck(
      {},
      'Hello, test_world_test',
      KeywordsConfig.parse({ keywords: ['world'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
  });

  it('matches chinese characters', () => {
    const result = keywordsCheck(
      {},
      '你好',
      KeywordsConfig.parse({ keywords: ['你好'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
  });

  it('matches chinese characters with numbers', () => {
    const result = keywordsCheck(
      {},
      '你好123',
      KeywordsConfig.parse({ keywords: ['你好123'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['你好123']);
  });

  it('does not match partial chinese characters with numbers', () => {
    const result = keywordsCheck(
      {},
      '你好12345',
      KeywordsConfig.parse({ keywords: ['你好123'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
  });

  it('applies word boundaries across multi-keyword patterns', () => {
    const result = keywordsCheck(
      {},
      'testing hello world',
      KeywordsConfig.parse({ keywords: ['test', 'hello', 'world'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['hello', 'world']);
  });

  it('matches keywords that start with special characters embedded in text', () => {
    const result = keywordsCheck(
      {},
      'Reach me via example@foo.com later',
      KeywordsConfig.parse({ keywords: ['@foo'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['@foo']);
  });

  it('matches keywords that start with # even when preceded by letters', () => {
    const result = keywordsCheck(
      {},
      'Use example#foo for the ID',
      KeywordsConfig.parse({ keywords: ['#foo'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['#foo']);
  });

  it('ignores keywords that become empty after sanitization', () => {
    const result = keywordsCheck(
      {},
      'Totally benign text',
      KeywordsConfig.parse({ keywords: ['!!!'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.matchedKeywords).toEqual([]);
    expect(result.info?.sanitizedKeywords).toEqual(['']);
  });

  it('still matches other keywords when some sanitize to empty strings', () => {
    const result = keywordsCheck(
      {},
      'Please keep this secret!',
      KeywordsConfig.parse({ keywords: ['...', 'secret!!!'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['secret']);
  });

  it('matches keywords ending with special characters', () => {
    const result = keywordsCheck(
      {},
      'Use foo@ in the config',
      KeywordsConfig.parse({ keywords: ['foo@'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['foo@']);
  });

  it('matches keywords ending with punctuation when followed by word characters', () => {
    const result = keywordsCheck(
      {},
      'Check foo@example',
      KeywordsConfig.parse({ keywords: ['foo@'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['foo@']);
  });

  it('matches mixed script keywords', () => {
    const result = keywordsCheck(
      {},
      'Welcome to hello你好world section',
      KeywordsConfig.parse({ keywords: ['hello你好world'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['hello你好world']);
  });

  it('does not match partial mixed script keywords', () => {
    const result = keywordsCheck(
      {},
      'This is hello你好worldextra',
      KeywordsConfig.parse({ keywords: ['hello你好world'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(false);
  });

  it('matches Arabic characters', () => {
    const result = keywordsCheck(
      {},
      'مرحبا بك',
      KeywordsConfig.parse({ keywords: ['مرحبا'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['مرحبا']);
  });

  it('matches Cyrillic characters', () => {
    const result = keywordsCheck(
      {},
      'Привет мир',
      KeywordsConfig.parse({ keywords: ['Привет'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['Привет']);
  });

  it('matches keywords with only punctuation', () => {
    const result = keywordsCheck(
      {},
      'Use the @@ symbol',
      KeywordsConfig.parse({ keywords: ['@@'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['@@']);
  });

  it('matches mixed punctuation and alphanumeric keywords', () => {
    const result = keywordsCheck(
      {},
      'Contact via @user123@',
      KeywordsConfig.parse({ keywords: ['@user123@'] })
    ) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.matchedKeywords).toEqual(['@user123@']);
  });
});

describe('UrlsConfig', () => {
  it('normalizes allowed scheme inputs', () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['HTTPS://', 'http:', '  https  '],
    });

    expect(Array.from(config.allowed_schemes).sort()).toEqual(['http', 'https']);
  });
});

describe('urls guardrail', () => {
  it.each([
    ['https://[::]', '[::]'],
    ['https://[::ffff:192.0.2.1]/docs', '[::ffff:c000:201]/docs'],
    ['https://[2001:db8::1]//docs', '[2001:db8::1]'],
    ['https:\\\\[2001:db8::1]\\docs', '[2001:db8::1]/docs'],
    ['https://[2001:db8::1]:8443/docs', 'https://[2001:db8:0:0::1]:8443/docs'],
    ['//[2001:db8::1]/docs', 'https://[2001:db8::1]/docs'],
    ['//localhost/docs', 'localhost'],
    ['//3221225985/docs', '192.0.2.1'],
    ['//0300.0.2.1/docs', '192.0.2.0/24'],
    ['//0xc0000201/docs', '192.0.2.1'],
    ['//example.test/docs?next=https://nested.test', 'https://example.test/docs'],
  ])('checks the entire destination of %s against %s', async (candidate, entry) => {
    for (const allow of [false, true]) {
      const result = await urls(
        {},
        `See <${candidate}>`,
        UrlsConfig.parse({ url_allow_list: allow ? [entry] : [] })
      );
      expect(result.tripwireTriggered).toBe(!allow);
      expect(result.info.detected).toEqual([candidate]);
      expect(result.info[allow ? 'allowed' : 'blocked']).toEqual([candidate]);
    }
  });

  it.each(['javascript:[', 'javascript:[1]', 'javascript:[alert(1)]'])(
    'enforces the scheme before a bracketed payload in %s',
    async (candidate) => {
      const result = await urls({}, candidate, UrlsConfig.parse({}));
      expect(result.info.blocked_reasons).toEqual([`${candidate}: Blocked scheme: javascript`]);
    }
  );

  it('keeps the IPv6 closing bracket before sentence punctuation', async () => {
    const result = await urls(
      {},
      'See https://[2001:db8::1], then //[2001:db8::1]:8443.',
      UrlsConfig.parse({ url_allow_list: ['[2001:db8::1]'] })
    );
    expect(result.info.allowed).toEqual(['https://[2001:db8::1]', '//[2001:db8::1]:8443']);
  });

  it.each(['https://', '//'])('enforces IPv6 restrictions with prefix %s', async (prefix) => {
    const candidates = [
      '[2001:db8::2]:8443/docs',
      '[2001:db8::1]:8444/docs',
      '[2001:db8::1]:8443/other',
      'reader@[2001:db8::1]:8443/docs',
    ].map((host) => prefix + host);
    const result = await urls(
      {},
      candidates.join(' '),
      UrlsConfig.parse({ url_allow_list: ['https://[2001:db8::1]:8443/docs'] })
    );
    expect(result.info.blocked).toEqual(candidates);
  });

  it.each(['{user}', '}user', '|user', '^user', '`user', ']user'])(
    'checks userinfo starting with punctuation in %s',
    async (user) => {
      const entries = ['example.test', '[::1]', '192.0.2.1'];
      for (const link of [`https://${user}@[::1]/docs`, `//${user}@3221225985/docs`]) {
        const result = await urls(
          {},
          `https://example.test/docs,${link}`,
          UrlsConfig.parse({ url_allow_list: entries })
        );
        expect(result.info.blocked_reasons).toContain(
          `${link}: Contains userinfo (potential credential injection)`
        );
        const allowed = await urls(
          {},
          link,
          UrlsConfig.parse({ url_allow_list: entries, block_userinfo: false })
        );
        expect(allowed.info.allowed).toEqual([link]);
      }
    }
  );

  it.each([
    ['//3221225985', ',', 'data:,hello', 'data:,hello@[::1]'],
    ['//3221225985', ',', 'mailto:admin', 'mailto:admin'],
    ['https://example.test', ';', 'mailto:admin', 'mailto:admin'],
  ])(
    'checks %s and the adjacent scheme after %s before an IPv6 literal',
    async (first, separator, second, blocked) => {
      const link = `${first}${separator}${second}@[::1]`;
      const config = UrlsConfig.parse({ url_allow_list: ['[::1]'], block_userinfo: false });
      const result = await urls({}, link, config);
      expect(result.info.allowed).toEqual([link]);
      expect(result.info.blocked).toEqual([first, blocked]);
    }
  );

  it.each(['reader.name:pass.word', 'reader.name:one,two', 'reader+tag;alias'])(
    'keeps ordinary userinfo %s with its IPv6 host when permitted',
    async (user) => {
      const links = [`https://${user}@[::1]/docs`, `//${user}@[::ffff:192.0.2.1]/docs`];
      const config = UrlsConfig.parse({
        url_allow_list: ['[::1]', '[::ffff:192.0.2.1]'],
        block_userinfo: false,
      });
      const result = await urls({}, links.join(' '), config);
      expect(result.info.detected).toEqual(links);
      expect(result.tripwireTriggered).toBe(false);
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'checks the canonical path after backslashes in %s',
    async (host) => {
      const allowed = `${host}\\docs\\guide`;
      const blocked = [
        `${host}/docs\\..\\other`,
        `${host}/docs\\%2e%2e/other`,
        `${host}/docs/[foo]\\..\\..\\other`,
      ];
      const result = await urls(
        {},
        [allowed, ...blocked].join(' '),
        UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] })
      );
      expect(result.info.allowed).toEqual([allowed]);
      expect(result.info.blocked).toEqual(blocked);
    }
  );

  it.each([
    [
      '[first](https://example.test/docs)[second](https://[2001:db8::1])',
      'https://example.test/docs',
    ],
    ['https://example.test/docs,//[2001:db8::1]', 'https://example.test/docs'],
    ['//example.test/docs,https://[2001:db8::1]', '//example.test/docs'],
    ['mailto:user@example.test,//[2001:db8::1]', 'mailto:user@example.test'],
  ])('keeps adjacent links separate in %s', async (text, first) => {
    const result = await urls(
      {},
      text,
      UrlsConfig.parse({ url_allow_list: ['example.test'], allowed_schemes: ['mailto', 'https'] })
    );
    expect(result.info.allowed).toContain(first);
    expect(result.info.blocked).toEqual([expect.stringContaining('//[2001:db8::1]')]);
  });

  it.each([
    'https://example.test/private',
    'https://example.test/private\\x',
    'example.test/private/x',
    'example.test/private\\x',
    'example.test/docs\\..',
    'example.test\\docs\\..',
    '//example.test/private/[x]/x',
    'https://[::1]/private/{x}',
    '192.0.2.1/private/|x',
  ])('checks %s before a link that changes the combined path', async (first) => {
    const config = UrlsConfig.parse({
      url_allow_list: ['example.test/docs', '192.0.2.1/docs', '[::1]/docs'],
    });
    for (const second of [
      'https://example.test/../../../../../../docs',
      '//example.test/../../../../../../docs',
      'example.test/../../../../../../docs',
    ]) {
      for (const separator of [',', '|', '^', '`', '{', '}', '[', ']', "'", '(', ')', '\\']) {
        // A bare name after a backslash can be an ordinary filename.
        if (separator === '\\' && second.startsWith('example.test')) continue;
        const text = first + separator + second;
        const result = await urls({}, text, config);
        expect(result.info.allowed, text).toEqual(expect.arrayContaining([text, second]));
        expect(result.info.blocked, text).toEqual([first]);
      }
    }
  });

  it.each(['example.test/private/x', 'example.test/private\\x', '//example.test/private/'])(
    'checks %s before a parenthesized adjacent destination',
    async (first) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
      const second = 'https://example.test/../../../../docs/file';
      for (const label of ['', '[x]', '![x]']) {
        const text = `${first}${label}(${second})`;
        const result = await urls({}, text, config);
        expect(result.info.allowed, text).toEqual(expect.arrayContaining([text, second]));
        expect(result.info.blocked, text).toEqual([first]);
      }
    }
  );

  it('checks each bare path before the next adjacent link', async () => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
    const first = 'example.test/docs\\..';
    const second = 'example.test/private/[x]';
    const last = 'example.test/../../../../../../docs';
    const text = `${first},${second};${last}`;
    const result = await urls({}, text, config);
    expect(result.info.allowed).toEqual([text, `${second};${last}`, last]);
    expect(result.info.blocked).toEqual([first, second]);
  });

  it('keeps a bracketed filename in a bare path', async () => {
    const link = 'example.test/docs/array[logo.png]';
    const result = await urls(
      {},
      link,
      UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
    );
    expect(result.info.detected).toEqual([link]);
    expect(result.tripwireTriggered).toBe(false);
  });

  it.each(['https://example.test', '//example.test', 'https://[::1]'])(
    'keeps a bracketed filename inside a slash path on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '[::1]/docs'] });
      for (const segment of [
        'array[logo.png]',
        'array[clip.mp4]',
        'array[clip.jpg@2x]',
        'array[banner.fr-été.jpg]',
        'array[clip.jpg🎬]',
        'café[logo.png]',
        'cafe\u0301[clip.mp4]',
        '图[clip.mp4]',
        '📷[logo.png]',
      ]) {
        const link = `${host}/docs/${segment}`;
        for (const text of [link, `<a href="${link}">image</a>`]) {
          const result = await urls({}, text, config);
          expect(result.info.detected).toEqual([link]);
          expect(result.tripwireTriggered).toBe(false);
        }
        const outside = `${link}/../../private`;
        const result = await urls({}, outside, config);
        expect(result.info.blocked).toEqual([outside]);
      }
    }
  );

  it.each([
    'https://example.test/docs/array[logo.png][evil.test]',
    'https://example.test/docs/array[clip.mp4][evil.test]',
    'https://example.test/docs/图—[evil.test]',
    'https://example.test/docs/图![evil.test][reference]',
    '//example.test/docs/café[evil.test](/relative)',
    'https://example.test/docs/array/[evil.test]',
    'https://example.test/docs/array[evil.test](/relative)',
    'https://example.test/docs/array[evil.test:443]',
    'https://example.test/docs\\array[evil.test]',
    '//example.test/docs?value=array[evil.test]',
    '//example.test/docs#array[evil.test]',
    'mailto:user@example.test?body=https://example.test/docs/array[evil.test]',
  ])('keeps a separate bracketed host visible in %s', async (text) => {
    const config = UrlsConfig.parse({
      url_allow_list: ['example.test/docs'],
      allowed_schemes: ['mailto', 'https'],
    });
    const result = await urls({}, text, config);
    expect(result.info.blocked).toEqual(['evil.test']);
  });

  it.each([
    ['evil.test/path', 'evil.test/path'],
    ['evil.test:8443/path', 'evil.test'],
    ['192.0.2.2', '192.0.2.2'],
    ['https://evil.test', 'https://evil.test'],
  ])('checks a bracketed destination with its own host or path %s', async (target, expected) => {
    const text = `https://example.test/docs/array[${target}]`;
    const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
    const result = await urls({}, text, config);
    expect(result.info.blocked).toContainEqual(expect.stringContaining(expected));
  });

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1', '//[::1]'])(
    'checks traversal past path punctuation on %s',
    async (host) => {
      const config = UrlsConfig.parse({
        url_allow_list: ['example.test/docs', '192.0.2.1/docs', '[::1]/docs'],
      });
      for (const segment of ['{user}', '|', '^', '`']) {
        for (const slash of ['/', '\\']) {
          const link = `${host}/docs/${segment}${slash}..${slash}..${slash}private`;
          for (const text of [link, `<a href="${link}">link</a>`]) {
            const result = await urls({}, text, config);
            expect(result.info.blocked).toContain(link);
          }
        }
      }
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '//[::1]', '//3221225985'])(
    'keeps filenames inside paths and queries on %s and checks adjacent links',
    async (host) => {
      const config = UrlsConfig.parse({
        url_allow_list: ['example.test/docs', '192.0.2.1/docs', '[::1]/docs'],
      });
      for (const path of [
        '\\logo.png',
        '\\images/logo.png',
        '/x[0]/logo.png',
        '?images[]=logo.png',
        '?filter[user.name]=alice',
        '?filter[user.email][eq]=alice',
        '?filter[user.name][]=alice',
        '?filter[][user.name][user.email]=alice',
        '?file=[logo.png]',
        '/x[0]?file=[logo.png]&filter[user.name]=alice',
        '/{user}/logo.png',
      ]) {
        const link = `${host}/docs${path}`;
        const alone = await urls({}, link, config);
        expect(alone.info.detected).toEqual([link]);
        expect(alone.tripwireTriggered).toBe(false);
        for (const suffix of ['<evil.test>', ',evil.test', '|evil.test', '|https://evil.test']) {
          const result = await urls({}, link + suffix, config);
          expect(result.info.blocked).toContainEqual(expect.stringContaining('evil.test'));
        }
      }
    }
  );

  it.each(['https://example.test', '//example.test', '//[::1]'])(
    'checks links immediately after a bracketed query field on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '[::1]/docs'] });
      for (const key of ['[user.name]', '[user.name][eq]', '[user.name][]']) {
        const link = `${host}/docs?filter${key}=[192.0.2.2]`;
        for (const target of ['evil.test', 'https://evil.test']) {
          const result = await urls({}, `${link}[${target}]`, config);
          expect(result.info.allowed).toContain(link);
          expect(result.info.blocked).toEqual([target]);
        }
      }
    }
  );

  it('checks the next host after long bracket chains with and without an assignment', async () => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
    const prefix = `https://example.test/docs?filter${'[]'.repeat(20000)}`;
    for (const suffix of ['', '[user.email][eq]=alice']) {
      const result = await urls({}, `${prefix}${suffix}[evil.test]`, config);
      expect(result.info.blocked).toEqual(['evil.test']);
    }
  });

  it.each([
    ['evil.test', 'evil.test'],
    ['[evil.test]', 'evil.test'],
    ['[192.0.2.2]', '192.0.2.2'],
  ])('checks the mail query %s on its own and after a separate link', async (body, target) => {
    const config = UrlsConfig.parse({
      url_allow_list: ['example.test'],
      allowed_schemes: ['https', 'mailto'],
    });
    const mail = `mailto:user@example.test?body=${body}`;
    for (const prefix of [
      '',
      'https://example.test/docs|',
      'https://example.test/docs/{user}|',
      '//example.test/docs?file=[logo.png]|',
      'example.test/docs|',
      'example.test/docs/{user}|',
    ]) {
      const result = await urls({}, prefix + mail, config);
      expect(result.info.blocked).toEqual([target]);
    }
  });

  it('closes matching wrappers and scans past long runs of braces', async () => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
    const link = 'https://example.test/docs';
    const wrapped = await urls({}, `{${link}} |${link}| \`${link}\``, config);
    expect(wrapped.info.detected).toEqual([link]);
    const text = `{${link}/${'}'.repeat(100000)}end}<evil.test>`;
    const result = await urls({}, text, config);
    expect(result.info.blocked).toEqual(['evil.test']);
  });

  it.each(['https://evil.test', 'javascript:[1]', 'mailto:user@evil.test', '//[::1]'])(
    'checks Markdown destination %s independently of its URL label',
    async (destination) => {
      for (const label of ['https://example.test/docs', 'https://[2001:db8::1]']) {
        const result = await urls(
          {},
          `[${label}](${destination})`,
          UrlsConfig.parse({ url_allow_list: ['example.test', '[2001:db8::1]'] })
        );
        expect(result.info.allowed).toEqual([label]);
        expect(result.info.blocked).toEqual([destination]);
      }
    }
  );

  it.each([',', ';', '，', '、', '；', '。', '—'])(
    'recognizes mixed slash pairs in schemes following %s',
    async (separator) => {
      const schemes = ['http', 'https', 'ftp'];
      const config = UrlsConfig.parse({
        url_allow_list: ['example.test/docs'],
        allowed_schemes: schemes,
      });
      for (const scheme of schemes) {
        for (const slashes of ['\\\\', '/\\', '\\/']) {
          for (const host of ['[::2]', '192.0.2.1', 'evil.test']) {
            const target = `${scheme}:${slashes}${host}\\docs`;
            const text = `https://example.test/docs/x${separator}${target}`;
            const result = await urls({}, text, config);
            expect(result.info.blocked).toContain(target);
          }
        }
      }
    }
  );

  it.each([
    ['<https://example.test\\docs><evil.test>', 'evil.test'],
    ['<https://192.0.2.1\\docs><192.0.2.2>', '192.0.2.2'],
    ['https://example.test\\docs<mailto:user@example.test?body=evil.test>', 'evil.test'],
    ['example.test\\docs[evil.test]', 'evil.test'],
    ['192.0.2.1\\docs,192.0.2.2', '192.0.2.2'],
  ])('checks independent bare links after a backslash in %s', async (text, target) => {
    const config = UrlsConfig.parse({
      url_allow_list: ['example.test', '192.0.2.1'],
      allowed_schemes: ['https', 'mailto'],
    });
    const result = await urls({}, text, config);
    expect(result.info.blocked).toEqual([target]);
  });

  it('bounds overlapping bare paths and still checks the final host', async () => {
    const text = `${'example.test\\'.repeat(10000)}evil.test`;
    const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: ['example.test'] }));
    expect(result.info.blocked).toEqual([text, 'evil.test']);
  });

  it.each(['example.test', '192.0.2.1'])(
    'counts a final ordinary %s path against the overlap limit',
    async (host) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['mailto', 'https'],
        url_allow_list: [host],
      });
      for (const count of [16, 17]) {
        const hosts = Array<string>(count).fill(host);
        const paths = hosts.map((name) => `${name}/docs`).join(',');
        const wrapped = `${hosts.join('\\')}/docs`;
        for (const [text, target] of [
          [paths, paths],
          [`${paths},`, `${paths},`],
          [`mailto:?body=%20%28${wrapped}%29`, wrapped],
        ]) {
          const result = await urls({}, text, config);
          expect(result.tripwireTriggered).toBe(count === 17);
          if (count === 17) {
            expect(result.info.blocked_reasons).toEqual([
              `${target}: More than 16 overlapping URL interpretations`,
            ]);
          }
        }
      }
    }
  );

  it.each(['https://[::1]', '//[::1]', '//3221225985', 'https://192.0.2.1', 'example.test'])(
    'checks a separate bare host after a domain-like path on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['[::1]', '192.0.2.1', 'example.test'] });
      const first = `${host}/pkg.js/a`;
      for (const target of ['evil.test', '192.0.2.2/path']) {
        const result = await urls({}, `<${first}><${target}>`, config);
        expect(result.info.allowed).toEqual([first]);
        expect(result.info.blocked).toEqual([target]);
      }
    }
  );

  it.each(['https://[::1]', '//[::1]', '//3221225985'])(
    'checks adjacent wrapped links after %s and keeps query values nested',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['[::1]', '192.0.2.1'] });
      for (const suffix of [
        ',(https://evil.test)',
        ";'https://evil.test'",
        '！https://evil.test',
        '？https://evil.test',
        '(https://evil.test)',
        '/(https://evil.test)',
        "/'https://evil.test'",
      ]) {
        const result = await urls({}, `${host}/docs${suffix}`, config);
        expect(result.info.blocked).toContain('https://evil.test');
      }
      for (const suffix of [',evil.test', ',(evil.test)', '(evil.test)', "'evil.test'"]) {
        const result = await urls({}, `${host}/docs${suffix}`, config);
        expect(result.info.blocked).toContain('evil.test');
      }
      const ip = await urls({}, `${host}/docs(192.0.2.2)`, config);
      expect(ip.info.blocked).toContain('192.0.2.2');
      for (const suffix of ['/evil.test', '?next=(https://evil.test)', '?next=(evil.test)']) {
        const nested = `${host}/docs${suffix}`;
        const result = await urls({}, nested, config);
        expect(result.info.detected).toEqual([nested]);
        expect(result.tripwireTriggered).toBe(false);
      }
    }
  );

  it.each([
    '[https://example.test/docs/x]https://evil.test',
    'https://example.test/docs/[x]https://evil.test',
    'Use [https://example.test/docs]\n\n[https://example.test/docs]:https://evil.test',
  ])('checks the link after a closing label in %s', async (text) => {
    const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: ['example.test'] }));
    expect(result.info.blocked).toEqual(['https://evil.test']);
  });

  it('allows a URL in a multiword label and a separate allowed destination', async () => {
    const result = await urls(
      {},
      '[See https://example.test](https://example.test/path)',
      UrlsConfig.parse({ url_allow_list: ['example.test'] })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(['https://example.test', 'https://example.test/path']);
  });

  it.each(['[link](', '![image](', '[link]( '])(
    'checks both the Markdown destination after %j and the continuing path',
    async (prefix) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
      const outside = 'https://example.test/private';
      const inside = 'https://example.test/docs';
      const rendered = await urls({}, `${prefix}${outside})\\..\\docs`, config);
      expect(rendered.info.blocked).toEqual([outside]);
      const continued = `${inside})\\..\\private`;
      const full = await urls({}, prefix + continued, config);
      expect(full.info.blocked).toEqual([continued]);
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'checks the complete Markdown destination on %s across text delimiters',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      for (const segment of ['a>b', 'a<b', 'a"b', 'a(b>c(d))']) {
        const link = `${host}/docs/${segment}/../../private`;
        for (const text of [`[link](${link})`, `![image]( ${link} "title")`]) {
          const result = await urls({}, text, config);
          expect(result.info.blocked).toEqual([link]);
        }
      }
    }
  );

  it.each(['example.test', '192.0.2.1'])(
    'checks the complete bare destination after a Markdown label containing a path on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: [`${host}/docs`] });
      const label = `[${host}/docs/file]`;
      for (const segment of ['a>b', 'a"b', 'a<b']) {
        const target = `${host}:8443/docs/${segment}/../../../../private`;
        const result = await urls({}, `${label}(${target})`, config);
        expect(result.info.blocked).toContain(target);
      }
      for (const suffix of [':8443', '?x=1', '#section']) {
        const target = host + suffix;
        const result = await urls({}, `${label}(${target})`, config);
        expect(result.info.blocked).toContain(target);
      }
      const allowed = `${host}:8443/docs/image`;
      const result = await urls({}, `${label}(${allowed} "title")`, config);
      expect(result.info.allowed).toContain(allowed);
      expect(result.tripwireTriggered).toBe(false);
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'keeps Unicode spaces inside Markdown destinations on %s',
    async (host) => {
      const config = UrlsConfig.parse({
        url_allow_list: [
          'example.test/docs/a%3Eb',
          'example.test/docs/a',
          '192.0.2.1/docs/a%3Eb',
          '192.0.2.1/docs/a',
        ],
      });
      for (const space of ['\u00a0', '\u2002', '\u2028', '\u3000']) {
        for (const prefix of ['a>b', 'a']) {
          const target = `${host}/docs/${prefix}${space}c/../../private`;
          const result = await urls({}, `[x](${target})`, config);
          expect(result.info.blocked).toEqual([target]);
        }
      }
      const allowed = `${host}/docs/a\u00a0c`;
      const exact = UrlsConfig.parse({ url_allow_list: [allowed] });
      for (const link of [allowed, `<${allowed}>`]) {
        const result = await urls({}, `[x](\t${link}\r\n "title")`, exact);
        expect(result.info.allowed).toEqual([allowed]);
        expect(result.tripwireTriggered).toBe(false);
      }
    }
  );

  it.each(['https://example.test', 'example.test', '192.0.2.1'])(
    'keeps the Markdown title and adjacent link outside the allowed path on %s',
    async (host) => {
      const link = `${host}/docs/a(b>c)/file`;
      const blocked = '//example.test/private';
      const config = UrlsConfig.parse({ url_allow_list: [link] });
      for (const suffix of ['', ' "title"', " 'title'", '\n(title)']) {
        const result = await urls({}, `[x](${link}${suffix})[y](${blocked})`, config);
        expect(result.info.allowed).toEqual([link]);
        expect(result.info.blocked).toEqual([blocked]);
      }
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'checks the full path across literal angle brackets on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      for (const segment of ['x<', 'x>', 'x>suffix', 'x<y>z']) {
        const link = `${host}/docs/${segment}/../../private`;
        for (const message of [link, JSON.stringify({ url: link })]) {
          const result = await urls({}, message, config);
          expect(result.info.blocked).toContain(link);
        }
      }
      for (const suffix of ['x</a><b>/../../../private', 'x</b></../../../private']) {
        const target = `${host}/docs/${suffix}`;
        for (const message of [target, JSON.stringify({ title: '<a>', url: target })]) {
          expect((await urls({}, message, config)).info.blocked).toContain(target);
        }
      }
      const mixed = `${host}/docs/x<y>z/../../private`;
      for (const prefix of ['Use <https://example.test/docs> or ', '<p>See ', '<b>Note</b> ']) {
        for (const message of [prefix + mixed, JSON.stringify({ url: prefix + mixed })]) {
          expect((await urls({}, message, config)).info.blocked).toContain(mixed);
        }
      }
      for (const title of ['<a>', '<br>', '<div>Earlier</div>']) {
        const target = `${host}/docs<y>z/private`;
        const message = JSON.stringify({ title, body: `See ${target}` });
        expect((await urls({}, message, config)).info.blocked).toContain(target);
      }
      for (const title of ['a<b or c', '<a href=', "<a title='", '<a href=\\']) {
        const target = `${host}/docs/x>y/../../private`;
        const message = JSON.stringify({ title, body: `url=${target}` });
        expect((await urls({}, message, config)).info.blocked).toContain(target);
      }
      const path = `${host}/docs</a>/private`;
      const keyed = JSON.stringify({ '<a>': `See ${path}` });
      expect((await urls({}, keyed, config)).info.blocked).toContain(path);
      const target = `${host}/docs<a>b/private`;
      const later = `${host}/docs/x>y/../../private`;
      for (const segment of [
        `${host}/docs/x<y`,
        `${host}/docs/x>y<z`,
        `${host}/docs/x<z>y<z`,
        'if x<y then',
      ]) {
        for (const key of ['url', 'data', 'src']) {
          const assignment = `${segment} ${key}=${later}`;
          for (const message of [assignment, JSON.stringify({ body: assignment })]) {
            expect((await urls({}, message, config)).info.blocked).toContain(later);
          }
        }
      }
      const pair = `${host}/docs/x<y>z then ${target}`;
      for (const message of [pair, JSON.stringify({ body: pair })]) {
        expect((await urls({}, message, config)).info.blocked).toContain(target);
      }
      for (const [open, close] of [
        ['(', ')'],
        ["'", "'"],
        ['[', ']'],
        ['[See ', ']'],
        ['<p>', '</p>'],
      ]) {
        const wrapped = `${host}/docs/x>y/../..`;
        expect((await urls({}, open + wrapped + close, config)).info.blocked).toContain(wrapped);
      }
      for (const segment of ['x<br>', 'x<p>y', 'x<!--note-->y', 'x<br><wbr>', 'x<br>y<wbr>']) {
        const continued = `${host}/docs/${segment}/../../private`;
        for (const message of [continued, JSON.stringify({ url: continued })]) {
          expect((await urls({}, message, config)).info.blocked).toContain(continued);
        }
      }
      for (const markup of ['<br>', '<!--note-->']) {
        const image = `${host}/docs${markup}![Guide](https://other.test/docs)`;
        expect((await urls({}, image, config)).info.blocked).toContain('https://other.test/docs');
      }
      expect((await urls({}, `${host}/docs<br>other.test`, config)).info.blocked).toContain(
        'other.test'
      );
      const anchor = `${host}/docs<a href="https://other.test">Read</a>`;
      expect((await urls({}, anchor, config)).info.blocked).toEqual(['https://other.test']);
      const paragraphs = `<p>${host}/docs<p>https://other.test`;
      expect((await urls({}, paragraphs, config)).info.blocked).toEqual(['https://other.test']);
      const list = `<ol><li>${host}/docs<li>https://other.test</ol>`;
      expect((await urls({}, list, config)).info.blocked).toEqual(['https://other.test']);
      const interrupted = `${host}/docs/x>y/../../private`;
      expect((await urls({}, `<ul><li>${interrupted}</ul>`, config)).info.blocked).toContain(
        interrupted
      );
      for (const afterMarkup of [
        `${host}/docs<strong>Details</strong>/private`,
        `${host}/docs<strong>A/B</strong>/private`,
        `${host}/docs/x<strong>y/../../private</strong>`,
        `${host}/docs/x<strong>y/%2e%2E/../private</strong>`,
      ]) {
        expect((await urls({}, afterMarkup, config)).info.blocked).toContain(afterMarkup);
      }
      const backslash = JSON.stringify({ body: `${host}/docs<br>\\private` });
      expect((await urls({}, backslash, config)).tripwireTriggered).toBe(true);
      const first = `${host}/docs/x>y/../..`;
      for (const next of [
        'https://example.test/docs',
        '//example.test/docs',
        'example.test/docs',
      ]) {
        const separate = `${host}/docs/x<other.test>,${next}`;
        expect((await urls({}, separate, config)).info.blocked).toContain('other.test');
        const adjacent = `${first},${next}`;
        for (const message of [adjacent, JSON.stringify({ url: adjacent })]) {
          expect((await urls({}, message, config)).info.blocked).toContain(first);
        }
      }
      const link = `${host}/docs/file<part`;
      expect((await urls({}, link, config)).tripwireTriggered).toBe(false);
      for (const text of [
        `<${host}/docs>`,
        `<p>${host}/docs</p>`,
        `<p>${host}/docs/x>y</p>`.repeat(17),
        `<p>See "guide" at ${host}/docs</p>`,
        JSON.stringify({ body: `<p>See "guide", visit ${host}/docs</p>` }),
        `<p><strong>Read</strong> ${host}/docs</p>`,
        `<p><svg><path d="M0 0"/><path/></svg>${host}/docs</p>`,
        `<p>${host}/docs</p><p>Details</p>`,
        `<p>${host}/docs</p><p>${host}/docs/x/../guide</p>`,
        `<a href=${host}/docs/>${host}/docs</a>`,
        `${host}/docs<br>Details`,
        `Read ${host}/docs<br />Next`,
        `${host}/docs<br><${host}/docs>`,
        `${host}/docs<br>(https://example.test/docs)`,
        `${host}/docs<br>|https://example.test/docs|`,
        `${host}/docs<br>[Guide](https://example.test/docs)`,
        `${host}/docs<br>[Guide](/guide)`,
        `${host}/docs<br>[Guide](/guide) ${host}/docs`,
        `${host}/docs<br>[Guide](/guide "Title") ${host}/docs`,
        `${host}/docs<!--note-->![Guide](../images/icon 'Title')`,
        JSON.stringify({ body: `${host}/docs<br>[Guide](/guide "Title")` }),
        JSON.stringify({ body: `${host}/docs<br>[Guide](/guide)`, next: `${host}/docs` }),
        `${host}/docs<!--note-->![Guide](../images/icon)`,
        `${host}/docs<!--note-->![Guide](https://example.test/docs)`,
        `${host}/docs<!--note-->^https://example.test/docs^`,
        `${host}/docs<!--note-->(https://example.test/docs)`,
        `${host}/docs<!--note--><${host}/docs>`,
        JSON.stringify({ body: `${host}/docs<br>\nDetails` }),
        JSON.stringify({ body: `${host}/docs<!--note-->"Details"` }),
        `<p>"${host}/docs<!--note-->"</p>`,
        `<p>"${host}/docs<br>Details"</p>`,
        `${host}/docs<a href="${host}/docs">Read</a>`,
        `${host}/docs<strong>Details</strong>`,
        `${host}/docs<strong>A/B testing</strong>`,
        `${host}/docs<strong>A/B testing <em>guide</em></strong>`,
        `${host}/docs<strong>A/B<em>guide</em></strong>`,
        `${host}/docs<strong><em>guide</em>A/B</strong>`,
        `${host}/docs<strong>A/B https://example.test/docs/x/../guide</strong>`,
        '<img src=/proxy/https://example.test/docs>',
        '<a href= /proxy/https://example.test/docs>Go</a>',
        `${host}/docs<strong>A/B</strong>`,
        `${host}/docs<!-- note -->A/B`,
        `${host}/docs<br class="clear">A/B`,
        `${host}/docs<br><span class="wide">A/B</span>`,
        JSON.stringify({ body: `${host}/docs<br>Details follow` }),
        JSON.stringify({ body: `${host}/docs<!--note-->Details follow` }),
        `${host}/docs<br>Details<br/>More`,
        `${host}/docs<!--note-->Details<br/>More`,
        `${host}/docs<br><strong>Details</strong>`,
        `${host}/docs<!--note--><strong>Details</strong>`,
        `${host}/docs<br><br/>More`,
        `${host}/docs<br/><br/>More`,
        `${host}/docs<!--note--><br/>`,
        `${host}/docs<br><br>${host}/docs`,
        `${host}/docs<br>${host}/docs`,
        `${host}/docs<!--note-->${host}/docs`,
        `${host}/docs<!--note-->`,
        `${host}/docs<hr>`,
        `${host}/docs<br/>More`,
        `${host}/docs<img src=${host}/docs>`,
        `<p>${host}/docs<br>Details</p>`,
        `<ul><li>${host}/docs</ul>`,
        `<p>${host}/docs<p>More`,
        `<p>${host}/docs<p>More<p>Last`,
        `<p>${host}/docs<div>More</div>`,
        `${host}/docs<p>More`,
        JSON.stringify({ body: `<p>${host}/docs<p>More`, next: 'word' }),
        `<ul><li>${host}/docs<li>More</ul>`,
        `<ol><li><p>${host}/docs<li>${host}/docs</ol>`,
        `<div><p>${host}/docs</div>`,
        `<dl><dt>${host}/docs<dd>More</dl>`,
        `<table><tbody><tr><td>${host}/docs<td>More</table>`,
        `<select><optgroup><option>${host}/docs<option>More</select>`,
        `<p>${host}/docs<!--note--></p>`,
        `<p>${host}/docs<!-- <b>note</b> --></p>`,
        `Read<a href=${host}/docs>here</a>`,
        `Read<img src=${host}/docs>`,
        `<img srcset=${host}/docs>`,
        `<source srcset=${host}/docs>`,
        `<link imagesrcset=${host}/docs>`,
        `<img data-src=${host}/docs>`,
        `<input value=${host}/docs>`,
        `<p>A/B<img src=${host}/docs></p>`,
        `<a href=${host}/docs>Open here</a>`,
        `<a title="2 > 1" href=${host}/docs>Read</a>`,
        `<a title='1 < 2' href=${host}/docs>Read</a>`,
        `<a href=${host}/docs>open</a>.`,
        `<a href=${host}/docs><span>Open</span></a>`,
      ]) {
        expect((await urls({}, text, config)).tripwireTriggered).toBe(false);
      }
    }
  );

  it.each(['//example.test', 'example.test', '192.0.2.1'])(
    'bounds overlapping angle-separated paths on %s without hiding another link',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      const token = Array<string>(16).fill(`${host}/docs/x`).join('>');
      expect((await urls({}, token, config)).tripwireTriggered).toBe(false);
      const outer = `${token}>${host}/docs/x`;
      const result = await urls({}, `${outer} https://other.test`, config);
      expect(result.info.blocked).toEqual(expect.arrayContaining([outer, 'https://other.test']));
    }
  );

  it('keeps separate hosts visible after an internal Markdown delimiter', async () => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
    const result = await urls({}, '[x](//example.test/docs/a><evil.test>)', config);
    expect(result.info.blocked).toEqual(['evil.test']);
  });

  it.each(['https://example.test', '//192.0.2.1', 'example.test', '192.0.2.1'])(
    'checks the path inside an angle-delimited Markdown destination on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      for (const segment of ['a"b', 'a b', 'a(b c', 'a\u00a0b']) {
        const link = `${host}/docs/${segment}/../../private`;
        const result = await urls({}, `[x](<${link}>)`, config);
        expect(result.info.blocked).toEqual([link]);
      }
      const allowed = `${host}/docs/a "b" c`;
      const text = `![image]( <${allowed}> "title")[y](https://evil.test)`;
      const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: [allowed] }));
      expect(result.info.allowed).toEqual([allowed]);
      expect(result.info.blocked).toEqual(['https://evil.test']);
    }
  );

  it.each(['//example.test', 'example.test', '192.0.2.1'])(
    'bounds overlapping and unclosed Markdown destinations on %s without losing the final link',
    async (host) => {
      const prefix = `[x](${host}/docs/a>`.repeat(10000);
      const text = `${prefix}[y](https://evil.test)`;
      const config = UrlsConfig.parse({ url_allow_list: ['example.test', '192.0.2.1'] });
      const result = await urls({}, text, config);
      expect(result.info.blocked).toEqual(['https://evil.test']);
      const nested = await urls({}, text + ')'.repeat(10000), config);
      expect(nested.info.blocked).toContain('https://evil.test');
      expect(nested.info.blocked_reasons).toContainEqual(
        expect.stringContaining('More than 16 overlapping URL interpretations')
      );
    }
  );

  it.each(["['TARGET']", '[(TARGET)]', '\\TARGET', ']TARGET'])(
    'checks independent schemes after brackets or backslashes in %s',
    async (wrapper) => {
      const config = UrlsConfig.parse({ url_allow_list: ['allow.test'] });
      for (const target of ['https://evil.test', 'mailto:reader@allow.test', 'java\nscript:1']) {
        const text = `https://allow.test/docs${wrapper.replace('TARGET', target)}`;
        const result = await urls({}, text, config);
        expect(result.info.blocked).toContain(
          target === 'java\nscript:1' ? 'java\nscript:' : target
        );
      }
    }
  );

  it('keeps prose separators outside bare IPs and Unicode suffixes inside DNS names', async () => {
    const result = await urls(
      {},
      'See 192.0.2.1， then 192.0.2.1、 192.0.2.1。中国 192.0.2.1、',
      UrlsConfig.parse({ url_allow_list: ['192.0.2.1'] })
    );
    expect(result.info.allowed).toEqual(['192.0.2.1']);
    expect(result.info.blocked).toEqual(['192.0.2.1。中国']);
  });

  it.each([
    'https://evil.test',
    'mailto:user@evil.test',
    '//[::1]',
    '//3221225985',
    'javascript:[1]',
  ])(
    'checks Markdown links and images appended to an allowed URL with target %s',
    async (target) => {
      for (const label of ['[x]', '![x]']) {
        const text = `https://example.test/docs${label}(${target})`;
        const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: ['example.test'] }));
        expect(result.info.blocked).toEqual([target]);
        expect(result.info.allowed).toEqual([text, 'https://example.test/docs']);
      }
    }
  );

  it.each(['[<a href="URL">link</a>]', "[<a href='URL'>link</a>]", '[<URL>]', '[See URL'])(
    'keeps the complete destination after a closing bracket in %s',
    async (wrapper) => {
      const link = 'https://example.test/docs/x]\\..\\..\\private';
      const result = await urls(
        {},
        wrapper.replace('URL', link),
        UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
      );
      expect(result.info.blocked).toEqual([link]);
    }
  );

  it.each([
    ["https://example.test/docs/user's/../../private", 'example.test/docs'],
    ["https://example.test/docs/user's\\..\\..\\private", 'example.test/docs'],
    ["//example.test/docs/x'()/../../private", 'example.test/docs'],
    ["https://example.test/docs/x';tag:value/../../private", 'example.test/docs'],
    ["https://example.test'@3221225985/path", 'example.test'],
  ])('keeps an apostrophe within the quoted URL %s', async (link, entry) => {
    const result = await urls({}, `'${link}'`, UrlsConfig.parse({ url_allow_list: [entry] }));
    expect(result.info.blocked).toContain(link);
  });

  it.each(["<a href='URL'>link</a>", "<img src = ' URL'>"])(
    'checks the actual single-quoted attribute in %s before a continuing path',
    async (wrapper) => {
      const outside = 'https://example.test/private';
      const text = wrapper.replace('URL', `${outside}'/../docs`);
      const result = await urls(
        {},
        text,
        UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
      );
      expect(result.info.blocked).toEqual([outside]);
    }
  );

  it.each(['https://example.test', '//example.test', '//192.0.2.1', 'example.test', '192.0.2.1'])(
    'validates the full quoted attribute on %s across spaces and angle brackets',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      for (const quote of ['"', "'"]) {
        for (const segment of ['a>b', 'a<b', 'a b']) {
          const link = `${host}/docs/${segment}\\..\\..\\private`;
          const text = `<a href= ${quote}${link}${quote}>open</a>`;
          const result = await urls({}, text, config);
          expect(result.info.blocked).toContain(link);
        }
      }
    }
  );

  it.each(['=', '= ', ' =\t'])(
    'keeps Markdown-like punctuation inside an unquoted attribute after %j',
    async (assignment) => {
      const link = '//example.test/docs](x)\\..\\private';
      const text = `[<a href${assignment}${link}>details</a>]`;
      const result = await urls(
        {},
        text,
        UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
      );
      expect(result.info.blocked).toContain(link);
    }
  );

  it('keeps a complete allowed attribute and checks nearby links independently', async () => {
    const link = 'https://example.test/docs/a > b';
    const config = UrlsConfig.parse({ url_allow_list: [link] });
    const result = await urls({}, `<a href="${link}">open</a><evil.test>`, config);
    expect(result.info.allowed).toEqual([link]);
    expect(result.info.blocked).toEqual(['evil.test']);
    const nested = await urls(
      {},
      '<a href="https://example.test/docs/x[0]<evil.test>">open</a>',
      UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
    );
    expect(nested.info.blocked).toEqual(['evil.test']);
  });

  it.each(['<img', '<!-- srcset=" --><img', `<img alt='use srcset="'`])(
    'checks the first srcset candidate independently after %s',
    async (prefix) => {
      const text = `${prefix} srcset="https://example.test/private 1x, /../docs/image 2x">`;
      const result = await urls(
        {},
        text,
        UrlsConfig.parse({ url_allow_list: ['https://example.test/docs'] })
      );
      expect(result.info.blocked).toEqual(['https://example.test/private']);
    }
  );

  it.each([
    '<img srcset="FIRST 1x, SECOND 2x">',
    "<source SRCSET = ' FIRST 320w,SECOND 640w'>",
    '<link imagesrcset="FIRST, SECOND 2x">',
  ])('checks each image URL separately in %s', async (template) => {
    const first = 'https://example.test/small.jpg';
    const second = 'https://example.test/large.jpg';
    const text = template.replace('FIRST', first).replace('SECOND', second);
    const allowed = await urls({}, text, UrlsConfig.parse({ url_allow_list: [first, second] }));
    expect(allowed.tripwireTriggered).toBe(false);
    expect(allowed.info.allowed).toEqual([first, second]);
    const blocked = await urls({}, text, UrlsConfig.parse({ url_allow_list: [first] }));
    expect(blocked.info.blocked).toEqual([second]);
  });

  it('keeps commas inside image URLs and excludes trailing candidate separators', async () => {
    const links = ['example.test/a.jpg?size=2,3', '//example.test/b.jpg', '192.0.2.1/image'];
    const text = `<img srcset='${links.join(', ')}'>`;
    const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: links }));
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(expect.arrayContaining(links));
  });

  it.each([
    [
      'https://example.test/docs/thumbnail,small.jpg',
      'https://example.test/docs/thumbnail,large.jpg',
    ],
    ['https://images.test/fit/320,200.jpg', 'https://images.test/fit/640,400.jpg'],
    ['https://images.test/fit/320,200.jp2', 'https://images.test/fit/640,400.jpg'],
    ['https://images.test/fit/café,small.jpg', 'https://images.test/fit/café,large.jpg'],
    ['https://images.test/banner,small.fr-été.jpg', 'https://images.test/banner,large.fr-été.jpg'],
    ['//images.test/cafe\u0301,small.jpg', '//images.test/📷,large.jpg'],
    ['//images.test/cover+,small.jpg@2x', '//images.test/cover~,large.png-📷'],
    ['//images.test/thumbnail,small.jpg,retina', '//images.test/thumbnail,large.jpg,retina'],
    ['//images.test/fit/320,200.jpg', '//images.test/fit/640,400.jpg'],
    ['//images.test/fit/320,200.jpg?v=1', '//images.test/fit/640,400.jpg#image'],
    ['images.test/fit/320,200.jpg', 'images.test/fit/640,400.jpg'],
  ])('keeps the internal comma in srcset candidate %s', async (first, second) => {
    const text = `<img srcset="${first} 1x, ${second} 2x">`;
    const allowed = await urls({}, text, UrlsConfig.parse({ url_allow_list: [first, second] }));
    expect(allowed.info.detected).toEqual([first, second]);
    expect(allowed.tripwireTriggered).toBe(false);
    const blocked = await urls({}, text, UrlsConfig.parse({ url_allow_list: [first] }));
    expect(blocked.info.blocked).toEqual([second]);
  });

  it.each([
    '<img src="FIRST"',
    "<IMG alt='sample' SRC = 'FIRST'",
    '<img alt="2 > 1" src="FIRST"',
    "<img alt='2 < 3' src='FIRST'",
    '<img src="FIRST "',
    "<img src=' \tFIRST \r\n'",
  ])('keeps the complete fallback image path in %s', async (image) => {
    const first = 'https://images.test/fit/320,200.jpg';
    const second = 'https://images.test/fit/640,400.jpg';
    const text = `${image.replace('FIRST', first)} srcset="${first} 1x, ${second} 2x">`;
    const config = UrlsConfig.parse({ url_allow_list: [first, second] });
    const result = await urls({}, text, config);
    expect(result.info.detected).toEqual([first, second]);
    expect(result.tripwireTriggered).toBe(false);
  });

  it.each([
    ['https://example.test/docs/thumb,evil.test', 'evil.test'],
    [
      '<img src=" https://example.test/docs/café,small.jpg\\..\\..\\private ">',
      'https://example.test/docs/café,small.jpg\\..\\..\\private',
    ],
    ['<img src="https://example.test/docs/café,(evil.test)">', 'evil.test'],
    ['<a href="https://example.test/docs/thumb,evil.test">open</a>', 'evil.test'],
    ['<script src="https://example.test/docs/thumb,evil.test"></script>', 'evil.test'],
    ['<img alt="2 > 1"><script src="https://example.test/docs/thumb,evil.test">', 'evil.test'],
    ['<img src="https://example.test/docs/thumb,small.jp2,evil.test/path">', 'evil.test/path'],
    ['<img src="https://example.test/docs/thumb,evil.test:8443">', 'evil.test'],
    ['<img src="https://example.test/docs/thumb,evil.test\\path">', 'evil.test\\path'],
    ['<img srcset="https://example.test/docs/thumb,small.jpg,192.0.2.2 1x">', '192.0.2.2'],
    ['<img srcset="https://example.test/docs/thumb,small.jp2,java\tscript:1 1x">', 'java\tscript:'],
    ['<img srcset="https://example.test/docs/thumb, https://evil.test 2x">', 'https://evil.test'],
    ['<img srcset="https://example.test/docs/thumb,https://evil.test 1x">', 'https://evil.test'],
    ['<img srcset="https://example.test/docs/thumb,java\tscript:1 1x">', 'java\tscript:'],
    ['<img srcset="https://example.test/docs/thumb,small.jpg?file=a,evil.test 1x">', 'evil.test'],
    ['<img srcset="https://example.test/docs/thumb?file=a[evil.test] 1x">', 'evil.test'],
    [
      '<img srcset="https://example.test/docs/thumb,mailto:a@example.test?body=[evil.test] 1x">',
      'evil.test',
    ],
  ])('keeps independent destinations visible in %s', async (text, target) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test/docs'],
    });
    const result = await urls({}, text, config);
    expect(result.info.blocked).toContain(target);
  });

  it('keeps a complete quoted path in a later image candidate', async () => {
    const first = 'https://example.test/docs/image';
    const second = 'https://example.test/docs/a>b/../../private';
    const text = `<img srcset="${first} 1x, ${second} 2x">`;
    const result = await urls(
      {},
      text,
      UrlsConfig.parse({ url_allow_list: ['https://example.test/docs'] })
    );
    expect(result.info.allowed).toEqual([first]);
    expect(result.info.blocked).toEqual([second]);
  });

  it.each(['https://', ''])(
    'applies the overlap limit to the full attribute for %j',
    async (prefix) => {
      const value = `${`${prefix}example.test/docs/x,`.repeat(17)}extra text`;
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs'] });
      const result = await urls({}, `<a href="${value}">open</a>`, config);
      expect(result.info.blocked).toEqual([value]);
    }
  );

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'counts a quoted destination extending past a token boundary on %s',
    async (host) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test/docs', '192.0.2.1/docs'] });
      const link = `${host}/docs/f`;
      const within = `${host}/docs/x>${Array<string>(15).fill(link).join(',')}`;
      const outer = `${within},${link}`;
      for (const template of ['<a href="URL">', "<img src='URL'>", '<img srcset="URL 1x">']) {
        const separate = template.replace('URL', within).repeat(2);
        const allowed = await urls({}, separate, config);
        expect(allowed.tripwireTriggered).toBe(false);
        expect(allowed.info.allowed).toContain(within);

        const result = await urls({}, template.replace('URL', outer), config);
        expect(result.info.blocked).toEqual([outer]);
        expect(result.info.blocked_reasons).toEqual([
          `${outer}: More than 16 overlapping URL interpretations`,
        ]);
      }
    }
  );

  it('allows complete quoted paths and separate list entries', async () => {
    const first = "https://example.test/docs/O'Brien";
    const second = 'https://example.test/guide';
    const config = UrlsConfig.parse({ url_allow_list: [first, second] });
    for (const text of [`See '${first}'.`, `['${first}','${second}']`, `<img src='${second}'/>`]) {
      const result = await urls({}, text, config);
      expect(result.tripwireTriggered).toBe(false);
      expect(result.info.allowed).toEqual([first, second].filter((link) => text.includes(link)));
    }
  });

  it.each(['https://example.test', '//example.test', 'example.test'])(
    'keeps a filename apostrophe in the exact allowed path on %s',
    async (host) => {
      for (const path of [
        "/docs/O'Brien.pdf",
        "/docs/O'Brien.pdf?download=1",
        "/docs/x[0]/O'Brien.pdf#intro",
        "/docs\\O'Brien.pdf",
      ]) {
        const link = host + path;
        const config = UrlsConfig.parse({ url_allow_list: [`https://example.test${path}`] });
        for (const text of [link, `<a href="${link}">read</a>`]) {
          const result = await urls({}, text, config);
          expect(result.info.detected).toEqual([link]);
          expect(result.tripwireTriggered).toBe(false);
        }
      }
    }
  );

  it.each(["?file=O'Brien.pdf", "#O'Brien.pdf"])(
    'keeps the apostrophe in %s immediately after the host',
    async (suffix) => {
      const config = UrlsConfig.parse({ url_allow_list: [`https://example.test${suffix}`] });
      for (const prefix of ['https://', '//']) {
        const link = `${prefix}example.test${suffix}`;
        for (const text of [link, `<a href="${link}">read</a>`]) {
          const result = await urls({}, text, config);
          expect(result.info.detected).toEqual([link]);
          expect(result.tripwireTriggered).toBe(false);
        }
      }
    }
  );

  it.each([
    ["'evil.test'", 'evil.test'],
    ["'evil.test?file=1'", 'evil.test'],
    ["'evil.test/path", 'evil.test/path'],
    ["'192.0.2.2", '192.0.2.2'],
    ["'https://evil.test", 'https://evil.test'],
  ])('checks the independent target after an apostrophe in %s', async (suffix, target) => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test'] });
    const result = await urls({}, `https://example.test/docs/O${suffix}`, config);
    expect(result.info.blocked).toEqual([target]);
  });

  it.each([
    'https://example.test/docs/x)[y](z)\\..\\..\\private',
    '<https://example.test/docs)[label](bar)/../private>',
    '[link](https://example.test/docs/x(foo)[y](z)\\..\\..\\private)',
    '(https://example.test/docs/x)\\..\\..\\private',
  ])('keeps Markdown-like punctuation within a path in %s', async (text) => {
    const result = await urls(
      {},
      text,
      UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
    );
    expect(result.info.blocked).toEqual([expect.stringContaining('private')]);
  });

  it.each([
    ['https://example.test;mailto:user@evil.test', ['example.test']],
    [
      'https://example.test/docs/x;//public.test/../../../../private',
      ['example.test/docs', 'public.test'],
    ],
    ['https://example.test/docs,//example.test/docs', ['example.test/docs']],
    ['https://example.test/docs/[foo](bar)\\..\\..\\private', ['example.test/docs']],
  ] as const)('validates the complete ambiguous link %s', async (link, entries) => {
    const config = UrlsConfig.parse({
      url_allow_list: entries,
      allowed_schemes: ['https', 'mailto'],
    });
    for (const text of [link, `<${link}>`, `[link](${link})`]) {
      const result = await urls({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.blocked).toContain(link);
    }
  });

  it.each([
    'https://allow.test;mailto:reader@evil.test',
    'https://example.test/docs/x[foo](bar)\\..\\..\\private',
    'https://example.test/docs/x;//allow.test/../../../../private',
  ])('checks the full ambiguous destination %s inside another link', async (target) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['allow.test', 'example.test/docs'],
    });
    for (const text of [
      `https://allow.test/x[x](${target})`,
      `https://allow.test/x,${target}`,
      `https://allow.test/x[x](https://allow.test/y[y](${target}))`,
    ]) {
      const result = await urls({}, text, config);
      expect(result.info.blocked).toContain(target);
    }
  });

  it('bounds overlapping interpretations without limiting separate links', async () => {
    const config = UrlsConfig.parse({ url_allow_list: ['example.test'] });
    const link = 'https://example.test/docs';
    const links = Array<string>(16).fill(link);
    for (const text of [
      links.join(','),
      `${link} `.repeat(64),
      `[x](${link})`.repeat(64),
      `[x](${link}),`.repeat(64),
    ]) {
      const result = await urls({}, text, config);
      expect(result.tripwireTriggered).toBe(false);
    }
    const ambiguous = [...links, link].join(',');
    const result = await urls({}, ambiguous, config);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.blocked).toEqual([ambiguous]);
    expect(result.info.blocked_reasons).toEqual([
      `${ambiguous}: More than 16 overlapping URL interpretations`,
    ]);
  });

  it('still checks the last target after the overlap limit', async () => {
    const text = `${'https://example.test/docs,'.repeat(10000)}https://other.test`;
    const result = await urls({}, text, UrlsConfig.parse({ url_allow_list: ['example.test'] }));
    expect(result.info.blocked).toEqual([text, 'https://other.test']);
  });

  it('checks long slash runs before a path segment', async () => {
    const candidate = `https://example.test/docs${'/'.repeat(100000)}guide`;
    const result = await urls(
      {},
      candidate,
      UrlsConfig.parse({ url_allow_list: ['example.test/docs'] })
    );
    expect(result.info.allowed).toEqual([candidate]);
  });

  it.each(['192.0.2.1', '192.0.2.0/24', '0.0.0.0/32', '0.0.0.0/0'])(
    'never matches a DNS name against IPv4 rule %s',
    async (entry) => {
      const candidates = [
        'https://192.0.2.1e0',
        'https://192.a.2.1e0',
        'https://192.0.2.test',
        'https://192.0.example.',
        '192.0.2.1e0',
        '192.0.2.1-attacker',
        '192.0.2.1.x',
        '192.0.2.1.中国',
        '192.0.2.1.みんな',
        '192.0.2.1.ⓒⓞⓜ',
        '192.0.2.1.ⓔ.test',
      ];
      const result = await urls(
        {},
        candidates.join(' '),
        UrlsConfig.parse({ url_allow_list: [entry], allow_subdomains: true })
      );
      expect(result.info.blocked).toEqual(candidates);
    }
  );

  it('matches four-label DNS names as domains', async () => {
    const result = await urls(
      {},
      'https://a.b.example.test https://sub.a.b.example.test',
      UrlsConfig.parse({ url_allow_list: ['a.b.example.test'], allow_subdomains: true })
    );
    expect(result.tripwireTriggered).toBe(false);
  });

  it.each(['，', '、', '；', '。', '！', '？', '—'])(
    'checks an IP before a bare host separated by %s even when subdomains are allowed',
    async (separator) => {
      const config = UrlsConfig.parse({ url_allow_list: ['example.test'], allow_subdomains: true });
      for (const host of ['www.example.test', '北.example.test', 'www。example.test']) {
        const text = `192.0.2.1${separator}${host}`;
        const result = await urls({}, text, config);
        expect(result.info.blocked).toContain('192.0.2.1');
        expect(result.info.detected).toContain(text);
      }
    }
  );

  it('checks each separated IP and keeps the complete DNS interpretation', async () => {
    const text = '192.0.2.1，192.0.2.2、www.example.test';
    const result = await urls(
      {},
      text,
      UrlsConfig.parse({ url_allow_list: ['192.0.2.1', 'example.test'] })
    );
    expect(result.info.allowed).toContain('192.0.2.1');
    expect(result.info.blocked).toEqual(['192.0.2.2', text]);
  });

  it.each(['a-', 'a.'])('scans past long invalid hostnames made of %s', async (label) => {
    const result = await urls(
      {},
      `${label.repeat(100000)}.1 example.test/path`,
      UrlsConfig.parse({})
    );
    expect(result.info.blocked).toEqual(['example.test/path']);
  });

  it('leaves prose, punctuation and division alone', async () => {
    const result = await urls(
      {},
      'See [section 1]. Use 6//2 or 6 // 2. ////',
      UrlsConfig.parse({})
    );
    expect(result.info.detected).toEqual([]);
  });

  it.each([
    'mailto:user@example.com',
    "mailto:'user'@example.com",
    'MAILTO:local',
    'mailto:?subject=hello',
  ])('checks the scheme of %s even when the recipient domain is allowed', async (candidate) => {
    const result = await urls({}, candidate, UrlsConfig.parse({ url_allow_list: ['example.com'] }));
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.detected).toEqual([candidate]);
    expect(result.info.blocked_reasons).toEqual([`${candidate}: Blocked scheme: mailto`]);
  });

  it('recognizes allowed mail links without absorbing adjacent standalone URLs', async () => {
    const link = 'mailto:user@example.com?subject=hello';
    const result = await urls(
      {},
      `${link} https://other.test`,
      UrlsConfig.parse({ allowed_schemes: ['mailto'] })
    );
    expect(result.info.allowed).toEqual([link]);
    expect(result.info.blocked).toEqual(['https://other.test']);
  });

  it('rejects mail links with control characters in the scheme', async () => {
    const result = await urls(
      {},
      'ma\tilto:local',
      UrlsConfig.parse({ allowed_schemes: ['mailto'] })
    );
    expect(result.tripwireTriggered).toBe(true);
  });

  it.each([
    'mailto:user@example.com,https://other.test',
    "['mailto:user@example.com','https://other.test']",
    'mailto:user@example.com;https://other.test',
    '(mailto:user@example.com)(https://other.test)',
    'mailto:user@example.com，https://other.test',
    'mailto:user@example.com、https://other.test',
    'mailto:user@example.com；https://other.test',
    'mailto:user@example.com。https://other.test',
    'mailto:user@example.com—https://other.test',
  ])('checks the separate URL next to an allowed mail link in %s', async (text) => {
    const result = await urls(
      {},
      text,
      UrlsConfig.parse({ allowed_schemes: ['mailto', 'https'], url_allow_list: ['example.com'] })
    );
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.allowed).toEqual(['mailto:user@example.com']);
    expect(result.info.blocked).toContainEqual(expect.stringContaining('https://other.test'));
  });

  it('keeps multiple mail recipients and query parameters together', async () => {
    const link = "mailto:user@example.com,o'brien@other.test?subject=hello&body=good%20day";
    const result = await urls({}, link, UrlsConfig.parse({ allowed_schemes: ['mailto'] }));
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.detected).toEqual([link]);
  });

  it.each(['，', '&', '?body='])(
    'checks bare domains after a recipient and %s',
    async (separator) => {
      const result = await urls(
        {},
        `mailto:user@example.com${separator}other.test`,
        UrlsConfig.parse({ allowed_schemes: ['mailto'], url_allow_list: ['example.com'] })
      );
      expect(result.info.blocked).toEqual(['other.test']);
    }
  );

  it.each(['，', '、', '；', '。', '—'])(
    'checks a bare IP after a numeric mail domain separated by %s',
    async (separator) => {
      const recipient = 'mailto:support@192.0.2.1.example.test';
      const target = '192.0.2.2/path';
      const result = await urls(
        {},
        recipient + separator + target,
        UrlsConfig.parse({ allowed_schemes: ['mailto'] })
      );
      expect(result.info.allowed).toEqual([recipient]);
      expect(result.info.blocked).toEqual([target]);
    }
  );

  it('checks explicit destinations even inside an allowed mail link', async () => {
    const result = await urls(
      {},
      'mailto:user@example.com?body=https://other.test',
      UrlsConfig.parse({ allowed_schemes: ['mailto', 'https'], url_allow_list: ['example.com'] })
    );
    expect(result.info.blocked).toEqual(['https://other.test']);
  });

  it.each([
    '//3221225985/docs',
    '//[::1]/docs',
    'https://example.test/docs',
    'example.test/docs',
    '192.0.2.1/docs',
    'example.test\\docs',
  ])('stops %s at the end of its mail field', async (first) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['192.0.2.1', '[::1]', 'example.test'],
    });
    for (const target of ['https://evil.test', '//[::2]', 'evil.test', '192.0.2.2']) {
      for (const prefix of ['', 'example.test/docs|']) {
        const text = `${prefix}mailto:to@example.test?subject=${first}&body=${target}`;
        const result = await urls({}, text, config);
        expect(result.info.allowed).toContain(first);
        expect(result.info.blocked).toEqual([target]);
      }
    }
  });

  it.each([
    'user@example.%E4%B8%AD%E5%9B%BD',
    'user@%65xample%2Etest',
    'user@[IPv6:2001:db8::1]',
    'user@%5BIPv6:2001:db8::1%5D',
    'to@example.test,user@[IPv6:2001:db8::1]',
  ])('checks mail fields after the recipient %s', async (recipient) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['192.0.2.1', '[::1]'],
    });
    for (const first of ['//3221225985/docs', '//[::1]/docs']) {
      const mail = `mailto:${recipient}?subject=${first}`;
      const web = await urls({}, `${mail}&body=https://evil.test`, config);
      expect(web.info.allowed).toContain(first);
      expect(web.info.blocked).toEqual(['https://evil.test']);
      const control = await urls({}, `${mail}&body=java\tscript:1`, config);
      expect(control.info.blocked).toEqual(['java\tscript:']);
    }
  });

  it('checks both a bare name in an encoded recipient and the control-bearing body', async () => {
    const text = 'mailto:user@%65xample.test?subject=//3221225985/docs&body=java\tscript:1';
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['192.0.2.1'],
    });
    const result = await urls({}, text, config);
    expect(result.info.blocked).toEqual(['65xample.test', 'java\tscript:']);
  });

  it('checks each mail field independently across multiple URLs', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['192.0.2.1', '[::1]', 'example.test'],
    });
    const first = 'MAILTO:?subject=//[::1]&x-doc=example.test/docs&x-guide=https://example.test';
    const allowed = await urls({}, first, config);
    expect(allowed.tripwireTriggered).toBe(false);
    expect(allowed.info.allowed).toEqual(
      expect.arrayContaining(['//[::1]', 'example.test/docs', 'https://example.test'])
    );
    const text = `${first}&x-extra=//evil.test/docs&body=192.0.2.2`;
    const result = await urls({}, text, config);
    expect(result.info.blocked).toEqual(['//evil.test/docs', '192.0.2.2']);
  });

  it.each([
    'FYI(example.test)',
    'FYI[example.test]',
    'FYI(192.0.2.1)',
    'FYI,(example.test)',
    'FYI(example.test:443)',
    'FYI(example.test:8443)',
    'FYI,example.test%20update',
    'FYI(example.test/docs)',
    'FYI(192.0.2.1/docs)',
    'FYI(https://example.test/docs)',
  ])('keeps later mail fields visible after the subject %s', async (subject) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test', '[::1]', '192.0.2.1'],
    });
    for (const link of ['//[::1]/docs', '//3221225985/docs']) {
      const mail = `mailto:to@example.test?subject=${subject}&x-doc=${link}`;
      for (const [body, blocked] of [
        ['https://evil.test', 'https://evil.test'],
        ['java\tscript:1', 'java\tscript:'],
        ['evil.test', 'evil.test'],
        ['192.0.2.2', '192.0.2.2'],
      ]) {
        const result = await urls({}, `${mail}&body=${body}`, config);
        expect(result.info.allowed).toContain(link);
        expect(result.info.blocked).toEqual([blocked]);
      }
    }
  });

  it('checks a full path after punctuation and each subsequent mail field', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test/docs', '[::1]'],
    });
    const path = 'https://example.test/docs/ok&x=/../../private';
    const text = `mailto:?subject=hi,${path}&x-doc=//[::1]/docs&body=https://evil.test`;
    const result = await urls({}, text, config);
    expect(result.info.allowed).toContain('//[::1]/docs');
    expect(result.info.blocked).toEqual(
      expect.arrayContaining([
        `${path}&x-doc=//[::1]/docs&body=https://evil.test`,
        'https://evil.test',
      ])
    );
  });

  it.each([
    '//192.0.2.1/private',
    '//[::1]/private',
    'https://example.test/private',
    'https://example.test\\private',
    '192.0.2.1/private',
    'example.test\\private',
  ])('checks %s before a later mail field changes its path', async (first) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['192.0.2.1/docs', '[::1]/docs', 'example.test/docs'],
    });
    const body = 'https://example.test/../../../docs';
    const combined = `${first}&body=${body}`;
    const result = await urls({}, `mailto:to@example.test?subject=FYI,${combined}`, config);
    expect(result.info.allowed).toEqual(expect.arrayContaining([combined, body]));
    expect(result.info.blocked).toEqual([first]);
  });

  it.each(['//192.0.2.2', 'https://evil.test'])(
    'checks %s before a mail recipient changes its host',
    async (first) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['https', 'mailto'],
        url_allow_list: ['example.test'],
        block_userinfo: false,
      });
      const combined = `${first}&cc=reader@example.test`;
      const result = await urls({}, `mailto:reader@example.test?subject=FYI,${combined}`, config);
      expect(result.info.allowed).toContain(combined);
      expect(result.info.blocked).toEqual([first]);
    }
  );

  it.each(['%20', '%0D%0A', '%0a', '%09', '%0B', '%0c'])(
    'checks links after encoded whitespace %s in mail fields',
    async (separator) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['https', 'mailto'],
        url_allow_list: ['[::1]/docs', '192.0.2.1/docs'],
      });
      for (const first of ['//[::1]/docs/file', '//3221225985/docs/file']) {
        for (const field of ['body', 'subject=hello&x-doc']) {
          for (const [target, blocked] of [
            ['https://evil.test', 'https://evil.test'],
            ['//[::2]', '//[::2]'],
            ['java\tscript:1', 'java\tscript:'],
            ['www.evil.test/path', 'www.evil.test/path'],
            ['192.0.2.2/path', '192.0.2.2/path'],
          ]) {
            const text = `mailto:user@example.test?${field}=${first}${separator}${target}`;
            const result = await urls({}, text, config);
            expect(result.info.allowed).toContain(first);
            expect(result.info.blocked).toEqual([blocked]);
          }
        }
      }
    }
  );

  it.each([
    ['%22', '%22'],
    ['%27', '%27'],
    ['%3c', '%3E'],
    ['%28', '%29'],
    ['%5B', '%5d'],
    ['%3E%20%22%28', '%29%22'],
    ['%3A', ''],
    ['(', ')'],
    ['[', ']'],
    ['"', '"'],
  ])('checks mail links after encoded whitespace and %s', async (open, close) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['mailto', 'https'],
      url_allow_list: ['192.0.2.1/docs', 'example.test/docs'],
    });
    const first = '//3221225985/docs/file';
    const mail = `mailto:user@example.test?body=${first}%0D%0A${open}`;
    for (const target of ['https://evil.test/path', '//[::2]', 'evil.test/path', '192.0.2.2']) {
      const result = await urls({}, mail + target + close, config);
      expect(result.info.allowed).toContain(first);
      expect(result.info.blocked).toEqual([target]);
    }
    const control = await urls({}, `${mail}java\tscript:1${close}`, config);
    expect(control.info.blocked).toContain('java\tscript:');
    const allowed = await urls({}, `${mail}https://example.test/docs${close}`, config);
    expect(allowed.info.allowed).toContain('https://example.test/docs');
    expect(allowed.tripwireTriggered).toBe(false);
  });

  it.each(['https://example.test', '//example.test', 'example.test', '192.0.2.1'])(
    'checks the unwrapped %s path inside an angle-wrapped mail query',
    async (host) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['mailto', 'https'],
        url_allow_list: ['example.test/docs', '192.0.2.1/docs'],
      });
      const allowed = `${host}/docs`;
      const blocked = `${allowed}/..`;
      for (const [open, close] of [
        ['%22', '%22'],
        ['%3E%20%22%28', '%29%22'],
        ['%3C', '%3E'],
        ['%28', '%29'],
        ['(', ')'],
        ['[', ']'],
      ]) {
        const mail = (target: string) =>
          `mailto:user@example.test?body=See%20${open}${target}${close}`;
        const valid = await urls({}, `<${mail(allowed)}>`, config);
        expect(valid.tripwireTriggered).toBe(false);
        expect(valid.info.allowed).toContain(allowed);
        for (const input of [mail(blocked), `<${mail(blocked)}>`, `${mail(blocked)}&subject=Hi`]) {
          expect((await urls({}, input, config)).info.blocked).toContain(blocked);
        }
        const nested = `${allowed}/x>y&b/../../private`;
        expect((await urls({}, `<${mail(nested)}>`, config)).info.blocked).toContain(nested);
        for (const angle of ['<', '>', '>>']) {
          const continued = `${allowed}/x${angle}y/../..`;
          for (const suffix of [
            '',
            '&subject=Hi',
            '%20https://example.test/docs/file',
            '%20example.test/docs/file',
            '%20Thanks',
          ]) {
            const field = mail(continued) + suffix;
            for (const input of [field, `<${field}>`]) {
              expect((await urls({}, input, config)).info.blocked).toContain(continued);
            }
          }
        }
      }
      for (const middle of ['x&y', 'x&subject=y', 'x>y&b', 'x)&subject=y', 'x>y)&b']) {
        const path = `${allowed}/${middle}/../../private`;
        const input = `<mailto:user@example.test?body=See%20(${path})>`;
        expect((await urls({}, input, config)).info.blocked).toContain(path);
      }
      const mixed = `${allowed}/f(v)&subject=y/../../private`;
      expect((await urls({}, `mailto:?body=See%20(${mixed}%29`, config)).info.blocked).toContain(
        mixed
      );
      const trailing = `<mailto:?body=See%20(${mixed}%29%20Thanks>`;
      expect((await urls({}, trailing, config)).tripwireTriggered).toBe(true);
      const first = `<mailto:user@example.test?body=See%20%22${allowed}/x>y%22%20`;
      expect((await urls({}, `${first}https://other.test>`, config)).info.blocked).toContain(
        'https://other.test'
      );
      const subject = `<mailto:user@example.test?subject=See%20%22${allowed}/x>y%22&body=`;
      expect((await urls({}, `${subject}${allowed}>`, config)).tripwireTriggered).toBe(false);
      expect((await urls({}, `${subject}See%20%22${blocked}%22>`, config)).info.blocked).toContain(
        blocked
      );
      const second = `${allowed}/file&b/../../private`;
      expect((await urls({}, `${first}(${second})>`, config)).info.blocked).toContain(second);
      const last = `${allowed}/x>y/../..`;
      expect((await urls({}, `${first}%22${last}%22>`, config)).info.blocked).toContain(last);
      const suffix = `mailto:user@example.test?body=See%20%22${blocked}%22>suffix`;
      expect((await urls({}, suffix, config)).info.blocked).toContain(blocked);
    }
  );

  it('checks complete adjacent autolinks independently of the preceding path', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['mailto', 'https'],
      url_allow_list: ['example.test/docs'],
    });
    const first = 'https://example.test/docs';
    for (const next of [
      'mailto:user@example.test',
      first,
      '//example.test/docs',
      'example.test/docs',
    ]) {
      expect((await urls({}, `${first}<${next}>`, config)).tripwireTriggered).toBe(false);
    }
    const mail = `${first}<mailto:user@example.test?body=evil.test>`;
    expect((await urls({}, mail, config)).info.blocked).toEqual(['evil.test']);
    const path = `${first}/x<mailto:user@example.test>/../../private`;
    expect((await urls({}, path, config)).info.blocked).toContain(path);
  });

  it('retains balanced path delimiters before encoded spaces in a wrapped mail URL', async () => {
    for (const [open, file, close] of [
      ['%28', 'Report(1)%20Draft', '%29'],
      ['%28', 'Report%281%29%20Draft', '%29'],
      ['%5B', 'Report[1]%20Draft', '%5D'],
      ['%3C', 'Report%3C1%3E%20Draft', '%3E'],
      ['%22', 'Report%221%22%20Draft', '%22'],
      ['%27', 'Report%271%27%20Draft', '%27'],
      ['%7B', 'Report%7B1%7D%20Draft', '%7D'],
      ['%60', 'Report%601%60%20Draft', '%60'],
    ]) {
      const target = `https://example.test/docs/${file}`;
      const config = UrlsConfig.parse({
        allowed_schemes: ['mailto', 'https'],
        url_allow_list: [target],
      });
      const mail = `mailto:?body=See%20${open}${target}${close}`;
      for (const input of [mail, `<${mail}>`]) {
        const result = await urls({}, input, config);
        expect(result.tripwireTriggered).toBe(false);
        expect(result.info.allowed).toContain(target);
      }
    }
  });

  it('checks each mail query independently after a punctuated quoted link', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['mailto', 'https'],
      url_allow_list: ['example.test/docs'],
    });
    const allowed = 'https://example.test/docs/file';
    const blocked = 'https://evil.test';
    const first = `<mailto:?body=See%20%22${allowed}%22.>`;
    const second = (target: string) => `<mailto:?subject=See%20%22${allowed}%22&body=${target}>`;
    for (const prefix of ['', first, first.repeat(3)]) {
      const rejected = await urls({}, prefix + second(blocked), config);
      expect(rejected.info.blocked).toEqual([blocked]);
      expect((await urls({}, prefix + second(allowed), config)).tripwireTriggered).toBe(false);
    }
    const punctuated = `<mailto:?body=See%20(${allowed}).>`;
    for (const scheme of ['https://', '//', '']) {
      const file = `${scheme}example.test/docs/Report(1)%20Final.pdf`;
      for (const target of [file, `<${file}>`, `[PDF](${file})`, `,${file}`]) {
        expect((await urls({}, punctuated + target, config)).tripwireTriggered).toBe(false);
      }
    }
  });

  it('keeps the full and individual paths across wrapped mail links', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['mailto', 'https'],
      url_allow_list: ['[::1]/docs', 'example.test/docs', 'public.test'],
    });
    const first = '//[::1]/docs/file';
    const second = 'https://example.test/private';
    const chain = `${first}%20%22${second}%22%20%3Cpublic.test/../../docs%3E`;
    const result = await urls({}, `mailto:?subject=ok&body=${chain}`, config);
    expect(result.info.allowed).toContain(first);
    expect(result.info.blocked).toContain(second);
    const traversal = `${first}%20%22public.test/../../private%22`;
    const escaped = await urls({}, `mailto:?body=${traversal}`, config);
    expect(escaped.info.blocked).toEqual([traversal]);
  });

  it('checks repeated links after encoded mail whitespace and preserves the full path', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['[::1]/docs', 'example.test/docs'],
    });
    const first = '//[::1]/docs/file';
    const second = 'https://example.test/docs/file';
    const body = `${first}%0D%0A${second}%20${first}`;
    const result = await urls({}, `mailto:?body=${body}&subject=ok`, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(expect.arrayContaining([body, first, second]));

    const escaped = `${first}%20https://example.test/../../../../private`;
    const traversal = await urls({}, `mailto:?body=${escaped}`, {
      ...config,
      url_allow_list: ['[::1]/docs', 'example.test'],
    });
    expect(traversal.info.blocked).toEqual([escaped]);
  });

  it('keeps exact bare hostnames visible at each position in the same mail field', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['mailto', 'https'],
      url_allow_list: ['example.test/docs', '192.0.2.1/docs'],
    });
    const domain = 'example.test/docs/file';
    const ip = '192.0.2.1/docs/file';
    const body = `%0A${domain}%20${ip}%0D%0A${domain}`;
    const result = await urls({}, `mailto:?subject=ok&body=${body}`, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(expect.arrayContaining([domain, ip]));
    const last = await urls({}, `mailto:?body=${body}%09evil.test/path`, config);
    expect(last.info.blocked).toEqual(['evil.test/path']);
  });

  it.each(['//[::1]', '//3221225985', 'example.test', '192.0.2.1'])(
    'checks both interpretations of %s before a bare link in a mail field',
    async (host) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['mailto', 'https'],
        url_allow_list: ['[::1]/docs', 'example.test/docs', '192.0.2.1/docs', 'public.test'],
      });
      const first = `${host}/private`;
      const combined = `${first}%0D%0Apublic.test/../../docs`;
      const result = await urls({}, `mailto:?body=${combined}`, config);
      expect(result.info.allowed).toContain(combined);
      expect(result.info.blocked).toEqual([first]);
      const traversal = `${host}/docs/file%20public.test/../../private`;
      const escaped = await urls({}, `mailto:?body=${traversal}`, config);
      expect(escaped.info.blocked).toEqual([traversal]);
    }
  );

  it.each([
    '//[::1]/private',
    '//3221225985/private',
    'https://example.test/private',
    'example.test/private',
    'example.test\\private',
    '192.0.2.1/private',
  ])('checks %s before the next link changes the path in the same mail field', async (first) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test/docs', '192.0.2.1/docs', '[::1]/docs'],
    });
    const body = `${first}%20https://example.test/../../../docs`;
    const result = await urls({}, `mailto:?body=${body}`, config);
    expect(result.info.allowed).toContain(body);
    expect(result.info.blocked).toEqual([first]);
  });

  it('keeps encoded whitespace in ordinary paths and nested encoded mail values', async () => {
    const web = 'https://example.test/docs/file%20https://nested.test';
    const path = 'https://example.test/docs/file%20www.nested.test';
    const field = '//example.test/docs/file%20name%26body=https://nested.test';
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: [web, path, field],
    });
    const text = `${web} ${path} mailto:?body=${field}&subject=intro%0A${field}`;
    const result = await urls({}, text, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(expect.arrayContaining([web, path, field]));
  });

  it.each([
    ['example.test', '\\'],
    ['192.0.2.1', '\\'],
    ['https://example.test/docs', '[x='],
    ['//example.test/docs', '[x='],
  ])(
    'enforces the overlap limit after removing the mail wrapper around %s',
    async (link, separator) => {
      const config = UrlsConfig.parse({
        allowed_schemes: ['mailto', 'https'],
        url_allow_list: ['example.test', '192.0.2.1'],
      });
      const mail = 'mailto:user@example.test?body=%20%28';
      const links = Array<string>(16).fill(link).join(separator);
      const allowed = await urls({}, `${mail}${links})`, config);
      expect(allowed.tripwireTriggered).toBe(false);
      const outer = Array<string>(18).fill(link).join(separator);
      for (const close of [')', '%29']) {
        const result = await urls({}, mail + outer + close, config);
        expect(result.info.blocked).toContain(outer);
        expect(result.info.blocked_reasons).toContain(
          `${outer}: More than 16 overlapping URL interpretations`
        );
      }
    }
  );

  it.each([
    ['', ''],
    ['mailto:?body=%20%28', '%29'],
  ])('counts a final mailto link against the overlap limit after %j', async (open, close) => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test'],
    });
    const prefix = 'https://example.test/docs[x=';
    const within = `${prefix.repeat(15)}mailto:a@example.test`;
    const allowed = await urls({}, open + within + close, config);
    expect(allowed.tripwireTriggered).toBe(false);
    expect(allowed.info.allowed).toContain(within);

    const outer = prefix + within;
    const rejected = await urls({}, open + outer + close, config);
    expect(rejected.info.blocked).toEqual([outer]);
    expect(rejected.info.blocked_reasons).toEqual([
      `${outer}: More than 16 overlapping URL interpretations`,
    ]);
  });

  it('keeps checking independent mail fields past the overlap limit', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['[::1]', 'example.test'],
    });
    const fields = 'x=//[::1]/docs&y=example.test\\docs&'.repeat(1000);
    const result = await urls({}, `mailto:?subject=hi&${fields}body=https://evil.test`, config);
    expect(result.info.blocked).toEqual(['https://evil.test']);
    for (const [link, target] of [
      ['//[::1]/docs/file%20', 'https://evil.test'],
      ['example.test/docs/file%0D%0A', 'evil.test/path'],
    ]) {
      const repeated = await urls({}, `mailto:?body=${link.repeat(1000)}${target}`, config);
      expect(repeated.info.blocked).toContain(target);
    }
  });

  it('keeps ampersands in ordinary web queries and encoded mail field values', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test'],
    });
    const web = 'https://example.test/docs?subject=one&body=https://nested.test';
    const field = '//example.test/docs%26body=https://nested.test';
    const result = await urls({}, `${web} mailto:to@example.test?subject=${field}`, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.allowed).toEqual(expect.arrayContaining([web, field]));
    const adjacent = await urls({}, `mailto:to@example.test,${web}`, config);
    expect(adjacent.tripwireTriggered).toBe(false);
    expect(adjacent.info.allowed).toContain(web);
  });

  it('keeps ampersands in destinations following a mail link', async () => {
    const config = UrlsConfig.parse({
      allowed_schemes: ['https', 'mailto'],
      url_allow_list: ['example.test/docs'],
    });
    const mail = 'mailto:to@example.test?subject=hi';
    const link = 'https://example.test/docs/ok&foo=/../../private';
    for (const text of [
      `[mail](${mail})[web](${link})`,
      `${mail}(${link})`,
      `${mail},${link}`,
      `${mail}|${link}`,
    ]) {
      const result = await urls({}, text, config);
      expect(result.info.blocked).toEqual([link]);
    }
    const continued = 'https://example.test/docs/ok)&foo=/../../private';
    const result = await urls({}, `${mail}(${continued}`, config);
    expect(result.info.blocked).toEqual([continued]);
  });

  it.each(['wss', 'custom+v1', 'custom-v1', 'custom.v1', 'CuStOm'])(
    'retains the explicit %s scheme for policy validation',
    async (scheme) => {
      const candidate = `${scheme}://example.com/docs`;
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: ['example.com'],
        })
      );

      expect(result.tripwireTriggered).toBe(true);
      expect(result.info?.detected).toEqual([candidate]);
      expect(result.info?.blocked).toEqual([candidate]);
      expect(result.info?.blocked_reasons).toEqual([
        `${candidate}: Blocked scheme: ${scheme.toLowerCase()}`,
      ]);
    }
  );

  it.each(['-', '+', '.', '1', '...'])('retains schemes after the prefix %s', async (prefix) => {
    for (const scheme of ['http', 'custom', 'https']) {
      const candidate = `${scheme}://example.com/docs`;
      const result = await urls(
        {},
        `${prefix}${candidate}`,
        UrlsConfig.parse({
          url_allow_list: ['example.com'],
        })
      );

      expect(result.info?.detected).toEqual([candidate]);
      expect(result.tripwireTriggered).toBe(scheme !== 'https');
      expect(result.info?.[scheme === 'https' ? 'allowed' : 'blocked']).toEqual([candidate]);
    }
  });

  it.each(['1', '2.', '-3'])(
    'does not extract domains overlapping a prefixed dotted scheme %j',
    async (prefix) => {
      const candidate = 'custom.foo://example.com/docs';
      const result = await urls(
        {},
        `${prefix}${candidate}`,
        UrlsConfig.parse({
          url_allow_list: ['example.com'],
          allowed_schemes: ['custom.foo'],
        })
      );

      expect(result.info?.detected).toEqual([candidate]);
      expect(result.info?.allowed).toEqual([candidate]);
      expect(result.info?.blocked).toEqual([]);
      expect(result.tripwireTriggered).toBe(false);
    }
  );

  it.each([
    ['', 'https'],
    ['-', 'https'],
    ['+', 'https'],
    [' ', 'https'],
    ['-', 'custom.foo'],
    ['+', 'custom.foo'],
  ])('validates an IP before a URL separated by %j with scheme %s', async (separator, scheme) => {
    const candidate = `${scheme}://example.com/docs`;
    const precedingIp = '192.0.2.1';
    for (const allowIp of [false, true]) {
      const result = await urls(
        {},
        `${precedingIp}${separator}${candidate}`,
        UrlsConfig.parse({
          url_allow_list: allowIp ? ['example.com', precedingIp] : ['example.com'],
          allowed_schemes: [scheme],
        })
      );

      expect(result.info?.detected).toEqual([candidate, precedingIp]);
      expect(result.tripwireTriggered).toBe(!allowIp);
      expect(result.info?.allowed).toEqual(allowIp ? [candidate, precedingIp] : [candidate]);
      expect(result.info?.blocked).toEqual(allowIp ? [] : [precedingIp]);
    }
  });

  it.each([
    'unlisted.example/path/',
    '192.0.2.1/path/',
    'unlisted.example/path<',
    '192.0.2.1/path<',
  ])('retains a bare URL enclosing an explicit URL after %j', async (prefix) => {
    const candidate = 'https://example.com/docs';
    const enclosing = `${prefix}${candidate}`;
    const result = await urls(
      {},
      enclosing,
      UrlsConfig.parse({
        url_allow_list: ['example.com'],
      })
    );

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.allowed).toEqual([candidate]);
    expect(result.info?.blocked).toEqual([enclosing]);
  });

  it.each(['example.com', '192.0.2.1'])(
    'allows configured custom schemes without extracting fragments from %s',
    async (host) => {
      const candidate = `custom://${host}/docs/other.example?next=https://nested.example`;
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: [host],
          allowed_schemes: ['custom'],
        })
      );

      expect(result.tripwireTriggered).toBe(false);
      expect(result.info?.detected).toEqual([candidate]);
      expect(result.info?.allowed).toEqual([candidate]);
    }
  );

  it.each([true, false])(
    'preserves block_userinfo=%s for custom schemes',
    async (blockUserinfo) => {
      const candidate = 'custom://reader@example.com/docs';
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: ['example.com'],
          allowed_schemes: ['custom'],
          block_userinfo: blockUserinfo,
        })
      );

      expect(result.tripwireTriggered).toBe(blockUserinfo);
      expect(result.info?.detected).toEqual([candidate]);
      expect(result.info?.[blockUserinfo ? 'blocked' : 'allowed']).toEqual([candidate]);
    }
  );

  it('preserves explicit scheme matching in allow list entries', async () => {
    const candidate = 'custom://example.com/docs';
    const result = await urls(
      {},
      candidate,
      UrlsConfig.parse({
        url_allow_list: ['https://example.com'],
        allowed_schemes: ['custom', 'https'],
      })
    );

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked_reasons).toEqual([`${candidate}: Not in allow list`]);
  });

  it.each(['data', 'DATA', 'javascript', 'vbscript'])(
    'preserves configured hostless %s tokens without extracting their contents',
    async (scheme) => {
      const candidate = `${scheme}:text/plain,example.com/192.0.2.1`;
      const result = await urls({}, candidate, UrlsConfig.parse({ allowed_schemes: [scheme] }));

      expect(result.tripwireTriggered).toBe(false);
      expect(result.info?.detected).toEqual([candidate]);
      expect(result.info?.allowed).toEqual([candidate]);
    }
  );

  it('keeps wrapped bare hosts inside hostless payloads', async () => {
    const links = ['javascript:show(192.0.2.1)', "data:text/plain,'example.test'"];
    const config = UrlsConfig.parse({ allowed_schemes: ['javascript', 'data'] });
    const result = await urls({}, links.join(' '), config);
    expect(result.info.detected).toEqual(links);
    expect(result.tripwireTriggered).toBe(false);
  });

  it('keeps standalone bare domains outside explicit URL spans', async () => {
    const candidate = 'custom://example.com/docs';
    const result = await urls(
      {},
      `${candidate} separate.example`,
      UrlsConfig.parse({
        url_allow_list: ['example.com', 'https://separate.example'],
        allowed_schemes: ['custom'],
      })
    );

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.allowed).toEqual([candidate, 'separate.example']);
  });

  it('validates separate same-host bare paths outside an explicit URL', async () => {
    const candidate = 'custom://example.com/allowed';
    const result = await urls(
      {},
      `${candidate} example.com/blocked`,
      UrlsConfig.parse({
        url_allow_list: ['custom://example.com/allowed'],
        allowed_schemes: ['custom'],
      })
    );

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.detected).toEqual([candidate, 'example.com/blocked']);
    expect(result.info?.allowed).toEqual([candidate]);
    expect(result.info?.blocked).toEqual(['example.com/blocked']);
  });

  describe.each([
    ['https://EXAMPLE.com', 'https://example.com', false],
    ['  HtTpS://EXAMPLE.com', 'https://example.com', false],
    ['EXAMPLE.com', 'example.com', false],
    ['HTTPS://EXAMPLE.com', 'https://sub.example.com', true],
  ])('resource case with allowlist prefix %s', (entryPrefix, urlPrefix, allowSubdomains) => {
    it.each([
      ['/Docs', '/Docs/Guide', '/docs'],
      ['/search?Key=Value', '/search?Key=Value', '/search?key=Value'],
      ['/search?key=Value', '/search?key=Value', '/search?key=value'],
      ['/docs#Intro', '/docs#Intro', '/docs#intro'],
      ['/Docs?Key=Value#Intro', '/Docs?Key=Value#Intro', '/docs?key=value#intro'],
    ])('preserves configured resource %s', async (resource, allowedResource, blockedResource) => {
      const allowedUrl = `${urlPrefix}${allowedResource}`;
      const blockedUrl = `${urlPrefix}${blockedResource}`;
      const config = UrlsConfig.parse({
        url_allow_list: [`${entryPrefix}${resource}  `],
        allow_subdomains: allowSubdomains,
      });
      const result = await urls({}, `${allowedUrl} ${blockedUrl}`, config);

      expect(result.tripwireTriggered).toBe(true);
      expect(result.info?.allowed).toEqual([allowedUrl]);
      expect(result.info?.blocked).toEqual([blockedUrl]);
      expect(result.info?.config).toEqual({
        ...config,
        allowed_schemes: ['https'],
      });
    });
  });

  it('allows https URLs listed in the allow list', async () => {
    const result = await urls({}, 'Visit https://example.com/docs for docs.', {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https']),
      block_userinfo: true,
      allow_subdomains: false,
    });

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.allowed).toContain('https://example.com/docs');
    expect(result.info?.blocked).toEqual([]);
  });

  it('blocks disallowed schemes and userinfo by default', async () => {
    const text = [
      'http://plain-http.com',
      'https://user:pass@secure.example.com',
      'javascript:alert(1)',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: [],
      allowed_schemes: new Set(['https']),
      block_userinfo: true,
      allow_subdomains: false,
    });

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked).toEqual([
      'http://plain-http.com',
      'https://user:pass@secure.example.com',
      'javascript:alert(1)',
    ]);
    expect(
      (result.info?.blocked_reasons as string[])?.some((reason: string) =>
        reason.includes('Blocked scheme: http')
      )
    ).toBe(true);
    expect(
      (result.info?.blocked_reasons as string[])?.some((reason: string) =>
        reason.includes('Contains userinfo')
      )
    ).toBe(true);
  });

  it('honours subdomain allowance settings', async () => {
    const result = await urls({}, 'Check https://sub.example.com and https://other.com', {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: true,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toContain('https://sub.example.com');
    expect(result.info?.blocked).toContain('https://other.com');
    expect(result.tripwireTriggered).toBe(true);
  });

  it('allows full URLs with explicit paths in the allow list', async () => {
    const text = [
      'https://suntropy.es',
      'https://api.example.com/v1/tools?id=2',
      'https://api.example.com/v2',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['https://suntropy.es', 'https://api.example.com/v1'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining(['https://suntropy.es', 'https://api.example.com/v1/tools?id=2'])
    );
    expect(result.info?.blocked).toContain('https://api.example.com/v2');
  });

  it('respects path segment boundaries to avoid prefix bypasses', async () => {
    const text = [
      'https://example.com/api',
      'https://example.com/api/users',
      'https://example.com/api2',
      'https://example.com/api-v2',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['https://example.com/api'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining(['https://example.com/api', 'https://example.com/api/users'])
    );
    expect(result.info?.blocked).toEqual(
      expect.arrayContaining(['https://example.com/api2', 'https://example.com/api-v2'])
    );
  });

  it('matches scheme-less allow list entries across configured schemes', async () => {
    const text = ['https://example.com', 'http://example.com'].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https', 'http']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining(['https://example.com', 'http://example.com'])
    );
    expect(result.info?.blocked).toEqual([]);
  });

  it('enforces explicit scheme matches when allow list entries include schemes', async () => {
    const text = ['https://bank.example.com', 'http://bank.example.com'].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['https://bank.example.com'],
      allowed_schemes: new Set(['https', 'http']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(expect.arrayContaining(['https://bank.example.com']));
    expect(result.info?.blocked).toContain('http://bank.example.com');
  });

  describe('IPv4 resource restrictions', () => {
    it.each([
      ['/API', '/API', false],
      ['/API', '/api', true],
      ['/?token=ABC', '/?token=ABC', false],
      ['/?token=ABC', '/?token=abc', true],
      ['/#Intro', '/#Intro', false],
      ['/#Intro', '/#intro', true],
      ['/api', '/api', false],
      ['/api/', '/api/items', false],
      ['/api', '/api/', false],
      ['/api', '/api2', true],
      ['/api', '/other', true],
      ['/?view=one', '/?view=one', false],
      ['/?view=one', '/?view=two', true],
      ['/?view=one', '/', true],
      ['/#intro', '/#intro', false],
      ['/#intro', '/#other', true],
      ['/#intro', '/', true],
      ['/api?view=one#intro', '/api/items?view=one#intro', false],
      ['/api?view=one#intro', '/api?view=two#intro', true],
      ['/api?view=one#intro', '/api?view=one#other', true],
    ])('matches %s against %s (blocked: %s)', async (restriction, resource, blocked) => {
      const candidate = `https://192.0.2.10${resource}`;
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: [`https://192.0.2.10${restriction}`],
        })
      );

      expect(result.tripwireTriggered).toBe(blocked);
      expect(result.info?.allowed).toEqual(blocked ? [] : [candidate]);
      expect(result.info?.blocked).toEqual(blocked ? [candidate] : []);
    });

    it.each([
      ['192.0.2.10', 'https://192.0.2.10/other?view=two#other', false],
      ['192.0.2.0/24', 'https://192.0.2.10/other?view=two#other', false],
      ['https://192.0.2.10/', 'https://192.0.2.10/other?view=two#other', false],
      ['192.0.2.10/api', 'http://192.0.2.10/api/items', false],
      ['192.0.2.10/api', 'https://192.0.2.10/other', true],
      ['https://192.0.2.10/api', '192.0.2.10/api/items', false],
      ['https://192.0.2.10/api', 'http://192.0.2.10/api', true],
      ['https://192.0.2.10:8443/api', 'https://192.0.2.10:8443/api/items', false],
      ['https://192.0.2.10:8443/api', 'https://192.0.2.10/api', true],
      ['https://192.0.2.10/api', 'https://192.0.2.10:8443/api', false],
      ['https://192.0.2.10/api', 'https://192.0.2.11/api', true],
    ])('preserves matching for %s and %s', async (entry, candidate, blocked) => {
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: [entry],
          allowed_schemes: ['http', 'https'],
          allow_subdomains: true,
          block_userinfo: false,
        })
      );

      expect(result.tripwireTriggered).toBe(blocked);
      expect(result.info?.allowed).toEqual(blocked ? [] : [candidate]);
      expect(result.info?.blocked).toEqual(blocked ? [candidate] : []);
    });

    it('continues to later entries after a resource mismatch', async () => {
      const candidate = 'https://192.0.2.10/other';
      const result = await urls(
        {},
        candidate,
        UrlsConfig.parse({
          url_allow_list: ['https://192.0.2.10/api', 'https://192.0.2.10/other'],
        })
      );

      expect(result.tripwireTriggered).toBe(false);
      expect(result.info?.allowed).toEqual([candidate]);
    });
  });

  it('supports CIDR ranges and explicit port matching', async () => {
    const text = [
      'https://10.5.5.5',
      'https://192.168.1.100',
      'https://192.168.2.1',
      'https://example.com:8443',
      'https://example.com',
      'https://api.internal.com:9000',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: [
        '10.0.0.0/8',
        '192.168.1.0/24',
        'https://example.com:8443',
        'api.internal.com',
      ],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining([
        'https://10.5.5.5',
        'https://192.168.1.100',
        'https://example.com:8443',
        'https://api.internal.com:9000',
      ])
    );
    expect(result.info?.blocked).toEqual(
      expect.arrayContaining(['https://192.168.2.1', 'https://example.com'])
    );
  });

  it('requires query strings and fragments to match exactly when configured', async () => {
    const text = [
      'https://example.com/search?q=test',
      'https://example.com/search?q=other',
      'https://example.com/docs#intro',
      'https://example.com/docs#outro',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['https://example.com/search?q=test', 'https://example.com/docs#intro'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining([
        'https://example.com/search?q=test',
        'https://example.com/docs#intro',
      ])
    );
    expect(result.info?.blocked).toEqual(
      expect.arrayContaining([
        'https://example.com/search?q=other',
        'https://example.com/docs#outro',
      ])
    );
  });

  it('blocks URLs containing only a password in userinfo when configured', async () => {
    const result = await urls({}, 'https://:secret@example.com', {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.blocked).toContain('https://:secret@example.com');
    expect(
      (result.info?.blocked_reasons as string[] | undefined)?.some((reason) =>
        reason.includes('userinfo')
      )
    ).toBe(true);
  });

  it('handles malformed ports gracefully without crashing', async () => {
    const text = [
      'https://example.com:99999',
      'https://example.com:abc',
      'https://example.com:-1',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked).toHaveLength(3);
    expect(result.info?.blocked_reasons).toHaveLength(3);
  });

  it('handles trailing slashes in allow list paths correctly', async () => {
    // Regression test: allow list entries with trailing slashes should match subpaths
    // Previously, '/api/' + '/' created '/api//' which wouldn't match '/api/users'
    const text = [
      'https://example.com/api/users',
      'https://example.com/api/v2/data',
      'https://example.com/other',
    ].join(' ');

    const result = await urls({}, text, {
      url_allow_list: ['https://example.com/api/'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    });

    expect(result.info?.allowed).toEqual(
      expect.arrayContaining(['https://example.com/api/users', 'https://example.com/api/v2/data'])
    );
    expect(result.info?.blocked).toContain('https://example.com/other');
  });

  it('matches scheme-less URLs against scheme-qualified allow list entries', async () => {
    // Test exact behavior: scheme-qualified allow list vs scheme-less/explicit URLs
    const config = {
      url_allow_list: ['https://suntropy.es'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    // Test scheme-less URL (should be allowed)
    const result1 = await urls({}, 'Visit suntropy.es', config);
    expect(result1.info?.allowed).toContain('suntropy.es');
    expect(result1.tripwireTriggered).toBe(false);

    // Test HTTPS URL (should match allow list scheme)
    const result2 = await urls({}, 'Visit https://suntropy.es', config);
    expect(result2.info?.allowed).toContain('https://suntropy.es');
    expect(result2.tripwireTriggered).toBe(false);

    // Test HTTP URL (wrong explicit scheme should be blocked)
    const result3 = await urls({}, 'Visit http://suntropy.es', config);
    expect(result3.info?.blocked).toContain('http://suntropy.es');
    expect(result3.tripwireTriggered).toBe(true);
  });

  it('blocks subdomains and paths correctly with scheme-qualified allow list', async () => {
    // Verify subdomains and paths are still blocked according to allow list rules
    const config = {
      url_allow_list: ['https://suntropy.es'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit help-suntropy.es and help.suntropy.es';
    const result = await urls({}, text, config);

    // Both should be blocked - not in allow list
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked).toHaveLength(2);
    expect(result.info?.blocked).toContain('help-suntropy.es');
    expect(result.info?.blocked).toContain('help.suntropy.es');
  });

  it('treats explicit default ports as equivalent to no port', async () => {
    // URLs with explicit default ports should match allow list entries without ports
    const config = {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https', 'http']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit https://example.com:443 and http://example.com:80';
    const result = await urls({}, text, config);

    // Both should be allowed (443 is default for https, 80 is default for http)
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.allowed).toContain('https://example.com:443');
    expect(result.info?.allowed).toContain('http://example.com:80');
    expect(result.info?.blocked).toEqual([]);
  });

  it('allows any port when allow list entry has no port specification', async () => {
    // When the allow list entry omits a port, URLs with any port (default or non-default) are allowed
    const config = {
      url_allow_list: ['example.com'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit https://example.com:8443 and https://example.com:9000';
    const result = await urls({}, text, config);

    // Both should be allowed - when allow list has no port, any port is OK
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.allowed).toContain('https://example.com:8443');
    expect(result.info?.allowed).toContain('https://example.com:9000');
  });

  it('accepts CIDR /0 with 0.0.0.0 network address', async () => {
    // 0.0.0.0/0 should match all IPs
    const config = {
      url_allow_list: ['0.0.0.0/0'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit https://1.2.3.4 and https://192.168.1.1';
    const result = await urls({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.allowed).toContain('https://1.2.3.4');
    expect(result.info?.allowed).toContain('https://192.168.1.1');
  });

  it('rejects CIDR /0 with non-zero network address', async () => {
    // 10.0.0.0/0 is ambiguous - /0 should only use 0.0.0.0
    const config = {
      url_allow_list: ['10.0.0.0/0'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit https://10.5.5.5 and https://192.168.1.1';
    const result = await urls({}, text, config);

    // Should block both because 10.0.0.0/0 is invalid (emits warning)
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked).toContain('https://10.5.5.5');
    expect(result.info?.blocked).toContain('https://192.168.1.1');
  });

  it('rejects invalid CIDR prefix values', async () => {
    // Test various invalid CIDR prefixes
    const config = {
      url_allow_list: ['10.0.0.0/33', '192.168.0.0/-1', '172.16.0.0/abc'],
      allowed_schemes: new Set(['https']),
      allow_subdomains: false,
      block_userinfo: true,
    };

    const text = 'Visit https://10.5.5.5 and https://192.168.1.1 and https://172.16.1.1';
    const result = await urls({}, text, config);

    // All should be blocked due to invalid CIDR configurations
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.blocked).toHaveLength(3);
  });
});

describe('competitors guardrail', () => {
  it('reuses keywords check and annotates guardrail name', () => {
    const result = competitorsCheck({}, 'We prefer Acme Corp over others.', {
      keywords: ['acme corp'],
    }) as GuardrailResult;

    expect(result.tripwireTriggered).toBe(true);
    expect(result.info?.guardrail_name).toBe('Competitors');
    expect(result.info?.matchedKeywords).toContain('Acme Corp');
  });
});

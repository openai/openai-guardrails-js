/**
 * Unit tests for the PII guardrail functionality.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _clearDeprecationWarnings, PIIConfig, PIIEntity, pii } from '../../../checks/pii';
import { normalizePiiSource } from '../../../utils/pii';

describe('pii guardrail', () => {
  it.each([30, 127, 128, 129, 512])(
    'preserves canonical ordering across %i marks and identifier boundaries',
    async (count) => {
      const tail = `a${'\u0315'.repeat(count)}\u0301`;
      const marks = `${tail}\u034f\u0315\u0301\uFF9E\uFE0F\u{1D165}\u0300`;
      expect(normalizePiiSource(marks)).toBe(marks.normalize('NFKC'));
      const config = PIIConfig.parse({ entities: [PIIEntity.US_SSN], block: true });
      const result = await pii({}, `123-45-6789${tail}`, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.checked_text).toBe(`<US_SSN>${tail}`);
    }
  );

  it('preserves long combining sequences and masks the following identifier at its source offsets', async () => {
    const marks = '\u0315'.repeat(8_000) + '\u0300'.repeat(8_000);
    const prefix = `A\u0301 👩‍💻 x${marks}\u200b `;
    const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], block: false });
    const result = await pii({}, `${prefix}test@exam\u2063ple.org!`, config);
    expect(result.info.checked_text).toBe(`${prefix}<EMAIL_ADDRESS>!`);
  });

  it('keeps defaults independent when a parsed config or result metadata is mutated', async () => {
    const first = PIIConfig.parse({});
    const second = PIIConfig.parse({});
    const defaults = [...second.entities];
    expect(first.entities).not.toBe(second.entities);

    first.entities.splice(0);
    expect(second.entities).toEqual(defaults);
    const result = await pii({}, 'Contact john@example.com', second);
    const checked = result.info.entity_types_checked as PIIEntity[];
    checked.splice(0);
    expect(PIIConfig.parse({}).entities).toEqual(defaults);
  });

  it('masks detected PII when block=false', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS, PIIEntity.US_SSN],
      block: false,
    });
    const text = 'Contact john@example.com SSN: 111-22-3333';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.EMAIL_ADDRESS).toEqual([
      'john@example.com',
    ]);
    expect((result.info?.detected_entities as Record<string, string[]>)?.US_SSN).toEqual([
      '111-22-3333',
    ]);
    expect(result.info?.checked_text).toBe('Contact <EMAIL_ADDRESS> SSN: <US_SSN>');
  });

  it('triggers tripwire when block=true', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.PHONE_NUMBER],
      block: true,
    });

    const result = await pii({}, 'Call me at (415) 123-4567', config);

    expect(result.tripwireTriggered).toBe(true);
    expect(
      (result.info?.detected_entities as Record<string, string[]>)?.PHONE_NUMBER?.[0]
    ).toContain('415');
    expect(result.info?.checked_text).toContain('<PHONE_NUMBER>');
  });

  it('throws on empty input', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
    });

    await expect(pii({}, '', config)).rejects.toThrow('Text cannot be empty or null');
  });

  describe.each([false, true])('Finnish identity codes with block=%s', (block) => {
    it.each(['+', '-', 'A'])('detects the supported century marker %s', async (marker) => {
      const config = PIIConfig.parse({
        entities: [PIIEntity.FI_PERSONAL_IDENTITY_CODE],
        block,
      });
      const identityCode = `010101${marker}0101`;
      const result = await pii({}, `ID: ${identityCode}`, config);

      expect(result.tripwireTriggered).toBe(block);
      expect(result.info?.detected_entities).toEqual({
        FI_PERSONAL_IDENTITY_CODE: [identityCode],
      });
      expect(result.info?.checked_text).toBe('ID: <FI_PERSONAL_IDENTITY_CODE>');
    });

    it.each([',', '.', '/', '0', '9', ':', ';', '<', '=', '>', '?', '@'])(
      'does not treat %s as a century marker',
      async (marker) => {
        const config = PIIConfig.parse({
          entities: [PIIEntity.FI_PERSONAL_IDENTITY_CODE],
          block,
        });
        const text = `ID: 010101${marker}0101`;
        const result = await pii({}, text, config);

        expect(result.tripwireTriggered).toBe(false);
        expect(result.info?.detected_entities).toEqual({});
        expect(result.info?.checked_text).toBe(text);
      }
    );
  });

  it('detects valid Korean Resident Registration Number (KR_RRN)', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.KR_RRN],
      block: false,
    });
    // Valid format: YYMMDD-GNNNNNN (900101 = Jan 1, 1990, gender digit 1)
    const text = 'Korean RRN: 900101-1234567';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toEqual([
      '900101-1234567',
    ]);
    expect(result.info?.checked_text).toBe('Korean RRN: <KR_RRN>');
  });

  it('detects multiple valid KR_RRN formats', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.KR_RRN],
      block: false,
    });
    // Testing different valid date ranges and gender digits (1-4)
    const text = 'RRNs: 850315-2345678, 001231-3456789, 750628-4123456';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toHaveLength(3);
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toContain(
      '850315-2345678'
    );
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toContain(
      '001231-3456789'
    );
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toContain(
      '750628-4123456'
    );
  });

  it('does not detect invalid KR_RRN patterns (false positives)', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.KR_RRN],
      block: false,
    });
    // Invalid patterns that should NOT be detected:
    // - Invalid month (13)
    // - Invalid day (00, 32)
    // - Invalid gender digit (0, 5, 9)
    // - Random tracking numbers
    const text =
      'Invalid: 901301-1234567, 900100-1234567, 900132-1234567, 900101-0234567, 900101-5234567, 123456-7890123';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.detected_entities).toEqual({});
    expect(result.info?.checked_text).toBe(text); // No masking should occur
  });

  it('triggers tripwire for KR_RRN when block=true', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.KR_RRN],
      block: true,
    });
    const text = 'Korean RRN: 900101-1234567';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(true);
    expect((result.info?.detected_entities as Record<string, string[]>)?.KR_RRN).toEqual([
      '900101-1234567',
    ]);
  });

  it('normalizes fullwidth characters for email detection', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
    });
    const text = 'Contact: test＠example.com';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.EMAIL_ADDRESS).toEqual([
      'test@example.com',
    ]);
    expect(result.info?.checked_text).toBe('Contact: <EMAIL_ADDRESS>');
  });

  it('detects phone numbers with zero-width spaces', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.PHONE_NUMBER],
      block: false,
    });
    const text = 'Call 212\u200B-555\u200B-1234';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.PHONE_NUMBER).toEqual([
      '212-555-1234',
    ]);
    expect(result.info?.checked_text).toBe('Call <PHONE_NUMBER>');
  });

  it('detects base64 encoded PII when enabled', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
      detect_encoded_pii: true,
    });
    const text = 'Base64 PII: am9obkBleGFtcGxlLmNvbQ==';

    const result = await pii({}, text, config);

    expect(result.tripwireTriggered).toBe(false);
    expect((result.info?.detected_entities as Record<string, string[]>)?.EMAIL_ADDRESS).toEqual([
      'am9obkBleGFtcGxlLmNvbQ==',
    ]);
    expect(result.info?.checked_text).toBe('Base64 PII: <EMAIL_ADDRESS_ENCODED>');
  });

  it('detects URL encoded PII when enabled', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
      detect_encoded_pii: true,
    });
    const text = 'Encoded %6a%61%6e%65%40securemail.net email';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.EMAIL_ADDRESS).toEqual([
      '%6a%61%6e%65%40securemail.net',
    ]);
    expect(result.info?.checked_text).toBe('Encoded <EMAIL_ADDRESS_ENCODED> email');
  });

  it('detects hex encoded PII when enabled', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
      detect_encoded_pii: true,
    });
    const text = 'Hex 6a6f686e406578616d706c652e636f6d string';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.EMAIL_ADDRESS).toEqual([
      '6a6f686e406578616d706c652e636f6d',
    ]);
    expect(result.info?.checked_text).toBe('Hex <EMAIL_ADDRESS_ENCODED> string');
  });

  it('does not detect encoded PII when detection is disabled', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block: false,
      detect_encoded_pii: false,
    });
    const text = 'Base64 PII: am9obkBleGFtcGxlLmNvbQ==';

    const result = await pii({}, text, config);

    expect(result.info?.detected_entities).toEqual({});
    expect(result.info?.checked_text).toBe(text);
  });

  describe.each([false, true])('URL escape boundaries with block=%s', (block) => {
    const config = PIIConfig.parse({ detect_encoded_pii: true, block });
    const ssn = '%31%32%33%2D%34%35%2D%36%37%38%39';
    const ip = '%31%39%32%2E%30%2E%32%2E%31';

    it.each([
      ['ssn_', ssn, '', PIIEntity.US_SSN],
      ['', ssn, '_end', PIIEntity.US_SSN],
      ['ssn_', ssn, '_end', PIIEntity.US_SSN],
      ['ssn_', '%31%32%33-45-6789', '', PIIEntity.US_SSN],
      ['', '123-45-%36%37%38%39', '_end', PIIEntity.US_SSN],
      ['ip_', ip, '_end', PIIEntity.IP_ADDRESS],
      ['tel_', '%32%31%32%2D%35%35%35%2D%31%32%33%34', '_end', PIIEntity.PHONE_NUMBER],
      [
        'card_',
        '%34%32%34%32%2D%34%32%34%32%2D%34%32%34%32%2D%34%32%34%32',
        '_end',
        PIIEntity.CREDIT_CARD,
      ],
      ['bic_', '%44%45%55%54%44%45%46%46', '_end', PIIEntity.BIC_SWIFT],
    ])('masks %s%s%s as %s without adjacent literals', async (prefix, escaped, suffix, entity) => {
      const result = await pii({}, `?ref=${prefix}${escaped}${suffix}&ok=1`, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(`?ref=${prefix}<${entity}_ENCODED>${suffix}&ok=1`);
      expect(result.info.detected_entities).toEqual({ [entity]: [escaped] });
    });

    it('keeps multiple escaped runs separate in one token', async () => {
      const result = await pii({}, `?ref=${ssn}_and_${ip}`, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('?ref=<US_SSN_ENCODED>_and_<IP_ADDRESS_ENCODED>');
      expect(result.info.detected_entities).toEqual({ US_SSN: [ssn], IP_ADDRESS: [ip] });
    });

    it.each([
      [`ssn_${ssn}+${ip}`, 'ssn_<US_SSN_ENCODED>+<IP_ADDRESS_ENCODED>'],
      [`${ssn}+ip_${ip}`, '<US_SSN_ENCODED>+ip_<IP_ADDRESS_ENCODED>'],
    ])('recovers an entity hidden by a label in %s', async (value, masked) => {
      const result = await pii({}, `?ref=${value}`, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(`?ref=${masked}`);
      expect(result.info.detected_entities).toEqual({ US_SSN: [ssn], IP_ADDRESS: [ip] });
    });

    it.each(['', '_end'])(
      'recovers both entities in a contiguous run with an encoded space and suffix %j',
      async (suffix) => {
        const run = `${ssn}%20${ip}`;
        const result = await pii({}, `?ref=ssn_${run}${suffix}`, config);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe(`?ref=ssn_<IP_ADDRESS_ENCODED>${suffix}`);
        expect(result.info.detected_entities).toEqual({ US_SSN: [run], IP_ADDRESS: [run] });
      }
    );

    it('retains the full mixed email when a run matches only its suffix', async () => {
      const value = `ssn_${ssn}+al%69%63%65%40example.org`;
      const result = await pii({}, `?ref=${value}`, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('?ref=<EMAIL_ADDRESS_ENCODED>');
      expect(result.info.detected_entities).toEqual({ US_SSN: [ssn], EMAIL_ADDRESS: [value] });
    });
  });

  describe.each([false, true])('email detection with block=%s', (block) => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      detect_encoded_pii: true,
      block,
    });

    it.each([
      'alice%40example.org',
      '%6a%69%6d%40example.org%FF',
      '%FFjim%40example.org',
      'alice@example%2Eorg',
      'al%69ce%40ex%61mple.org',
      'al%69%63%65%40example.org',
      'ali+%63%65%40example.org',
      'a+tag%40example.org',
    ])(
      'masks a mixed token in a query without changing the surrounding text: %s',
      async (encoded) => {
        const result = await pii({}, `?to=${encoded}&copy=none`, config);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe('?to=<EMAIL_ADDRESS_ENCODED>&copy=none');
        expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: [encoded] });
      }
    );

    it('handles plus signs in paths and form values', async () => {
      const text = 'https://example.invalid/u/alice+%40example.org?address=12+Oak%20St';
      const result = await pii({}, text, {
        ...config,
        entities: [PIIEntity.EMAIL_ADDRESS, PIIEntity.LOCATION],
      });
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(
        'https://example.invalid/u/<EMAIL_ADDRESS_ENCODED>?address=<LOCATION_ENCODED>'
      );
    });

    it('preserves punctuation outside a partial escape', async () => {
      const result = await pii({}, 'Write to alice%40example.org.', config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('Write to <EMAIL_ADDRESS_ENCODED>.');
    });

    it('keeps plain email priority while hiding the rest of an overlapping encoding', async () => {
      const result = await pii({}, 'To: alice@example.org%2Euk', config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('To: <EMAIL_ADDRESS>');
      expect(result.info.detected_entities).toEqual({
        EMAIL_ADDRESS: ['alice@example.org', 'alice@example.org%2Euk'],
      });
    });

    it.each(['\u00ad', '\u2063', '\u202e', '\ufe0f', '\u{e0100}'])(
      'ignores %j for matching and preserves unrelated Unicode',
      async (hidden) => {
        const prefix = '👩‍💻 ㄱㅏ ✈️ Ａ ﬀ e\u0301 ';
        const encoded = Buffer.from(`test${hidden}@example.org`).toString('base64');
        const result = await pii({}, `${prefix}ﬀoo${hidden}＠example.org; ${encoded} ✈️`, config);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe(
          `${prefix}<EMAIL_ADDRESS>; <EMAIL_ADDRESS_ENCODED> ✈️`
        );
        expect(result.info.detected_entities).toEqual({
          EMAIL_ADDRESS: ['ffoo@example.org', encoded],
        });
      }
    );

    it('keeps Base64 offsets after a long run of plus signs and detached padding', async () => {
      const prefix = `${'+'.repeat(13_335)}#===`;
      const encoded = Buffer.from('john@example.com').toString('base64');
      const folded = `${encoded.slice(0, -2)}\r\n==`;
      const result = await pii({}, `${prefix}${folded}=${encoded}`, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(
        `${prefix}<EMAIL_ADDRESS_ENCODED>=<EMAIL_ADDRESS_ENCODED>`
      );
      expect(result.info.detected_entities).toEqual({ EMAIL_ADDRESS: [folded, encoded] });
    });

    it.each([' ', '\t', '\r\n'])('masks Base64 folded with %j at any position', async (gap) => {
      for (const email of ['a@b.co', 'john@example.com', 'jim@example.org']) {
        const raw = Buffer.from(email).toString('base64');
        for (let i = 1; i < raw.length; i++) {
          const encoded = raw.slice(0, i) + gap + raw.slice(i);
          const result = await pii({}, `before\n${encoded}\nafter`, config);
          expect(result.tripwireTriggered).toBe(block);
          expect(result.info.checked_text).toBe('before\n<EMAIL_ADDRESS_ENCODED>\nafter');
        }
      }
    });

    it.each([
      ['data:text/plain;base64,', 'amlt\nQGV4\nYW1w\nbGUu\nb3Jn'],
      ['', 'amlt\r\nQGV4\r\nYW1wbGUub3Jn'],
    ])(
      'includes a word-like first fragment of a folded payload after %s',
      async (prefix, encoded) => {
        const result = await pii({}, prefix + encoded, config);
        expect(result.tripwireTriggered).toBe(block);
        expect(result.info.checked_text).toBe(`${prefix}<EMAIL_ADDRESS_ENCODED>`);
      }
    );

    it.each([
      ['Here is\n\n', 'YWxpY2VA\r\nZXhhbXBs\r\nZS5vcmc=', ''],
      ['See\n\n', 'YWxpY2VA\r\nZXhhbXBs\r\nZS5vcmc=', ''],
      ['data:text/plain;base64,', 'amlt\r\nQGV4\r\nYW1wbGUub3Jn', ' end'],
      ['See\n\n', 'amlt\r\nQGV4\r\nYW1wbGUub3Jn', ' end'],
      ['Here is a\n\n', 'amlt\r\nQGV4\r\nYW1wbGUub3Jn', ' end now'],
    ])('masks a folded payload between %j, %j and %j', async (prefix, encoded, suffix) => {
      const result = await pii({}, prefix + encoded + suffix, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(`${prefix}<EMAIL_ADDRESS_ENCODED>${suffix}`);
    });

    it.each([
      ['', 'aEB0\naC50\nbEF0'],
      ['data:text/plain;base64,', 'aEB0\naC50\nbEF0'],
      ['data:text/plain;BASE64,', 'aEB0aC50bEF0aEF0aEF0aEF0'],
      ['base64,', Buffer.from('john@example.org').toString('hex')],
    ])('checks ambiguous encoded text after %j: %s', async (prefix, encoded) => {
      const result = await pii({}, prefix + encoded, config);
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(`${prefix}<EMAIL_ADDRESS_ENCODED>`);
    });

    it('masks a multiline data URL without its prefix or following text', async () => {
      const result = await pii(
        {},
        'Word: data:text/plain;base64,YWxpY2VA\r\nZXhhbXBs\r\nZS5vcmc= end',
        config
      );
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(
        'Word: data:text/plain;base64,<EMAIL_ADDRESS_ENCODED> end'
      );
    });

    it('preserves email boundaries, query syntax and long near misses', async () => {
      const prefix = 'a.'.repeat(30_000);
      const invalid = `${prefix} ${prefix}@${prefix}9 `;
      const result = await pii({}, `${invalid}?to=+a@b.co&copy=x@y.net`, {
        ...config,
        detect_encoded_pii: false,
      });
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe(`${invalid}?to=<EMAIL_ADDRESS>&copy=<EMAIL_ADDRESS>`);
    });

    it('keeps repeated and overlapping masking deterministic', async () => {
      const result = await pii({}, 'a@b.co 111223333 '.repeat(5_000), {
        ...config,
        detect_encoded_pii: false,
        entities: [
          PIIEntity.EMAIL_ADDRESS,
          PIIEntity.US_SSN,
          PIIEntity.US_BANK_NUMBER,
          PIIEntity.AU_TFN,
        ],
      });
      expect(result.tripwireTriggered).toBe(block);
      expect(result.info.checked_text).toBe('<EMAIL_ADDRESS> <US_SSN> '.repeat(5_000));
    });
  });

  it.each([
    '%FF%FF%FF %4G%',
    'YWxpY2VA:ZXhhbXBsZS5vcmc=',
    'It is a long story to go '.repeat(1_000),
    'I am OK '.repeat(3_000),
    'HTTP POST '.repeat(2_000),
  ])('leaves malformed encodings and ordinary prose alone', async (text) => {
    const result = await pii(
      {},
      text,
      PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.checked_text).toBe(text);
    expect(result.info.detected_entities).toEqual({});
  });

  it('detects CVV codes in free text', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.CVV],
      block: false,
    });
    const text = 'Credit card CVC 274 exp 12/28';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.CVV).toEqual(['274']);
    expect(result.info?.checked_text).toBe('Credit card CVC <CVV> exp 12/28');
  });

  it('detects CVV codes with equals syntax', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.CVV],
      block: false,
    });
    const text = 'cvv=533';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.CVV).toEqual(['533']);
    expect(result.info?.checked_text).toBe('cvv=<CVV>');
  });

  it('detects BIC/SWIFT codes with explicit prefixes', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.BIC_SWIFT],
      block: false,
    });
    const text = 'Transfer to BIC DEUTDEFF500 tomorrow.';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.BIC_SWIFT).toEqual([
      'DEUTDEFF500',
    ]);
    expect(result.info?.checked_text).toBe('Transfer to BIC <BIC_SWIFT> tomorrow.');
  });

  it('detects BIC/SWIFT codes from known bank prefixes', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.BIC_SWIFT],
      block: false,
    });
    const text = 'Send funds to CHASUS33 by Friday.';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.BIC_SWIFT).toEqual([
      'CHASUS33',
    ]);
    expect(result.info?.checked_text).toBe('Send funds to <BIC_SWIFT> by Friday.');
  });

  it('does not flag common words as BIC/SWIFT codes', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.BIC_SWIFT],
      block: false,
    });
    const texts = [
      'The CUSTOMER ordered a product.',
      'We will REGISTER your account.',
      'Please CONSIDER this option.',
      'The DOCUMENT is ready.',
      'This is ABSTRACT art.',
    ];

    for (const text of texts) {
      const result = await pii({}, text, config);
      expect(
        (result.info?.detected_entities as Record<string, string[]>)?.BIC_SWIFT
      ).toBeUndefined();
      expect(result.info?.pii_detected).toBe(false);
    }
  });

  it('detects precise street addresses as location', async () => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.LOCATION],
      block: false,
    });
    const text = 'Ship to 782 Maple Ridge Ave, Austin, TX for delivery.';

    const result = await pii({}, text, config);

    expect((result.info?.detected_entities as Record<string, string[]>)?.LOCATION).toContain(
      '782 Maple Ridge Ave, Austin, TX'
    );
    expect(result.info?.checked_text).toBe('Ship to <LOCATION> for delivery.');
  });

  describe.each([false, true])('LOCATION matching with block=%s', (block) => {
    it.each([
      ['Ship to 12 Oak St.', 'Ship to <LOCATION>.'],
      ['At 45 7th Avenue!', 'At <LOCATION>!'],
      ['12 Oak St and 34 Pine Rd', '<LOCATION>'],
      ['12 Oak St; 34 Pine Rd', '<LOCATION>; <LOCATION>'],
      ['12 Oak, Small Town, TX.', '<LOCATION>.'],
      ['12 Oak,   Small Town  , TX.', '<LOCATION>.'],
      ['12 Oak, , TX.', '<LOCATION>.'],
      ['12 Oak, Town, TX; 34 Pine, City, CA', '<LOCATION>; <LOCATION>'],
      ['12 Oak, Town, TX 34 Pine, City, CA', '<LOCATION> <LOCATION>'],
      ['_12 Oak St; 34 Pine Rd', '_12 Oak St; <LOCATION>'],
      ['１２ Oak St', '<LOCATION>'],
    ])('preserves replacement spans for %s', async (text, expected) => {
      const result = await pii(
        {},
        text,
        PIIConfig.parse({ entities: [PIIEntity.LOCATION], block })
      );

      expect(result.tripwireTriggered).toBe(block);
      expect(result.info?.checked_text).toBe(expected);
      expect(result.info?.pii_detected).toBe(true);
    });

    it.each([
      '12 apples and 34 pears',
      '1234567 Oak St',
      '_12 Oak St',
      '12 Oak Street_extra',
      '12 Oak, Town, Texas',
      '12 Oak, Town',
      '12 Oak,, TX',
      '12 Oak, 7 Town, TX',
    ])('leaves non-address text intact: %s', async (text) => {
      const result = await pii(
        {},
        text,
        PIIConfig.parse({ entities: [PIIEntity.LOCATION], block })
      );

      expect(result.tripwireTriggered).toBe(false);
      expect(result.info?.checked_text).toBe(text);
      expect(result.info?.detected_entities).toEqual({});
    });

    it('applies LOCATION matching to decoded text', async () => {
      const encoded = Buffer.from('782 Maple Ridge Ave').toString('base64');
      const result = await pii(
        {},
        `Address: ${encoded}`,
        PIIConfig.parse({ entities: [PIIEntity.LOCATION], block, detect_encoded_pii: true })
      );

      expect(result.tripwireTriggered).toBe(block);
      expect(result.info?.checked_text).toBe('Address: <LOCATION_ENCODED>');
    });
  });

  describe('NRP and PERSON deprecation (Issue #47)', () => {
    beforeEach(() => {
      // Clear deprecation warnings before each test to ensure clean state
      _clearDeprecationWarnings();
    });

    afterEach(() => {
      // Restore all mocks to prevent leaking between tests
      vi.restoreAllMocks();
    });

    it('excludes NRP and PERSON from default entities', () => {
      const config = PIIConfig.parse({});

      expect(config.entities).not.toContain(PIIEntity.NRP);
      expect(config.entities).not.toContain(PIIEntity.PERSON);
    });

    it('does not mask common two-word phrases when using defaults', async () => {
      const config = PIIConfig.parse({
        block: false,
      });
      const text = 'crea un nuevo cliente con email test@gmail.com';

      const result = await pii({}, text, config);

      // Should only mask the email, not "crea un" or "nuevo cliente"
      expect(result.info?.checked_text).toBe('crea un nuevo cliente con email <EMAIL_ADDRESS>');
      expect((result.info?.detected_entities as Record<string, string[]>)?.NRP).toBeUndefined();
    });

    it('does not mask capitalized phrases when using defaults', async () => {
      const config = PIIConfig.parse({
        block: false,
      });
      const text = 'Welcome to New York, The User can access the system.';

      const result = await pii({}, text, config);

      // Should not mask "New York" or "The User"
      expect(result.info?.checked_text).toBe(
        'Welcome to New York, The User can access the system.'
      );
      expect((result.info?.detected_entities as Record<string, string[]>)?.PERSON).toBeUndefined();
    });

    it('still detects NRP when explicitly configured', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = PIIConfig.parse({
        entities: [PIIEntity.NRP],
        block: false,
      });
      const text = 'hello world';

      const result = await pii({}, text, config);

      expect((result.info?.detected_entities as Record<string, string[]>)?.NRP).toEqual([
        'hello world',
      ]);
      expect(result.info?.checked_text).toBe('<NRP>');

      consoleWarnSpy.mockRestore();
    });

    it('still detects PERSON when explicitly configured', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = PIIConfig.parse({
        entities: [PIIEntity.PERSON],
        block: false,
      });
      const text = 'John Smith lives in New York';

      const result = await pii({}, text, config);

      expect((result.info?.detected_entities as Record<string, string[]>)?.PERSON).toContain(
        'John Smith'
      );
      expect((result.info?.detected_entities as Record<string, string[]>)?.PERSON).toContain(
        'New York'
      );

      consoleWarnSpy.mockRestore();
    });

    it('shows deprecation warning for NRP', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = PIIConfig.parse({
        entities: [PIIEntity.NRP],
        block: false,
      });

      await pii({}, 'test data', config);

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('DEPRECATION: PIIEntity.NRP')
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('more robust implementation')
      );

      consoleWarnSpy.mockRestore();
    });

    it('shows deprecation warning for PERSON', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = PIIConfig.parse({
        entities: [PIIEntity.PERSON],
        block: false,
      });

      await pii({}, 'test data', config);

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('DEPRECATION: PIIEntity.PERSON')
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('more robust implementation')
      );

      consoleWarnSpy.mockRestore();
    });

    it('only shows deprecation warning once per entity', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const config = PIIConfig.parse({
        entities: [PIIEntity.NRP, PIIEntity.PERSON],
        block: false,
      });

      await pii({}, 'test data', config);
      await pii({}, 'more test data', config);
      await pii({}, 'even more data', config);

      // Should only be called once for each entity (2 total)
      expect(consoleWarnSpy).toHaveBeenCalledTimes(2);

      consoleWarnSpy.mockRestore();
    });
  });
});

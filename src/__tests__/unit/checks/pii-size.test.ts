import assert from 'node:assert/strict';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIIConfig, PIIEntity, pii } from '../../../checks/pii';

const fixtures = [
  { encoding: 'Base64', encode: (size: number) => Buffer.alloc(size, 'x').toString('base64') },
  { encoding: 'Hex', encode: (size: number) => '78'.repeat(size) },
  { encoding: 'URL', encode: (size: number) => '%78'.repeat(size) },
  { encoding: 'URL', encode: (size: number) => `prefix%C3%A9${'x'.repeat(size - 8)}` },
];

afterEach(() => vi.restoreAllMocks());

describe.each(fixtures)('$encoding analysis size limit', ({ encoding, encode }) => {
  it.each([false, true])('checks size before decoding and blocks with block=%s', async (block) => {
    const text = encode(10_001);
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      block,
      detect_encoded_pii: true,
    });
    const decode =
      encoding === 'URL' ? vi.spyOn(globalThis, 'URLSearchParams') : vi.spyOn(Buffer, 'from');
    const result = await pii({}, `john@example.com ${text}`, config);

    expect(decode).not.toHaveBeenCalled();
    expect(result.tripwireTriggered).toBe(true);
    expect(result.executionFailed).not.toBe(true);
    expect(result.info).toMatchObject({
      detected_entities: { EMAIL_ADDRESS: ['john@example.com'] },
      checked_text: `<EMAIL_ADDRESS> ${text}`,
      pii_detected: true,
      block_mode: block,
      encoded_analysis_incomplete: true,
      error: `${encoding} decoded content too large (10001 bytes). Maximum allowed is 10KB.`,
    });
  });

  it('blocks incomplete analysis even without plaintext PII', async () => {
    const result = await pii(
      {},
      encode(10_001),
      PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
      })
    );
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info).toMatchObject({
      detected_entities: {},
      pii_detected: false,
      encoded_analysis_incomplete: true,
    });
  });

  it.each([9_999, 10_000])('accepts %s decoded bytes', async (size) => {
    const text = encode(size);
    const result = await pii(
      {},
      `john@example.com ${text}`,
      PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
      })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.checked_text).toBe(`<EMAIL_ADDRESS> ${text}`);
    expect(result.info).not.toHaveProperty('encoded_analysis_incomplete');
  });

  it('preserves default disabled encoded detection and plaintext masking', async () => {
    const text = encode(10_001);
    const result = await pii(
      {},
      `john@example.com ${text}`,
      PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS] })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info?.checked_text).toBe(`<EMAIL_ADDRESS> ${text}`);
    expect(result.info).not.toHaveProperty('encoded_analysis_incomplete');
  });
});

it.each([9_999, 10_000, 10_001])(
  'counts folded Base64 without whitespace at %s bytes',
  async (size) => {
    const encoded = Buffer.alloc(size, 'x').toString('base64');
    const folded = `${encoded.slice(0, 5)}${' \t\r\n'.repeat(5_000)}${encoded.slice(5)}`;
    const decode = vi.spyOn(Buffer, 'from');
    const result = await pii(
      {},
      folded,
      PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
      })
    );

    if (size > 10_000) {
      expect(decode).not.toHaveBeenCalled();
      expect(result.info.encoded_analysis_incomplete).toBe(true);
    } else {
      expect(decode).toHaveBeenCalledWith(encoded, 'base64');
      expect(result.info).not.toHaveProperty('encoded_analysis_incomplete');
    }
    expect(result.tripwireTriggered).toBe(size > 10_000);
  }
);

it.each([1, 2])(
  'counts a word-like Base64 prefix with %i folds toward the size limit',
  async (folds) => {
    const encoded = Buffer.from(`jim${'x'.repeat(9_998)}`).toString('base64');
    const result = await pii(
      {},
      [
        encoded.slice(0, 4),
        ...(folds === 2 ? [encoded.slice(4, 8)] : []),
        encoded.slice(4 * folds),
      ].join('\r\n'),
      PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
      })
    );
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.encoded_analysis_incomplete).toBe(true);
    expect(result.info.error).toContain('10001 bytes');
  }
);

it.each(['Here', 'NOTE'])(
  'excludes invalid prefix %s before Base64 at the limit',
  async (prefix) => {
    const encoded = Buffer.alloc(10_000, 'x').toString('base64');
    const text = `${prefix} ${encoded}`;
    const result = await pii(
      {},
      text,
      PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
      })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.checked_text).toBe(text);
  }
);

it.each(['next', 'here'])(
  'does not count trailing prose (%s) as more Base64 input',
  async (word) => {
    const text = `${Buffer.alloc(9_999, 'x').toString('base64')} ${word}`;
    const result = await pii(
      {},
      text,
      PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
    );
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.checked_text).toBe(text);
    expect(result.info).not.toHaveProperty('encoded_analysis_incomplete');
  }
);

it.each([false, true])(
  'counts literal periods in explicit query values with block=%s',
  async (block) => {
    const config = PIIConfig.parse({ detect_encoded_pii: true, block });
    const atLimit = `?q=${'%78'.repeat(9_999)}.&ok=1`;
    const allowed = await pii({}, atLimit, config);
    expect(allowed.tripwireTriggered).toBe(false);
    expect(allowed.info.checked_text).toBe(atLimit);

    const decode = vi.spyOn(globalThis, 'URLSearchParams');
    for (const text of [`?q=${'%78'.repeat(10_000)}.&ok=1`, `?ok=1&q=${'%78'.repeat(9_999)}..`]) {
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.encoded_analysis_incomplete).toBe(true);
      expect(result.info.error).toContain('URL decoded content too large (10001 bytes)');
    }
    expect(decode).not.toHaveBeenCalled();
  }
);

it.each([false, true])(
  'counts periods and unescaped literals in URL paths, keys and values with block=%s',
  async (block) => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      detect_encoded_pii: true,
      block,
    });
    function examples(bytes: number) {
      const path = `https://example.invalid/path/${'%78'.repeat(bytes - 1)}.`;
      const key = `${'@'.repeat(bytes - 1)}.`;
      const form = new URLSearchParams([[key, '1']]).toString();
      const value = (separator: string) =>
        `${'@'.repeat(5_000)}${separator}${'@'.repeat(bytes - 5_001)}`;
      const urlWith = (field: 'pathname' | 'search' | 'hash', separator: string) => {
        const url = new URL('https://example.invalid/');
        const prefix = field === 'search' ? '?q=' : '';
        url[field] = prefix + ' '.repeat(5_000) + separator + ' '.repeat(bytes - 5_001);
        return url.href;
      };
      return [
        `?${form}`,
        form,
        `first=1&${form}`,
        new URLSearchParams([[value('*'), '1']]).toString(),
        new URLSearchParams({ q: key }).toString(),
        encodeURIComponent(`@@@${'.'.repeat(bytes - 3)}`),
        path,
        `<${path}>`,
        `${path}/rest`,
        `${path}?key=ok`,
        `${path}#fragment`,
        ...Array.from(':$,;&=^%', (separator) => urlWith('pathname', separator)),
        ...Array.from(':/=^%', (separator) => urlWith('search', separator)),
        ...Array.from('?#&=/^%', (separator) => urlWith('hash', separator)),
        ...Array.from("!~*'()", (separator) =>
          encodeURIComponent('x'.repeat(5_000) + separator + '@'.repeat(bytes - 5_001))
        ),
        ...Array.from("!~*'()", (separator) => `?q=${encodeURIComponent(value(separator))}&ok=1`),
        `?${new URLSearchParams({ q: value('*') })}`,
      ];
    }

    for (const text of examples(10_000)) {
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(false);
      expect(result.info.checked_text).toBe(text);
    }
    const oversized = examples(10_001);
    const decode = vi.spyOn(globalThis, 'URLSearchParams');
    for (const text of oversized) {
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.encoded_analysis_incomplete).toBe(true);
      expect(result.info.error).toContain('URL decoded content too large (10001 bytes)');
    }
    expect(decode).not.toHaveBeenCalled();
  }
);

it.each([false, true])(
  'counts data URI payloads separately from metadata with block=%s',
  async (block) => {
    const config = PIIConfig.parse({
      entities: [PIIEntity.EMAIL_ADDRESS],
      detect_encoded_pii: true,
      block,
    });
    const headers = [
      'data:,',
      'data:text/plain,',
      'data:text/plain;charset=utf-8,',
      'DATA:;charset=UTF-8,',
    ];
    const limit = '%78'.repeat(10_000);
    for (const header of headers) {
      const allowed = await pii({}, header + limit, config);
      expect(allowed.tripwireTriggered).toBe(false);
      expect(allowed.info.checked_text).toBe(header + limit);
      const email = await pii({}, `${header}alice%40example.org`, config);
      expect(email.info.checked_text).toBe(`${header}<EMAIL_ADDRESS_ENCODED>`);
    }

    const decode = vi.spyOn(globalThis, 'URLSearchParams');
    for (const header of headers) {
      const result = await pii({}, `${header}${limit}%78`, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.encoded_analysis_incomplete).toBe(true);
      expect(result.info.error).toContain('URL decoded content too large (10001 bytes)');
    }
    expect(decode).not.toHaveBeenCalled();
  }
);

it('counts URL segments, query fields and standalone tokens separately', async () => {
  const piece = '%20'.repeat(6_000);
  const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true });
  for (const text of [
    `https://example.invalid/${piece}/${piece}?q=${piece}&ok=${piece}`,
    `/${piece}/${piece}`,
    `?q=/path/${piece}&ok=${piece}`,
    `${piece},${piece}`,
  ]) {
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.checked_text).toBe(text);
  }
});

it('preserves URL component separators between independent encoded matches', async () => {
  const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true });
  const text = '?q=alice%40example.org~bob%40example.org*test%40example.org';
  const result = await pii({}, text, config);
  expect(result.info.checked_text).toBe(
    '?q=<EMAIL_ADDRESS_ENCODED>~<EMAIL_ADDRESS_ENCODED>*<EMAIL_ADDRESS_ENCODED>'
  );
  expect(result.info.detected_entities).toEqual({
    EMAIL_ADDRESS: ['alice%40example.org', 'bob%40example.org', 'test%40example.org'],
  });
});

it('counts only independent URL candidates before sentence punctuation', async () => {
  const text = `${'%78'.repeat(10_000)}. (${'%78'.repeat(10_000)})!`;
  const result = await pii(
    {},
    text,
    PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
  );
  expect(result.tripwireTriggered).toBe(false);
  expect(result.info.checked_text).toBe(text);
  expect(result.info).not.toHaveProperty('encoded_analysis_incomplete');
});

it.each(['Here is\n\n', 'See\n\n'])('checks wrapped Base64 after %j', async (prefix) => {
  const encoded = Buffer.alloc(10_001, 'x').toString('base64');
  const text = prefix + encoded.match(/.{1,76}/g)?.join('\r\n');
  const result = await pii(
    {},
    text,
    PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
  );
  expect(result.tripwireTriggered).toBe(true);
  expect(result.info.encoded_analysis_incomplete).toBe(true);
  expect(result.info.error).toContain('10001 bytes');
});

it('checks an unpadded folded payload before trailing prose', async () => {
  const encoded = Buffer.alloc(10_002, 'x').toString('base64');
  const text = `${encoded.slice(0, 4)}\r\n${encoded.slice(4, 8)}\r\n${encoded.slice(8)} end`;
  const result = await pii(
    {},
    text,
    PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
  );
  expect(result.tripwireTriggered).toBe(true);
  expect(result.info.error).toContain('10002 bytes');
});

it.each([
  ['', '\n'],
  ['data:text/plain;base64,', '\n'],
  ['data:text/plain;base64,', ''],
])('counts Base64 made of hex digits after %j with separator %j', async (prefix, separator) => {
  const text = prefix + Array.from({ length: 3_334 }, () => 'aEF0').join(separator);
  const result = await pii(
    {},
    text,
    PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
  );
  expect(result.tripwireTriggered).toBe(true);
  expect(result.info.encoded_analysis_incomplete).toBe(true);
  expect(result.info.error).toContain('10002 bytes');
});

it('keeps the hex size check when a Base64 label is misleading', async () => {
  const text = `base64,${'78'.repeat(10_001)}`;
  const result = await pii(
    {},
    text,
    PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true })
  );
  expect(result.tripwireTriggered).toBe(true);
  expect(result.info.error).toContain('Hex decoded content too large (10001 bytes)');
});

describe('explicit Base64 size checks', () => {
  const config = PIIConfig.parse({ entities: [PIIEntity.EMAIL_ADDRESS], detect_encoded_pii: true });
  const prefix = 'data:application/octet-stream;base64,';

  it.each([10_001, 10_002])('rejects %i binary bytes folded near the end', async (size) => {
    const encoded = Buffer.alloc(size, 255).toString('base64');
    for (const tail of [1, 2, 3]) {
      const text = `${prefix}${encoded.slice(0, -tail)}\r\n${encoded.slice(-tail)}`;
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.encoded_analysis_incomplete).toBe(true);
      expect(result.info.error).toContain(`${size} bytes`);
    }
  });

  it('checks labeled binary size before rejecting invalid UTF-8', async () => {
    const bytes = Buffer.alloc(10_001, 'x');
    bytes[10_000] = 255;
    const encoded = bytes.toString('base64');
    const result = await pii({}, `${prefix}${encoded.slice(0, 2)}\r\n${encoded.slice(2)}`, config);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.error).toContain('10001 bytes');
  });

  it('counts word-like fragments inside a labeled binary payload', async () => {
    const text = prefix + Array.from({ length: 3334 }, () => 'xxxx').join(' ');
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.error).toContain('10002 bytes');
  });

  it.each([false, true])('counts a mixed-case final quartet with block=%s', async (block) => {
    const bytes = Buffer.alloc(10_002, 'x');
    bytes.set([95, 21, 241], 9_999);
    const text =
      prefix +
      bytes
        .toString('base64')
        .match(/.{1,12}/g)
        ?.join(' ');
    const result = await pii({}, text, { ...config, block });
    expect(result.tripwireTriggered).toBe(true);
    expect(result.info.encoded_analysis_incomplete).toBe(true);
    expect(result.info.error).toContain('10002 bytes');
  });

  it.each([false, true])(
    'keeps a final word in an explicit binary payload with block=%s',
    async (block) => {
      const bytes = Buffer.alloc(10_002, 'x');
      bytes.write('xxxx', 9_999, 'base64');
      const encoded = bytes.toString('base64');
      const fragments = encoded.match(/.{4}/g);
      assert(fragments);
      for (const folded of [
        fragments.join(' '),
        fragments.join('\t'),
        `${encoded.slice(0, -4)} xxxx`,
      ]) {
        const result = await pii({}, prefix + folded, { ...config, block });
        expect(result.tripwireTriggered).toBe(true);
        expect(result.info.encoded_analysis_incomplete).toBe(true);
        expect(result.info.error).toContain('10002 bytes');
      }
    }
  );

  it('keeps trailing prose outside a labeled text payload', async () => {
    const text = `data:text/plain;base64,${Buffer.alloc(9999, 'x').toString('base64')} next`;
    const result = await pii({}, text, config);
    expect(result.tripwireTriggered).toBe(false);
    expect(result.info.checked_text).toBe(text);
  });
});

describe.each([false, true])('unlabeled Base64 with block=%s', (block) => {
  it.each([10_000, 10_001, 10_002])(
    'counts regular binary folds at %i bytes even when fragments resemble words',
    async (size) => {
      const bytes = Buffer.alloc(size, 0xaa);
      bytes.write(' alice@example.org ', 100);
      const config = PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
        block,
      });
      const encoded = bytes.toString('base64');
      for (const [width, gap] of [
        [4, ' '],
        [8, '\t'],
        [32, '\r\n'],
        [64, '\r\n'],
      ] as const) {
        const pieces = encoded.match(new RegExp(`.{1,${width}}`, 'g'));
        assert(pieces);
        const result = await pii({}, pieces.join(gap), config);
        expect(result.tripwireTriggered).toBe(size > 10_000);
        if (size > 10_000) {
          expect(result.info.encoded_analysis_incomplete).toBe(true);
          expect(result.info.error).toContain(`${size} bytes`);
        }
      }
    }
  );

  it.each([' ', '\t'])(
    'counts interior words between binary quartets folded with %j',
    async (gap) => {
      const bytes = Buffer.alloc(10_001, 255);
      bytes.write(' alice@example.org ', 100);
      bytes.write('xxxx', 4_998, 'base64');
      const text = bytes.toString('base64').match(/.{4}/g)?.join(gap);
      assert(text);
      const config = PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
        block,
      });
      const result = await pii({}, text, config);
      expect(result.tripwireTriggered).toBe(true);
      expect(result.info.encoded_analysis_incomplete).toBe(true);
      expect(result.info.error).toContain('10001 bytes');
    }
  );

  it.each([10_001, 10_002])(
    'blocks %i binary bytes before probing UTF-8 at incomplete quartets',
    async (size) => {
      const config = PIIConfig.parse({
        entities: [PIIEntity.EMAIL_ADDRESS],
        detect_encoded_pii: true,
        block,
      });
      for (const invalid of [0, size - 1]) {
        const bytes = Buffer.alloc(size, 'x');
        bytes.write(' alice@example.org ', 100);
        bytes[invalid] = 255;
        const raw = bytes.toString('base64');
        const decode = vi.spyOn(Buffer, 'from');
        for (const [start, end] of [
          [2, raw.length],
          [raw.length - 3, raw.length],
          [raw.length - 2, raw.length],
          [raw.length - 1, raw.length],
          [1, 2],
          [6_601, 6_602],
        ]) {
          const text = [raw.slice(0, start), raw.slice(start, end), raw.slice(end)]
            .filter(Boolean)
            .join('\r\n');
          const result = await pii({}, text, config);
          expect(result.tripwireTriggered).toBe(true);
          expect(result.info.encoded_analysis_incomplete).toBe(true);
          expect(result.info.error).toContain(`${size} bytes`);
        }
        expect(decode).not.toHaveBeenCalled();
        decode.mockRestore();
      }
    }
  );
});

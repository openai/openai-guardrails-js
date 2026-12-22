/**
 * PII detection guardrail for sensitive text content.
 *
 * This module implements a guardrail for detecting Personally Identifiable
 * Information (PII) in text using regex patterns. It defines the config
 * schema for entity selection, output/result structures, and the async guardrail
 * check_fn for runtime enforcement.
 *
 * The guardrail supports two modes of operation:
 * - **Masking mode** (block=false, default): Automatically masks PII with placeholder tokens without blocking
 * - **Blocking mode** (block=true): Triggers tripwire when PII is detected, blocking the request
 * - With encoded detection enabled, exceeding its decoded-size limit triggers a tripwire
 *   in either mode because the encoded content could not be fully inspected.
 *
 * **IMPORTANT: PII masking is only supported in the pre-flight stage.**
 * - Use `block=false` (masking mode) in pre-flight to automatically mask PII from user input
 * - Use `block=true` (blocking mode) in output stage to prevent PII exposure in LLM responses
 * - Masking in output stage is not supported and will not work as expected
 *
 * When used in pre-flight stage with masking mode, the masked text is automatically
 * passed to the LLM instead of the original text containing PII.
 *
 * Classes:
 *     PIIEntity: Enum of supported PII entity types across global regions.
 *     PIIConfig: Configuration model specifying what entities to detect and behavior mode.
 *     PiiDetectionResult: Internal container for mapping entity types to findings.
 *
 * Functions:
 *     pii: Async guardrail check_fn for PII detection.
 *
 * Configuration Parameters:
 *     `entities` (list[PIIEntity]): List of PII entity types to detect.
 *     `block` (boolean): If true, triggers tripwire when PII is detected (blocking behavior).
 *                       If false, only masks PII without blocking (masking behavior, default).
 *                       **Note: Masking only works in pre-flight stage. Use block=true for output stage.**
 *
 *     Supported entities include:
 *
 *     - "US_SSN": US Social Security Numbers
 *     - "PHONE_NUMBER": Phone numbers in various formats
 *     - "EMAIL_ADDRESS": Email addresses
 *     - "CREDIT_CARD": Credit card numbers
 *     - "US_BANK_ACCOUNT": US bank account numbers
 *     - And many more.
 *
 * Example:
 * ```typescript
 *     // Masking mode (default) - USE ONLY IN PRE-FLIGHT STAGE
 *     const maskingConfig = { entities: [PIIEntity.US_SSN, PIIEntity.EMAIL_ADDRESS], block: false };
 *     const result1 = await pii(null, "Contact me at john@example.com, SSN: 111-22-3333", maskingConfig);
 *     result1.tripwireTriggered // false
 *     result1.info.checked_text // "Contact me at <EMAIL_ADDRESS>, SSN: <US_SSN>"
 *
 *     // Blocking mode - USE IN OUTPUT STAGE TO PREVENT PII EXPOSURE
 *     const blockingConfig = { entities: [PIIEntity.US_SSN, PIIEntity.EMAIL_ADDRESS], block: true };
 *     const result2 = await pii(null, "Contact me at john@example.com, SSN: 111-22-3333", blockingConfig);
 *     result2.tripwireTriggered // true
 * ```
 */

import { z } from 'zod';
import { defaultSpecRegistry } from '../registry';
import type { CheckFn, GuardrailResult } from '../types';
import {
  canSplitMask,
  foldedPii,
  isolatedLabelMatcher,
  maskPii,
  normalizePii,
  normalizePiiSource,
  type PiiCoverage,
  type ReplacementSpan,
  repeatedPiiLiterals,
} from '../utils/pii';

const HEX_PATTERN = /\b[0-9a-fA-F]{24,}\b/g;
const MAX_DECODED_BYTES = 10_000;
const BASE64_ALPHABET = new Uint8Array(128);
for (const character of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/') {
  BASE64_ALPHABET[character.charCodeAt(0)] = 1;
}

/**
 * Supported PII entity types for detection.
 *
 * Includes global and region-specific types (US, UK, Spain, Italy, etc.).
 * These map to regex patterns for detection.
 */
export enum PIIEntity {
  // Global
  CREDIT_CARD = 'CREDIT_CARD',
  CRYPTO = 'CRYPTO',
  DATE_TIME = 'DATE_TIME',
  EMAIL_ADDRESS = 'EMAIL_ADDRESS',
  IBAN_CODE = 'IBAN_CODE',
  IP_ADDRESS = 'IP_ADDRESS',
  NRP = 'NRP',
  LOCATION = 'LOCATION',
  PERSON = 'PERSON',
  PHONE_NUMBER = 'PHONE_NUMBER',
  MEDICAL_LICENSE = 'MEDICAL_LICENSE',
  URL = 'URL',

  // Custom recognizers
  CVV = 'CVV',
  BIC_SWIFT = 'BIC_SWIFT',

  // USA
  US_BANK_NUMBER = 'US_BANK_NUMBER',
  US_DRIVER_LICENSE = 'US_DRIVER_LICENSE',
  US_ITIN = 'US_ITIN',
  US_PASSPORT = 'US_PASSPORT',
  US_SSN = 'US_SSN',

  // UK
  UK_NHS = 'UK_NHS',
  UK_NINO = 'UK_NINO',

  // Spain
  ES_NIF = 'ES_NIF',
  ES_NIE = 'ES_NIE',

  // Italy
  IT_FISCAL_CODE = 'IT_FISCAL_CODE',
  IT_DRIVER_LICENSE = 'IT_DRIVER_LICENSE',
  IT_VAT_CODE = 'IT_VAT_CODE',
  IT_PASSPORT = 'IT_PASSPORT',
  IT_IDENTITY_CARD = 'IT_IDENTITY_CARD',

  // Poland
  PL_PESEL = 'PL_PESEL',

  // Singapore
  SG_NRIC_FIN = 'SG_NRIC_FIN',
  SG_UEN = 'SG_UEN',

  // Australia
  AU_ABN = 'AU_ABN',
  AU_ACN = 'AU_ACN',
  AU_TFN = 'AU_TFN',
  AU_MEDICARE = 'AU_MEDICARE',

  // India
  IN_PAN = 'IN_PAN',
  IN_AADHAAR = 'IN_AADHAAR',
  IN_VEHICLE_REGISTRATION = 'IN_VEHICLE_REGISTRATION',
  IN_VOTER = 'IN_VOTER',
  IN_PASSPORT = 'IN_PASSPORT',

  // Finland
  FI_PERSONAL_IDENTITY_CODE = 'FI_PERSONAL_IDENTITY_CODE',

  // Korea
  KR_RRN = 'KR_RRN',
}

/**
 * Configuration schema for PII detection.
 *
 * Used to control which entity types are checked and the behavior mode.
 */
/**
 * Default PII entities to check.
 *
 * **IMPORTANT:** NRP and PERSON are excluded from defaults due to high false positive rates.
 * These patterns match overly broad text patterns:
 * - NRP: Matches any two consecutive words (e.g., "nuevo cliente", "crea un")
 * - PERSON: Matches any two capitalized words (e.g., "New York", "The User")
 *
 * If you need to detect person names or national registration numbers, explicitly
 * include these entities in your configuration, or use more specific region-based
 * patterns like SG_NRIC_FIN, UK_NINO, etc.
 */
const DEFAULT_PII_ENTITIES: PIIEntity[] = Object.values(PIIEntity).filter(
  (entity) => entity !== PIIEntity.NRP && entity !== PIIEntity.PERSON
);

export const PIIConfig = z.object({
  entities: z.array(z.nativeEnum(PIIEntity)).default(() => [...DEFAULT_PII_ENTITIES]),
  block: z
    .boolean()
    .default(false)
    .describe(
      'If true, triggers tripwire when PII is detected. If false, masks PII without blocking.'
    ),
  detect_encoded_pii: z
    .boolean()
    .default(false)
    .describe('If true, detects PII in encoded content (Base64, URL-encoded, hex).'),
});

export type PIIConfig = z.infer<typeof PIIConfig>;

// Schema for registry registration (without optional properties)
export const PIIConfigRequired = z
  .object({
    entities: z.array(z.nativeEnum(PIIEntity)),
    block: z.boolean(),
    detect_encoded_pii: z.boolean(),
  })
  .transform((data) => ({
    ...data,
    block: data.block ?? false, // Provide default if not specified
    detect_encoded_pii: data.detect_encoded_pii ?? false,
  }));

/**
 * Internal result structure for PII detection.
 */
interface PatternDefinition {
  regex: RegExp;
  group?: number;
  identifier?: RegExp;
  contextual?: { capture: RegExp; shortLength: number; wordStart: boolean };
}

// Only bounded identifiers can be checked again at individual invisible
// boundaries. Keep the body shared with the ordinary whole-word rule.
function _identifier(identifier: RegExp): PatternDefinition {
  const regex = new RegExp(`\\b(?:${identifier.source})\\b`, 'g');
  return { regex, identifier };
}

// CVV and bank codes require a contextual prefix. Capture only the code
// and leave the trailing word boundary available for a separate check.
function _contextual(capture: RegExp, shortLength: number, wordStart = false): PatternDefinition {
  return {
    regex: new RegExp(`${wordStart ? '\\b' : ''}${capture.source}\\b`, capture.flags),
    group: 1,
    contextual: { capture, shortLength, wordStart },
  };
}

interface EncodedCandidate {
  start: number;
  end: number;
  encodedText: string;
  decodedText: string;
  literalPlus?: string;
  boundaries?: Map<number, number>;
}

class EncodedPiiSizeError extends Error {}

interface PiiDetectionResult {
  encodedAnalysisError: EncodedPiiSizeError | undefined;
  normalizedText: string;
  plainMapping: Record<string, Set<string>>;
  encodedMapping: Record<string, Set<string>>;
  spans: ReplacementSpan[];
}

const BIC_CONTEXT_PREFIX_PATTERN = [
  '(?:[sS][wW][iI][fF][tT])',
  '(?:[bB][iI][cC])',
  '(?:[bB][aA][nN][kK][\\s-]?[cC][oO][dD][eE])',
  '(?:[sS][wW][iI][fF][tT][\\s-]?[cC][oO][dD][eE])',
  '(?:[bB][iI][cC][\\s-]?[cC][oO][dD][eE])',
].join('|');

const BIC_WITH_CONTEXT_REGEX = new RegExp(
  `(?:${BIC_CONTEXT_PREFIX_PATTERN})[:\\s=]+([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)`,
  'g'
);

const KNOWN_BIC_PREFIXES = [
  'DEUT',
  'CHAS',
  'BARC',
  'HSBC',
  'BNPA',
  'CITI',
  'WELL',
  'BOFA',
  'JPMC',
  'GSCC',
  'MSNY',
  'COBA',
  'DRSD',
  'BYLA',
  'MALA',
  'HYVE',
  'WFBI',
  'USBC',
  'LOYD',
  'MIDL',
  'NWBK',
  'RBOS',
  'CRLY',
  'SOGE',
  'AGRI',
  'UBSW',
  'CRES',
  'SANB',
  'BBVA',
  'UNCR',
  'BCIT',
  'INGB',
  'ABNA',
  'RABO',
  'ROYA',
  'TDOM',
  'BNSC',
  'ANZB',
  'NATA',
  'WPAC',
  'CTBA',
  'BKCH',
  'MHCB',
  'BOTK',
  'ICBK',
  'ABOC',
  'PCBC',
  'HSBC',
  'SCBL',
  'DBSS',
  'OCBC',
  'UOVB',
  'CZNB',
  'SHBK',
  'KOEX',
  'HVBK',
  'NACF',
  'IBKO',
  'KODB',
  'HNBN',
  'CITI',
];

const KNOWN_BIC_BODY = new RegExp(
  `(?:${KNOWN_BIC_PREFIXES.join('|')})[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?`
);

const STREET_SUFFIX =
  /Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Place|Pl|Court|Ct|Way|Highway|Hwy|Parkway|Pkwy|Circle|Cir|Trail|Trl|Terrace|Ter/;
const STREET_ADDRESS = new RegExp(`\\d{1,6}\\s[A-Za-z0-9\\s]+(?:${STREET_SUFFIX.source})\\b`, 'gi');
const CITY_ADDRESS = /\d{1,6}\s[A-Za-z0-9\s]+,[A-Za-z\s]+,\s*[A-Z]{2}/g;
const EMAIL_DOMAIN = /@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const EMAIL_BODY = new RegExp(`[A-Za-z0-9._%+-]+${EMAIL_DOMAIN.source}`);
const SSN_BODY = /\d{3}-\d{2}-\d{4}|\d{9}/;
const URL_BODY =
  /https?:\/\/(?:[-\w.])+(?::[0-9]+)?(?:\/(?:[\w/_.])*(?:\?(?:[\w&=%.])*)?(?:#(?:[\w.])*)?)?/g;

// Consume a failed local part as one unit even when checking the original
// word boundary separately after removing invisible characters.
function _emailPattern(boundary: string): RegExp {
  return new RegExp(`\\b(?:(${EMAIL_BODY.source}${boundary})|[A-Za-z0-9._%+-]+)`, 'g');
}

/**
 * Default regex patterns for PII entity types.
 */
const DEFAULT_PII_PATTERNS: Record<PIIEntity, PatternDefinition[]> = {
  [PIIEntity.CREDIT_CARD]: [_identifier(/\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}/)],
  [PIIEntity.CRYPTO]: [_identifier(/[13][a-km-zA-HJ-NP-Z1-9]{25,34}/)],
  [PIIEntity.DATE_TIME]: [_identifier(/(0[1-9]|1[0-2])[/-](0[1-9]|[12]\d|3[01])[/-](19|20)\d{2}/)],
  [PIIEntity.EMAIL_ADDRESS]: [
    {
      regex: _emailPattern('\\b'),
      group: 1,
    },
    {
      regex: new RegExp(`(?<=[?&=/])${EMAIL_BODY.source}`, 'g'),
    },
  ],
  [PIIEntity.IBAN_CODE]: [_identifier(/[A-Z]{2}[0-9]{2}[A-Z0-9]{4}[0-9]{7}[A-Z0-9]{0,16}/)],
  [PIIEntity.IP_ADDRESS]: [_identifier(/(?:[0-9]{1,3}\.){3}[0-9]{1,3}/)],
  [PIIEntity.NRP]: [{ regex: /\b[A-Za-z]+ [A-Za-z]+\b/g }],
  // _locationMatches verifies the boundary before the house number.
  [PIIEntity.LOCATION]: [{ regex: STREET_ADDRESS }, { regex: CITY_ADDRESS }],
  [PIIEntity.PERSON]: [{ regex: /\b[A-Z][a-z]+ [A-Z][a-z]+\b/g }],
  [PIIEntity.PHONE_NUMBER]: [_identifier(/(\+\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/)],
  [PIIEntity.MEDICAL_LICENSE]: [_identifier(/[A-Z]{2}\d{6}/)],
  [PIIEntity.URL]: [{ regex: new RegExp(`\\b${URL_BODY.source}`, 'g') }],
  [PIIEntity.CVV]: [
    _contextual(/(?:cvv|cvc|security\s*code|card\s*code)[\s:=]*([0-9]{3,4})/gi, 3, true),
  ],
  [PIIEntity.BIC_SWIFT]: [_contextual(BIC_WITH_CONTEXT_REGEX, 8), _identifier(KNOWN_BIC_BODY)],

  // USA
  [PIIEntity.US_BANK_NUMBER]: [_identifier(/\d{8,17}/)],
  [PIIEntity.US_DRIVER_LICENSE]: [_identifier(/[A-Z]\d{7}/)],
  [PIIEntity.US_ITIN]: [_identifier(/9\d{2}-\d{2}-\d{4}/)],
  [PIIEntity.US_PASSPORT]: [_identifier(/[A-Z]\d{8}/)],
  [PIIEntity.US_SSN]: [_identifier(SSN_BODY)],

  // UK
  [PIIEntity.UK_NHS]: [_identifier(/\d{3} \d{3} \d{4}/)],
  [PIIEntity.UK_NINO]: [_identifier(/[A-Z]{2}\d{6}[A-Z]/)],

  // Spain
  [PIIEntity.ES_NIF]: [_identifier(/[A-Z]\d{8}/)],
  [PIIEntity.ES_NIE]: [_identifier(/[A-Z]\d{8}/)],

  // Italy
  [PIIEntity.IT_FISCAL_CODE]: [_identifier(/[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]/)],
  [PIIEntity.IT_DRIVER_LICENSE]: [_identifier(/[A-Z]{2}\d{7}/)],
  [PIIEntity.IT_VAT_CODE]: [_identifier(/IT\d{11}/)],
  [PIIEntity.IT_PASSPORT]: [_identifier(/[A-Z]{2}\d{7}/)],
  [PIIEntity.IT_IDENTITY_CARD]: [_identifier(/[A-Z]{2}\d{7}/)],

  // Poland
  [PIIEntity.PL_PESEL]: [_identifier(/\d{11}/)],

  // Singapore
  [PIIEntity.SG_NRIC_FIN]: [_identifier(/[A-Z]\d{7}[A-Z]/)],
  [PIIEntity.SG_UEN]: [_identifier(/\d{8,9}[A-Z]/)],

  // Australia
  [PIIEntity.AU_ABN]: [_identifier(/\d{2} \d{3} \d{3} \d{3}/)],
  [PIIEntity.AU_ACN]: [_identifier(/\d{3} \d{3} \d{3}/)],
  [PIIEntity.AU_TFN]: [_identifier(/\d{9}/)],
  [PIIEntity.AU_MEDICARE]: [_identifier(/\d{4} \d{5} \d{1}/)],

  // India
  [PIIEntity.IN_PAN]: [_identifier(/[A-Z]{5}\d{4}[A-Z]/)],
  [PIIEntity.IN_AADHAAR]: [_identifier(/\d{4} \d{4} \d{4}/)],
  [PIIEntity.IN_VEHICLE_REGISTRATION]: [_identifier(/[A-Z]{2}\d{2}[A-Z]{2}\d{4}/)],
  [PIIEntity.IN_VOTER]: [_identifier(/[A-Z]{3}\d{7}/)],
  [PIIEntity.IN_PASSPORT]: [_identifier(/[A-Z]\d{7}/)],

  // Finland
  [PIIEntity.FI_PERSONAL_IDENTITY_CODE]: [_identifier(/\d{6}[+A-]\d{3}[A-Z0-9]/)],

  // Korea
  // Format: YYMMDD-GNNNNNN where YY=year, MM=month(01-12), DD=day(01-31), G=gender/century(1-4)
  [PIIEntity.KR_RRN]: [_identifier(/\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])-[1-4]\d{6}/)],
};

/**
 * Try LOCATION only at the first house-number prefix in each maximal address
 * body run. Any later prefix shares the same possible endpoints, so retrying
 * it cannot find a match the first prefix missed. A greedy street match ends
 * at the last suffix in the run; a city/state match ends beyond the run.
 *
 * Sticky matching prevents the engine from retrying all later starts. Each
 * run is scanned a constant number of times, including the adjacent city and
 * state runs. Keep the city pattern's whitespace alternatives non-overlapping
 * so each individual attempt is linear as well. No input is truncated.
 */
function* _locationMatches(
  { text, boundaries }: PiiReading,
  pattern: RegExp
): Generator<RegExpExecArray> {
  const regex = new RegExp(pattern.source, pattern.flags.replace('g', 'y'));
  const suffix =
    boundaries && pattern === STREET_ADDRESS
      ? new RegExp(`(?<=${STREET_SUFFIX.source})`, 'iy')
      : undefined;
  let previousEnd = 0;

  for (const run of text.matchAll(/[A-Za-z0-9\s]+/g)) {
    const offset = Math.max(run.index, previousEnd);
    const runEnd = run.index + run[0].length;
    if (offset >= runEnd) {
      continue;
    }

    const body = text.slice(offset, runEnd);
    // A removed separator can fall in a run of digits. Check candidate
    // starts without consuming a later eligible house number.
    const prefixes = boundaries ? /(?=\d{1,6}\s)/g : /\b\d{1,6}\s/g;
    for (const prefix of body.matchAll(prefixes)) {
      const start = offset + prefix.index;
      // A slice boundary must not create a word boundary in the original text.
      if (start > 0 && !boundaries?.[start] && /\w/.test(text[start - 1])) {
        continue;
      }
      regex.lastIndex = start;
      let match = regex.exec(text);
      if (pattern === CITY_ADDRESS) {
        // The state code has a fixed end. Check either word boundary.
        const end = regex.lastIndex;
        if (match && !boundaries?.[end] && end < text.length && /\w/.test(text[end])) break;
      } else if (boundaries && suffix) {
        // Only the last eligible street ending can extend the greedy
        // match. Check bounded suffixes before trying the body once.
        for (let end = runEnd; end > (match ? regex.lastIndex : start); end--) {
          if (!boundaries[end]) continue;
          suffix.lastIndex = end;
          if (!suffix.test(text)) continue;
          regex.lastIndex = 0;
          const extended = regex.exec(text.slice(start, end));
          if (extended) {
            extended.index += start;
            match = extended;
          }
          break;
        }
      }
      if (match) {
        previousEnd = start + match[0].length;
        yield match;
      }
      break;
    }
  }
}

/**
 * Run regex analysis and collect findings by entity type.
 *
 * @param text The text to analyze for PII
 * @param config PII detection configuration
 * @returns Object containing mapping of entities to detected snippets
 * @throws Error if text is empty or null
 */
function _detectPii(text: string, config: PIIConfig): PiiDetectionResult {
  if (!text) {
    throw new Error('Text cannot be empty or null');
  }

  const readings = _piiReadings(text);
  const plain = _collectPlainDetections(readings, config.entities);
  let encoded: ReturnType<typeof _detectEncodedPii> | undefined;
  let encodedAnalysisError: EncodedPiiSizeError | undefined;

  if (config.detect_encoded_pii) {
    try {
      encoded = _detectEncodedPii(readings, config);
    } catch (error) {
      if (!(error instanceof EncodedPiiSizeError)) {
        throw error;
      }
      // Keep plaintext findings, but do not authorize content we could not inspect.
      encodedAnalysisError = error;
    }
  }

  // A mixed token can span both kinds of address. Share only complete
  // isolates, and only after encoded analysis has finished successfully.
  const addresses = [...plain.isolatedEmails, ...(encoded?.isolatedEmails ?? [])];
  const plainDetection = plain.result(addresses);
  const encodedDetection = encoded?.result(addresses);
  return {
    normalizedText: readings[0].text,
    encodedAnalysisError,
    plainMapping: plainDetection.mapping,
    encodedMapping: encodedDetection?.mapping ?? {},
    spans: [...plainDetection.spans, ...(encodedDetection?.spans ?? [])],
  };
}

interface PiiReading {
  text: string;
  offsets?: Uint32Array;
  boundaries?: Uint8Array;
  legacy?: boolean;
}

// Removing invisible characters can also remove a word boundary, for
// example between an SSN and its label. Keep distinct readings, mapping all
// hits back to the stripped text used by the client and sourceSpans.
function _piiReadings(text: string): PiiReading[] {
  const raw = normalizePiiSource(text);
  const normalized = raw.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  const readings: PiiReading[] = [{ text: normalized }];
  if (raw === normalized) return readings;

  // Retain the earlier zero-width handling as well when an address or
  // number contains those characters inside a directional isolate.
  const legacy = raw.replace(/[\u200b-\u200d\u2060\ufeff]/g, '');
  // An isolate can surround a value split by a soft hyphen or even a
  // directional override. Preserve each kind of boundary independently
  // of those internal controls. Zero-width space and invisible separator
  // can likewise separate an identifier from a label or adjacent digits.
  const directional = raw.replace(/(?!\p{Bidi_Control})\p{Default_Ignorable_Code_Point}/gu, '');
  const isolates = directional.replace(/(?![\u2066-\u2069])\p{Bidi_Control}/gu, '');
  const separators = raw.replace(/(?![\u200b\u2063])\p{Default_Ignorable_Code_Point}/gu, '');
  for (const alternate of new Set([isolates, directional, separators, legacy, raw])) {
    if (alternate === normalized) continue;
    const offsets = new Uint32Array(alternate.length + 1);
    for (const match of alternate.matchAll(/\p{Default_Ignorable_Code_Point}/gu)) {
      offsets.fill(1, match.index + 1, match.index + 1 + match[0].length);
    }
    const boundaries = alternate === raw ? new Uint8Array(normalized.length + 1) : undefined;
    for (let i = 1; i < offsets.length; i++) {
      if (boundaries && offsets[i]) boundaries[offsets[i - 1]] = 1;
      offsets[i] = offsets[i - 1] + 1 - offsets[i];
    }
    if (boundaries) readings[0].boundaries = boundaries;
    readings.push({ text: alternate, offsets, legacy: alternate === legacy });
  }
  return readings;
}

// Keep the full stripped match when the boundary reading also recognizes
// a fragment of it. For example, "ali<invisible>ce@example.org" yields
// one finding for "alice@example.org".
function _detections(readings: PiiReading[], encoded: boolean) {
  const trackCoverage = readings.length > 1 || (encoded && readings[0].text.includes('%'));
  const mapping: Record<string, Set<string>> = {};
  const spans: ReplacementSpan[] = [];
  type Origin = 'primary' | 'boundary' | 'legacy' | 'replay';
  const hits: {
    start: number;
    end: number;
    entities: string[];
    boundary: boolean;
    isolated: boolean;
  }[] = [];
  const originals: { start: number; end: number; entities: string[] }[] = [];
  const isolatedEmails: { start: number; end: number }[] = [];
  const masks: PiiCoverage[] = [];
  const covered = new Map<string, PiiCoverage>();

  function record(start: number, end: number, entities: string[], boundary: boolean) {
    const value = readings[0].text.slice(start, end);
    const literal = encoded ? value : value.trim();
    let coverage: PiiCoverage | undefined;
    let preferred: string | undefined;
    for (const entity of entities) {
      const outer = covered.get(entity);
      if (boundary && outer && outer.end >= end) {
        // Retain independent literals without adding a second mask span.
        if (canSplitMask(outer, start, end)) mapping[entity].add(literal);
        continue;
      }
      if (trackCoverage && (!outer || end > outer.end)) {
        // Inspect only this match, once for all its types and contained hits.
        if (!coverage) {
          const first = value.indexOf(' ');
          coverage = {
            start,
            end,
            firstSpace: first < 0 ? end : start + first,
            lastSpace: first < 0 ? start : start + value.lastIndexOf(' '),
          };
          masks.push(coverage);
        }
        covered.set(entity, coverage);
      }
      (mapping[entity] ??= new Set()).add(literal);
      preferred ??= entity;
    }
    if (preferred) {
      spans.push({
        start,
        end,
        replacement: encoded ? `<${preferred}_ENCODED>` : `<${preferred}>`,
        priority: encoded ? 1 : 2,
      });
    }
  }

  function add(
    reading: PiiReading,
    start: number,
    end: number,
    entities: string[],
    origin: Origin = reading.legacy ? 'legacy' : reading.offsets ? 'boundary' : 'primary'
  ) {
    if (!trackCoverage) return record(start, end, entities, false);
    const { offsets } = reading;
    const left = offsets?.[start] ?? start;
    const right = offsets?.[end] ?? end;
    // Save original detections before isolate filtering or overlap selection.
    // Candidates for client replay never change the selected detector spans.
    if (origin === 'legacy' || origin === 'replay') {
      originals.push({ start: left, end: right, entities });
      if (origin === 'replay') return;
    }
    const hit = {
      start: left,
      end: right,
      entities,
      boundary: origin !== 'primary',
      isolated: /[\u2066-\u2068]/.test(reading.text[start - 1]) && reading.text[end] === '\u2069',
    };
    hits.push(hit);
    if (hit.isolated && entities.includes(PIIEntity.EMAIL_ADDRESS)) isolatedEmails.push(hit);
  }

  function result(addresses = isolatedEmails) {
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    // A complete value inside a directional isolate takes precedence
    // over a reading that joined it to an adjacent label. If an isolate
    // only encloses part of a value, the stripped match still applies.
    if (hits.length && (addresses.length || hits.some((hit) => hit.isolated))) {
      const inside = new Map<string, { start: number; end: number }>();
      const hasIsolatedLabel = isolatedLabelMatcher(readings[0].text, addresses);
      for (let i = hits.length - 1; i >= 0; i--) {
        const hit = hits[i];
        if (hit.isolated) {
          for (const entity of hit.entities) inside.set(entity, hit);
        } else {
          hit.entities = hit.entities.filter(
            (entity) =>
              !hasIsolatedLabel(hit, inside.get(entity), entity === PIIEntity.EMAIL_ADDRESS)
          );
        }
      }
    }
    // Visit containing spans first so only the furthest-reaching match
    // per entity is needed to check coverage of a boundary reading.
    for (const { start, end, entities, boundary } of hits) {
      record(start, end, entities, boundary);
    }
    // Clients also replace independently detected literals in larger tokens.
    // Exclude the original positions themselves when checking for repeats.
    const suppressed = new Map<string, { starts: Set<number>; types: Set<string> }>();
    for (const { start, end, entities } of originals) {
      const value = readings[0].text.slice(start, end);
      const literal = encoded ? value : value.trim();
      const left = encoded ? start : end - value.trimStart().length;
      for (const entity of entities) {
        if (mapping[entity]?.has(literal)) continue;
        const prior = suppressed.get(literal) ?? {
          starts: new Set<number>(),
          types: new Set<string>(),
        };
        prior.starts.add(left);
        prior.types.add(entity);
        suppressed.set(literal, prior);
      }
    }
    if (suppressed.size) {
      for (const value of repeatedPiiLiterals(readings[0].text, suppressed, masks)) {
        for (const entity of suppressed.get(value)?.types ?? []) {
          (mapping[entity] ??= new Set()).add(value);
        }
      }
    }
    return { mapping, spans };
  }

  return { add, result, isolatedEmails };
}

// One invisible character can be both a separator and an interruption
// inside the same value. Check the stripped body using boundary positions
// in the original, without trying each combination of retained controls.
function* _boundaryMatches(
  { text, boundaries }: PiiReading,
  entity: PIIEntity
): Generator<[number, number]> {
  if (!boundaries) return;
  for (const { identifier, contextual } of DEFAULT_PII_PATTERNS[entity] ?? []) {
    if (contextual) {
      // Scan the required prefix once, then check the two valid lengths
      // against the original boundaries. Never try the prefix at each break.
      for (const match of text.matchAll(contextual.capture)) {
        const needsStart =
          contextual.wordStart && match.index > 0 && /\w/.test(text[match.index - 1]);
        if (needsStart && !boundaries[match.index]) continue;
        const end = match.index + match[0].length;
        const start = end - match[1].length;
        const shortEnd = start + contextual.shortLength;
        if (boundaries[end] || (needsStart && (end === text.length || !/\w/.test(text[end])))) {
          yield [start, end];
        } else if (boundaries[shortEnd]) yield [start, shortEnd];
      }
    }
    // Skip every boundary at once when this bounded shape occurs nowhere.
    if (!identifier?.test(text)) continue;
    const body = `(?:${identifier.source})`;
    const forward = new RegExp(body, 'y');
    const backward = new RegExp(`(?<=(\\b${body}))`, 'y');
    const exact = new RegExp(`^${body}$`);
    let previousEnd = 0;
    let previousLength = 0;
    let tailEnd = 0;
    for (let i = boundaries.indexOf(1); i !== -1; i = boundaries.indexOf(1, i + 1)) {
      if (!i || i === text.length || !/\w/.test(text[i - 1]) || !/\w/.test(text[i])) continue;

      // An ordinary start with a missing end boundary.
      backward.lastIndex = i;
      const before = backward.exec(text);
      if (before) yield [i - before[1].length, i];

      // A missing start boundary, possibly also a missing end. A greedy
      // variable-length body may extend into a following word. Only inspect
      // shorter endpoints inside this bounded match.
      forward.lastIndex = i;
      if (!forward.test(text)) continue;
      let end = forward.lastIndex;
      if (end < text.length && !boundaries[end] && /\w/.test(text[end])) {
        while (--end > i) {
          if ((boundaries[end] || !/\w/.test(text[end])) && exact.test(text.slice(i, end))) break;
        }
      }
      if (end <= i) continue;
      // When every digit is separated, every offset can start a new
      // identifier. Keep the first of equal-length overlapping matches
      // and the furthest tail where later matches leave a gap.
      if (i < previousEnd && end - i === previousLength) {
        tailEnd = end;
        continue;
      }
      if (tailEnd && (i > previousEnd || tailEnd > end)) {
        yield [tailEnd - previousLength, tailEnd];
      }
      tailEnd = 0;
      previousLength = end - i;
      previousEnd = end;
      yield [i, end];
    }
    if (tailEnd) yield [tailEnd - previousLength, tailEnd];
  }
  if (entity === PIIEntity.URL) {
    for (const match of text.matchAll(URL_BODY)) {
      if (boundaries[match.index]) yield [match.index, match.index + match[0].length];
    }
  } else if (entity === PIIEntity.EMAIL_ADDRESS) {
    for (const match of text.matchAll(_emailPattern(''))) {
      if (!match[1]) continue;
      // An adjacent filename can itself contain dots. Keep the last
      // original boundary after a dot and at least two TLD letters.
      const domain = match[1].indexOf('@');
      let end = 0;
      for (const offset of _emailEndings(
        match[1].slice(domain),
        match.index + domain,
        boundaries
      )) {
        end = offset;
      }
      if (end) yield [match.index, end];
    }
  }
}

function* _emailEndings(domain: string, start: number, boundaries: Uint8Array) {
  let letters = -1;
  for (let i = 2; i < domain.length; i++) {
    if (domain[i] === '.') letters = 0;
    else if (letters >= 0 && /[A-Za-z]/.test(domain[i])) letters++;
    else letters = -1;
    if (letters >= 2 && boundaries[start + i + 1]) yield start + i + 1;
  }
}

// A stripped separator between two addresses can join the next local
// part to the previous domain. Inspect each pair of adjacent domains once,
// splitting only after a complete TLD and before another address.
function _emailBreaks({ text, boundaries }: PiiReading): number[] {
  const splits: number[] = [];
  if (!boundaries) return splits;
  let previous: RegExpExecArray | undefined;
  for (const match of text.matchAll(new RegExp(EMAIL_DOMAIN.source, 'g'))) {
    const after = match.index + match[0].length;
    const validEnd =
      after === text.length ||
      !/\w/.test(text[after]) ||
      !_emailEndings(match[0], match.index, boundaries).next().done;
    if (previous && validEnd) {
      let local = match.index;
      while (local > previous.index + 1 && /[A-Za-z0-9._%+-]/.test(text[local - 1])) local--;
      for (const end of _emailEndings(previous[0], previous.index, boundaries)) {
        if (local <= end && end < match.index && /\w/.test(text[end])) {
          splits.push(end);
          break;
        }
      }
    }
    previous =
      match.index > 0 && /[A-Za-z0-9._%+-]/.test(text[match.index - 1]) ? match : undefined;
  }
  return splits;
}

function _collectPlainDetections(readings: PiiReading[], entities: PIIEntity[]) {
  const findings = _detections(readings, false);
  const breaks = entities.includes(PIIEntity.EMAIL_ADDRESS) ? _emailBreaks(readings[0]) : [];
  const legacy = readings.find((reading) => reading.legacy) ?? readings[0];
  for (const reading of readings) {
    const seen = new Set<string>();
    function collect(entity: PIIEntity, from: number, to: number, prior?: 'legacy' | 'replay') {
      const text = reading.text.slice(from, to);
      const segment: PiiReading = { text };
      const split = from > 0 || to < reading.text.length;
      const origin = prior ?? (split && reading.offsets ? 'boundary' : undefined);
      if (!prior && reading.boundaries)
        segment.boundaries = reading.boundaries.subarray(from, to + 1);
      for (const definition of DEFAULT_PII_PATTERNS[entity] ?? []) {
        const matches =
          entity === PIIEntity.LOCATION
            ? _locationMatches(segment, definition.regex)
            : text.matchAll(definition.regex);
        for (const match of matches) {
          const value = match[definition.group ?? 0];
          if (!value) continue;
          const relativeIndex = definition.group != null ? match[0].indexOf(value) : 0;
          const start = from + match.index + relativeIndex;
          const end = start + value.length;
          if (prior !== 'replay') {
            const key = `${entity}:${start}:${end}`;
            if (seen.has(key)) continue;
            seen.add(key);
          }
          findings.add(reading, start, end, [entity], origin);
        }
      }
      if (prior) return;
      for (const [start, end] of _boundaryMatches(segment, entity)) {
        findings.add(reading, from + start, from + end, [entity], 'boundary');
      }
    }
    for (const entity of entities) {
      let from = 0;
      if (entity === PIIEntity.EMAIL_ADDRESS && breaks.length) {
        // Inferred breaks may move an original domain boundary. Inspect the
        // unsplit reading once for repeats without changing those breaks.
        if (reading === legacy) collect(entity, 0, reading.text.length, 'replay');
        // A break inferred from stripped text can be inside an isolated
        // address. Preserve the pair only when it wraps one complete email.
        const pairs = new RegExp(`[\\u2066-\\u2068]${EMAIL_BODY.source}\\u2069`, 'g');
        let pair = reading.offsets ? pairs.exec(reading.text) : null;
        let to = 0;
        for (const split of breaks) {
          if (reading.offsets) {
            while (reading.offsets[to] < split) to++;
            while (pair && pairs.lastIndex <= to) pair = pairs.exec(reading.text);
            if (pair && pair.index < to) continue;
          } else to = split;
          collect(entity, from, to);
          from = to;
        }
      }
      collect(entity, from, reading.text.length);
      // Restoring a boundary can move the greedy house-number match earlier.
      // Keep the ordinary location too for separate parts and repeated values.
      if (entity === PIIEntity.LOCATION && reading === legacy && reading.boundaries) {
        collect(entity, 0, reading.text.length, 'legacy');
      }
    }
  }
  return findings;
}

function _detectEncodedPii(readings: PiiReading[], config: PIIConfig) {
  const findings = _detections(readings, true);
  function inspect(candidate: EncodedCandidate) {
    const matched = new Set<string>();
    const spans: ReplacementSpan[] = [];
    for (const decoded of [candidate.decodedText, candidate.literalPlus]) {
      if (!decoded) continue;
      const detection = _collectPlainDetections(_piiReadings(decoded), config.entities).result();
      for (const entity of Object.keys(detection.mapping)) matched.add(entity);
      for (const span of detection.spans) spans.push(span);
    }
    if (!matched.size) return;
    const entities = config.entities.filter((entity) => matched.has(entity));
    let first = Infinity;
    let last = 0;
    if (candidate.boundaries) {
      for (const span of spans) {
        first = Math.min(first, span.start);
        last = Math.max(last, span.end);
      }
    }
    const start = candidate.boundaries?.get(first) ?? candidate.start;
    const end = candidate.boundaries?.get(last) ?? candidate.end;
    return { start, end, entities, spans, candidate };
  }

  // A decoded token can match one entity while an adjacent literal
  // erases the boundary of a different one. Prefer complete runs when
  // they recover a missing type and still cover all original findings.
  type Hit = NonNullable<ReturnType<typeof inspect>>;
  function combine(whole: Hit | undefined, parts: Hit[]): Hit[] {
    if (!whole) return parts;
    if (!parts.length) return [whole];
    const types = new Set(parts.flatMap((part) => part.entities));
    if (
      types.size > whole.entities.length &&
      whole.entities.every((type) => types.has(type)) &&
      _runsCoverDetections(whole.candidate, parts, whole.spans)
    ) {
      return parts;
    }
    const hits = [whole];
    for (const part of parts) {
      // Restored boundaries can narrow the token mask to just one
      // occurrence. Suppress duplicate types only inside that mask.
      const covered = whole.start <= part.start && whole.end >= part.end;
      const entities = covered
        ? part.entities.filter((type) => !whole.entities.includes(type))
        : part.entities;
      if (entities.length) hits.push({ ...part, entities });
    }
    return hits;
  }

  const legacy = readings.find((reading) => reading.legacy) ?? readings[0];
  for (const reading of readings) {
    for (const candidate of _findEncodedCandidates(reading.text)) {
      let whole = inspect(candidate);
      const runs: Hit[] = [];
      const complete = whole?.entities.length === config.entities.length;
      if (candidate.encodedText.includes('%') && (!complete || reading === legacy)) {
        if (!whole) {
          const alternate = _urlWithBoundaries(candidate, reading.boundaries);
          if (alternate) whole = inspect(alternate);
        }
        for (const { run, suffix, prefix, hasSuffix } of _escapedRuns(candidate)) {
          const right = suffix && inspect(suffix);
          const exact = !complete || !hasSuffix ? inspect(run) : undefined;
          // The original URL matcher included the trailing literal but
          // stopped at a plus. Its result can recur inside another token.
          const prior = hasSuffix ? right : exact;
          if (prior && reading === legacy) {
            findings.add(reading, prior.start, prior.end, prior.entities, 'replay');
          }
          if (complete) continue;
          const context = right ?? (prefix && inspect(prefix));
          runs.push(...combine(context, exact ? [exact] : []));
        }
      }
      for (const hit of combine(whole, runs)) {
        findings.add(reading, hit.start, hit.end, hit.entities);
      }
    }
  }
  return findings;
}

// A smaller escaped run can also be a valid suffix of a mixed email.
// Require every decoded match to remain covered at its original offset,
// including repeated occurrences and the literal-plus interpretation.
function _runsCoverDetections(
  candidate: EncodedCandidate,
  runs: { start: number; end: number }[],
  spans: ReplacementSpan[]
): boolean {
  const decoded = normalizePii(candidate.decodedText);
  const runEnds = new Uint32Array(decoded.length);
  let cursor = candidate.start;
  let offset = 0;
  function advance(end: number) {
    const raw = candidate.encodedText.slice(cursor - candidate.start, end - candidate.start);
    const value = normalizePii(_urlCandidate(cursor, raw).decodedText);
    if (!decoded.startsWith(value, offset)) return false;
    offset += value.length;
    cursor = end;
    return true;
  }
  for (const run of runs) {
    if (run.start < cursor || !advance(run.start)) return false;
    const start = offset;
    if (!advance(run.end)) return false;
    runEnds.fill(offset, start, offset);
  }
  return spans.every(({ start, end }) => end <= runEnds[start]);
}

function _checkDecodedSize(type: string, bytes: number): void {
  if (bytes > MAX_DECODED_BYTES) {
    throw new EncodedPiiSizeError(
      `${type} decoded content too large (${bytes} bytes). Maximum allowed is 10KB.`
    );
  }
}

function _decodeBytes(encoded: string, encoding: 'hex' | 'base64'): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, encoding));
  } catch {
    return null;
  }
}

// A bounded probe can straddle a UTF-8 code point on either side. Only
// reject an apparent word when it cannot belong to a valid text payload.
function _possibleBase64Text(fragment: string, atStart: boolean, atEnd: boolean): boolean {
  const bytes = Buffer.from(fragment, 'base64');
  let start = 0;
  if (!atStart) {
    while (start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start), { stream: !atEnd });
    return true;
  } catch {
    return false;
  }
}

function _base64Label(text: string, start: number): 'text' | 'binary' | undefined {
  while (start > 0 && /\s/.test(text[start - 1])) start--;
  if (text.slice(Math.max(0, start - 7), start).toLowerCase() !== 'base64,') return;
  // Only a text data URL can use the trailing prose exception.
  let media = start - 7;
  while (media > 0 && !/[:,\s]/.test(text[media - 1])) media--;
  return text.slice(Math.max(0, media - 5), media + 5).toLowerCase() === 'data:text/'
    ? 'text'
    : 'binary';
}

// Consistent wrapping is stronger evidence than an isolated word-shaped
// fragment. The final fragment can be shorter than the others.
function _regularBase64Folds(encoded: string, allWords: boolean): boolean {
  let width = 0;
  let previous = 0;
  let count = 0;
  let lines = false;
  for (const match of encoded.matchAll(/(^|\s+)(\S+)/g)) {
    const newline = /[\r\n]/.test(match[1]);
    if (count > 1 && (previous !== width || newline !== lines)) return false;
    previous = match[2].length;
    width ||= previous;
    lines = newline;
    count++;
  }
  // A sequence of words on one line can be ordinary prose.
  return count > 2 && previous <= width && (lines || !allWords);
}

function _base64Word(text: string, start = 0, end = text.length): boolean {
  return end - start <= 32 && /^(?:[A-Z]?[a-z]+|[A-Z]+)$/.test(text.slice(start, end));
}

function _base64Candidate(
  text: string,
  start: number,
  end: number,
  length: number,
  allWords = false
): EncodedCandidate | undefined {
  if (length % 4 !== 0 || length < 8) return;
  const encodedText = text.slice(start, end);
  const padding = text[end - 1] === '=' ? (/=\s*=$/.test(encodedText) ? 2 : 1) : 0;
  // Only defer to the hex scanner for a complete contiguous hex token.
  // Folded or explicitly labeled Base64 can use the very same alphabet.
  if (!padding && length === end - start) {
    const hex = new RegExp(HEX_PATTERN.source, 'y');
    hex.lastIndex = start;
    if (hex.test(text) && hex.lastIndex === end && !_base64Label(text, start)) return;
  }

  // Count only the payload before compacting folded lines or decoding anything.
  const bytes = (length / 4) * 3 - padding;
  const oversizedFold = bytes > MAX_DECODED_BYTES && length < end - start;
  const label = oversizedFold && _base64Label(text, start);
  if (oversizedFold && (label === 'binary' || _regularBase64Folds(encodedText, allWords))) {
    _checkDecodedSize('Base64', bytes);
  }
  if (label === 'text') {
    // A separate trailing word after a complete text payload may be prose.
    const trailing = /[ \t]([A-Za-z]{4,32})$/.exec(encodedText);
    if (
      trailing &&
      _base64Word(trailing[1]) &&
      trailing[1].length % 4 === 0 &&
      bytes - (trailing[1].length / 4) * 3 <= MAX_DECODED_BYTES &&
      !_possibleBase64Text(trailing[1], true, true)
    ) {
      // Only a complete, in-limit text payload can precede trailing prose.
      const prior = encodedText.slice(0, trailing.index).replace(/\s+/g, '');
      if (_decodeBytes(prior, 'base64') !== null) return;
    }
  } else if (oversizedFold && allWords) {
    // A run of only ordinary words may be prose. Inspect at most two
    // quanta at each end before applying the combined size limit.
    let prefix = '';
    let suffix = '';
    for (let i = start; i < end && prefix.length < 8; i++) {
      if (!/\s/.test(text[i])) prefix += text[i];
    }
    for (let i = end - 1; i >= start && suffix.length < 8; i--) {
      if (!/\s/.test(text[i])) suffix = text[i] + suffix;
    }
    if (!_possibleBase64Text(prefix, true, false) || !_possibleBase64Text(suffix, false, true)) {
      return;
    }
  } else if (oversizedFold) {
    // A word can be removed only at an edge and only if the rest still
    // contains complete quartets. Never use an interior word or a binary
    // byte at the opposite edge as evidence of surrounding prose.
    const first = /^([A-Za-z]{4,32})\s/.exec(encodedText)?.[1];
    const last = /\s([A-Za-z]{4,32})$/.exec(encodedText)?.[1];
    if (
      first &&
      first.length % 4 === 0 &&
      _base64Word(first) &&
      !_possibleBase64Text(first, true, false)
    )
      return;
    if (
      last &&
      last.length % 4 === 0 &&
      _base64Word(last) &&
      !_possibleBase64Text(last, false, true)
    )
      return;
  }
  _checkDecodedSize('Base64', bytes);
  const decodedText = _decodeBytes(encodedText.replace(/\s+/g, ''), 'base64');
  return decodedText ? { start, end, encodedText, decodedText } : undefined;
}

// An ordinary word can sit on either side of a fold without punctuation.
// Keep both readings of each ambiguous edge, including the one that keeps
// the entire run. This bounds the work to at most four scans of each run.
function* _foldedBase64Candidates(
  text: string,
  start: number,
  end: number,
  length: number,
  allWords: boolean
): Generator<EncodedCandidate> {
  const whole = _base64Candidate(text, start, end, length, allWords);
  if (whole) yield whole;

  const run = text.slice(start, end);
  const first = /^([A-Za-z]{1,32})\s+/.exec(run);
  const last = /\s([A-Za-z]{1,32})$/.exec(run);
  let lastEnd = end;
  if (last && _base64Word(last[1])) {
    lastEnd = start + last.index;
    while (lastEnd > start && /\s/.test(text[lastEnd - 1])) lastEnd--;
    const candidate = _base64Candidate(text, start, lastEnd, length - last[1].length, allWords);
    if (candidate) yield candidate;
  }
  if (first && _base64Word(first[1])) {
    const next = start + first[0].length;
    const remaining = length - first[1].length;
    const candidate = _base64Candidate(text, next, end, remaining, allWords);
    if (candidate) yield candidate;
    if (last && _base64Word(last[1])) {
      const inner = _base64Candidate(text, next, lastEnd, remaining - last[1].length, allWords);
      if (inner) yield inner;
    }
  }
}

// Check standalone tokens and each adjacent pair independently of surrounding
// prose. For longer folds, use ordinary words as boundaries. Count payload
// characters without copying whitespace or retaining a list of fragments.
function* _base64Candidates(text: string, linesOnly = false): Generator<EncodedCandidate> {
  const separator = linesOnly ? /^[^\S\r\n]*(?:\r\n?|\n)[^\S\r\n]*$/ : /^\s+$/;
  let start = 0;
  let end = 0;
  let previousLength = 0;
  let length = 0;
  let parts = 0;
  let labeled = false;
  let allWords = true;

  // Word boundaries help find text next to prose. Binary data can contain
  // those same words, so retain the full run for a separate size check.
  let runStart = 0;
  let runLength = 0;
  let runAllWords = true;
  function* finishRun() {
    if (parts > 2) {
      yield* _foldedBase64Candidates(text, start, end, length, allWords);
    }
    if (runLength !== length && runLength * 3 > MAX_DECODED_BYTES * 4) {
      yield* _foldedBase64Candidates(text, runStart, end, runLength, runAllWords);
    }
  }

  for (let cursor = 0; cursor < text.length; ) {
    const index = cursor;
    while (cursor < text.length && BASE64_ALPHABET[text.charCodeAt(cursor)]) cursor++;
    // Padding can follow the payload or appear alone after a fold.
    const paddingLimit = cursor + 2;
    while (cursor < paddingLimit && text[cursor] === '=') cursor++;
    if (cursor === index) {
      cursor++;
      continue;
    }
    const tokenLength = cursor - index;
    const folded =
      previousLength &&
      (text[end - 1] !== '=' || (tokenLength === 1 && text[index] === '=')) &&
      separator.test(text.slice(end, index));
    // Padding, digits and symbols are never prose. If the split falls
    // inside a quartet, neither piece is a complete standalone payload.
    const word = _base64Word(text, index, cursor);

    if (folded && !linesOnly) {
      const pair = _base64Candidate(
        text,
        end - previousLength,
        cursor,
        previousLength + tokenLength
      );
      if (pair) yield pair;
    }
    // A word-shaped fragment may itself be Base64. Probe the complete
    // quartets inside it at this run's alignment before splitting the run.
    const preceding = folded ? length : 0;
    if (!preceding) labeled = !!_base64Label(text, index);
    const skip = (4 - (preceding % 4)) % 4;
    const complete = tokenLength - ((tokenLength - skip) % 4);
    const boundary =
      !labeled &&
      !linesOnly &&
      word &&
      (folded || /\s/.test(text[cursor])) &&
      complete > skip &&
      !_possibleBase64Text(text.slice(index + skip, index + complete), !preceding, false);
    if (!folded) {
      yield* finishRun();
      runStart = index;
      runLength = 0;
      runAllWords = true;
    } else if (boundary && parts > 2) {
      yield* _foldedBase64Candidates(text, start, end, length, allWords);
    }
    runLength += tokenLength;
    runAllWords &&= word;
    if (!folded || boundary) {
      length = 0;
      parts = 0;
      allWords = true;
    }

    end = cursor;
    previousLength = tokenLength;
    if (!linesOnly) {
      const single = _base64Candidate(text, index, end, tokenLength);
      if (single) yield single;
    }
    if (!boundary) {
      if (!length) start = index;
      length += tokenLength;
      allWords &&= word;
      parts++;
    }
  }
  yield* finishRun();
}

// Call only after checking the decoded byte count of the entire token.
function _urlCandidate(start: number, encodedText: string): EncodedCandidate {
  // Form decoding treats invalid UTF-8 as a separator instead of losing
  // valid addresses elsewhere in the same candidate.
  const decodedText = new URLSearchParams(`v=${encodedText}`).get('v') ?? '';
  const candidate: EncodedCandidate = {
    start,
    end: start + encodedText.length,
    encodedText,
    decodedText,
  };
  // A path may contain literal plus signs that a form treats as spaces.
  if (encodedText.includes('+')) {
    candidate.literalPlus =
      new URLSearchParams(`v=${encodedText.replace(/\+/g, '%2B')}`).get('v') ?? '';
  }
  return candidate;
}

// Restore original boundaries within an already size-checked mixed token.
// Keep escapes intact and decode each piece once. Record the corresponding
// source offsets so an unrelated label or suffix can stay outside the mask.
function _urlWithBoundaries(
  candidate: EncodedCandidate,
  boundaries?: Uint8Array
): EncodedCandidate | undefined {
  const { start, end, encodedText } = candidate;
  if (!boundaries?.subarray(start + 1, end).includes(1)) return;
  const offsets = new Map<number, number>();
  const decoded: string[] = [];
  const literal: string[] = [];
  let from = 0;
  let length = 0;
  for (let i = 0; i < encodedText.length; ) {
    i += encodedText[i] === '%' ? 3 : 1;
    if (i < encodedText.length && !boundaries[start + i]) continue;
    const part = _urlCandidate(start + from, encodedText.slice(from, i));
    decoded.push(part.decodedText);
    literal.push(part.literalPlus ?? part.decodedText);
    length += normalizePii(part.decodedText).length;
    offsets.set(length, start + i);
    from = i;
  }
  if (decoded.length === 1) return;
  const result = { ...candidate, decodedText: decoded.join('\u2063'), boundaries: offsets };
  if (candidate.literalPlus) result.literalPlus = literal.join('\u2063');
  return result;
}

// Keep the previously supported runs of three or more escapes. Adjacent
// literals can complete a mixed value or erase a word boundary.
function* _escapedRuns(candidate: EncodedCandidate) {
  const raw = candidate.encodedText;
  const part = (start: number, end: number) =>
    _urlCandidate(candidate.start + start, raw.slice(start, end));

  let previousEnd = 0;
  for (const match of raw.matchAll(/((?:%[0-9A-Fa-f]{2})+)[\w.@-]*/g)) {
    const start = match.index;
    const end = start + match[1].length;
    const right = start + match[0].length;
    let left = start;
    while (left > previousEnd && raw[left - 1] !== '+') left--;
    previousEnd = end;
    if (match[1].length < 9 || (start === 0 && end === raw.length)) continue;
    yield {
      run: part(start, end),
      hasSuffix: right > end,
      suffix: right > end && (start > 0 || right < raw.length) ? part(start, right) : undefined,
      prefix: left < start && (left > 0 || end < raw.length) ? part(left, end) : undefined,
    };
  }
}

function* _findEncodedCandidates(text: string): Generator<EncodedCandidate> {
  for (const match of text.matchAll(HEX_PATTERN)) {
    const encodedText = match[0];
    if (encodedText.length % 2 !== 0) continue;
    _checkDecodedSize('Hex', encodedText.length / 2);
    const decodedText = _decodeBytes(encodedText, 'hex');
    if (decodedText) {
      yield { start: match.index, end: match.index + encodedText.length, encodedText, decodedText };
    }
  }

  yield* _base64Candidates(text);
  // A line-wrapped payload can be adjacent to multiple words. Also inspect
  // consecutive single line breaks without absorbing prose or blank lines.
  if (/[\r\n]/.test(text)) yield* _base64Candidates(text, true);

  // A valid %HH escape and a literal ASCII character each represent one
  // byte. Malformed escapes delimit matches within a URL component.
  const percentEscape = /%[0-9A-Fa-f]{2}/y;
  const literal = /[A-Za-z0-9._@+-]+/y;
  // Outside URLs count the characters encodeURIComponent can leave
  // unescaped, along with literal @ and + in mixed addresses.
  const componentLiteral = /[A-Za-z0-9._@+!~*'()-]+/y;
  // Within a serialized URL, count printable ASCII until that component's
  // delimiter. For example, / separates path segments but is query data.
  const urlLiteral = (delimiters: string) =>
    new RegExp(`[^\\x00-\\x20\\x7f-\\uffff"<>%${delimiters}]+`, 'y');
  const pathLiteral = urlLiteral('/?#');
  const queryLiteral = urlLiteral('&=#');
  const valueLiteral = urlLiteral('&#');
  const fragmentLiteral = urlLiteral('');
  const dataHeader = /data:[^:,\s<>]*,/iy;
  const dataLiteral = urlLiteral('#');
  let payloadStart = -1;
  function scan(start: number, characters: RegExp) {
    let i = start;
    let escapes = 0;
    while (i < text.length) {
      characters.lastIndex = i;
      if (characters.test(text)) i = characters.lastIndex;
      percentEscape.lastIndex = i;
      if (!percentEscape.test(text)) {
        // URL setters can preserve a literal percent sign. Count it in
        // the component before splitting it for matching.
        if (text[i] === '%' && characters !== literal && characters !== componentLiteral) {
          i++;
          continue;
        }
        break;
      }
      escapes++;
      i += 3;
    }
    return { end: i, escapes };
  }
  function checkSize(start: number, end: number, escapes: number) {
    // Count terminal periods in explicit URL components and when the
    // encoded value occupies the whole input. Only trim them in prose.
    if (
      (start > 0 || end < text.length) &&
      start !== payloadStart &&
      !/[=/?#&]/.test(text[start - 1]) &&
      !/[=/?#&]/.test(text[end])
    ) {
      while (text[end - 1] === '.') end--;
      // Preserve balanced prose punctuation around a standalone value.
      if (text[start] === '(' || text[start] === "'") {
        const close = text[start] === '(' ? ')' : "'";
        const last = text[end - 1] === '!' ? end - 2 : end - 1;
        if (text[last] === close) {
          start++;
          end = last;
        }
      }
    }
    _checkDecodedSize('URL', end - start - 2 * escapes);
  }
  for (let i = 0; i < text.length; ) {
    const start = i;
    const previous = text[start - 1];
    let characters = componentLiteral;
    if (previous === '/') characters = pathLiteral;
    if (/[?&]/.test(previous)) characters = queryLiteral;
    if (previous === '=') characters = valueLiteral;
    if (previous === '#') characters = fragmentLiteral;
    // The first comma in a data URI separates the media type and its
    // parameters from the payload. Continue inspecting metadata separately.
    if (characters === componentLiteral && start > payloadStart) {
      dataHeader.lastIndex = start;
      if (dataHeader.test(text)) payloadStart = dataHeader.lastIndex;
    }
    if (start < payloadStart) characters = componentLiteral;
    if (start === payloadStart) characters = dataLiteral;
    const { end, escapes } = scan(start, characters);
    i = end + 1;
    if (!escapes) continue;
    // Check the complete component before splitting it into potential matches.
    checkSize(start, end, escapes);
    // Keep independent matches separated by punctuation in both URL values
    // and ordinary prose. Check each token before copying it.
    for (let offset = start; offset < end; ) {
      const part = scan(offset, literal);
      if (part.escapes) {
        checkSize(offset, part.end, part.escapes);
        let last = part.end;
        if (text[offset - 1] !== '=') {
          while (text[last - 1] === '.') last--;
        }
        yield _urlCandidate(offset, text.slice(offset, last));
      }
      offset = part.end + 1;
    }
  }
}

function _mergeDetectionSets(
  plain: Record<string, Set<string>>,
  encoded: Record<string, Set<string>>
): Record<string, Set<string>> {
  const merged: Record<string, Set<string>> = {};

  for (const [entity, values] of Object.entries(plain)) {
    if (!values || values.size === 0) {
      continue;
    }
    merged[entity] = new Set(values);
  }

  for (const [entity, values] of Object.entries(encoded)) {
    if (!values || values.size === 0) {
      continue;
    }
    if (!merged[entity]) {
      merged[entity] = new Set();
    }
    for (const value of values) {
      merged[entity].add(value);
    }
  }

  return merged;
}

function _convertSetsToArrays(mapping: Record<string, Set<string>>): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [entity, values] of Object.entries(mapping)) {
    if (!values || values.size === 0) {
      continue;
    }
    result[entity] = Array.from(values);
  }
  return result;
}

/**
 * Convert detection results to a GuardrailResult for reporting.
 *
 * @param detection Results of the PII scan
 * @param config Original detection configuration
 * @param name Name for the guardrail in result metadata
 * @param text Original input text for scrubbing
 * @returns Includes masked text and respects block setting for tripwire
 */
function _asResult(
  detection: PiiDetectionResult,
  config: PIIConfig,
  name: string,
  text: string
): GuardrailResult {
  const mergedMapping = _mergeDetectionSets(detection.plainMapping, detection.encodedMapping);
  const detectedEntities = _convertSetsToArrays(mergedMapping);
  let folded: Record<string, string> | undefined;
  for (const [entity, values] of Object.entries(detection.encodedMapping)) {
    for (const value of values) {
      if (!value.includes(' ')) continue;
      folded ??= {};
      folded[value] = `<${entity}>`;
    }
  }
  if (folded) foldedPii.set(detectedEntities, folded);
  const hasPii = Object.keys(detectedEntities).length > 0;

  const checkedText = maskPii(text, detection.normalizedText, detection.spans);

  return {
    // Incomplete encoded analysis must block even in masking mode.
    tripwireTriggered: Boolean(detection.encodedAnalysisError) || (config.block && hasPii),
    info: {
      guardrail_name: name,
      detected_entities: detectedEntities,
      entity_types_checked: config.entities,
      checked_text: checkedText,
      block_mode: config.block,
      pii_detected: hasPii,
      ...(detection.encodedAnalysisError
        ? { encoded_analysis_incomplete: true, error: detection.encodedAnalysisError.message }
        : {}),
    },
  };
}

/**
 * Deprecated PII entities that have high false positive rates.
 */
const DEPRECATED_ENTITIES = new Set([PIIEntity.NRP, PIIEntity.PERSON]);

/**
 * Track which deprecation warnings have been shown to avoid spam.
 */
const shownDeprecationWarnings = new Set<string>();

/**
 * Clear deprecation warning cache. FOR TESTING ONLY.
 * @internal
 */
export function _clearDeprecationWarnings(): void {
  shownDeprecationWarnings.clear();
}

/**
 * Warn users about deprecated PII entities with high false positive rates.
 *
 * @param entities The list of entities being checked
 */
function _warnDeprecatedEntities(entities: PIIEntity[]): void {
  const deprecated = entities.filter((entity) => DEPRECATED_ENTITIES.has(entity));

  for (const entity of deprecated) {
    if (shownDeprecationWarnings.has(entity)) {
      continue;
    }

    shownDeprecationWarnings.add(entity);

    const description =
      entity === PIIEntity.NRP
        ? 'NRP matches any two consecutive words'
        : 'PERSON matches any two capitalized words';

    console.warn(
      `[openai-guardrails-js] DEPRECATION: PIIEntity.${entity} removed from defaults (${description}).\n` +
        `  A more robust implementation will be released in a future version.\n` +
        `  To suppress: remove PIIEntity.${entity} from config. See: https://github.com/openai/openai-guardrails-js/issues/47`
    );
  }
}

/**
 * Async guardrail check_fn for PII entity detection in text.
 *
 * Analyzes text for any configured PII entity types and reports results. If
 * any entity is detected, the tripwire is triggered unless scrubbing is enabled.
 *
 * @param ctx Guardrail runtime context (unused)
 * @param data The input text to scan
 * @param config Guardrail configuration for PII detection
 * @returns Indicates if any PII was found, and the findings
 * @throws Error if input text is empty or null
 */
export const pii: CheckFn<Record<string, unknown>, string, PIIConfig> = async (
  _ctx,
  data,
  config
): Promise<GuardrailResult> => {
  // Warn about deprecated entities
  _warnDeprecatedEntities(config.entities);

  const result = _detectPii(data, config);
  return _asResult(result, config, 'Contains PII', data);
};

// Auto-register this guardrail with the default registry
defaultSpecRegistry.register(
  'Contains PII',
  pii,
  'Checks that the text does not contain personally identifiable information (PII) such as SSNs, phone numbers, credit card numbers, etc., based on configured entity types.',
  'text/plain',
  PIIConfigRequired,
  undefined,
  { engine: 'Regex' }
);

/**
 * Secret key detection guardrail module.
 *
 * This module provides functions and configuration for detecting potential API keys,
 * secrets, and credentials in text. It includes entropy and diversity checks, pattern
 * recognition, and a guardrail check_fn for runtime enforcement.
 */

import { runInNewContext } from 'node:vm';
import { z } from 'zod';
import { defaultSpecRegistry } from '../registry';
import type { CheckFn, GuardrailResult } from '../types';

const MASK = '<SECRET>';
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_DETECTIONS = 100_000;
const MAX_REPEAT_COMPARISONS = 8 * 1024 * 1024;
const MAX_PATTERNS = 32;
const MAX_PATTERN_LENGTH = 1024;
const PATTERN_TIMEOUT_MS = 50;

function validPatterns(patterns: string[]): boolean {
  if (patterns.length > MAX_PATTERNS) return false;
  try {
    for (const source of patterns) {
      if (source.length > MAX_PATTERN_LENGTH) return false;
      new RegExp(source);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Configuration for secret key and credential detection.
 */
export const SecretKeysConfig = z.object({
  /** Detection sensitivity level */
  threshold: z.enum(['strict', 'balanced', 'permissive']).default('balanced'),
  /** Optional list of custom regex patterns to check for secrets */
  custom_regex: z
    .array(z.string())
    .refine(validPatterns, 'Invalid or oversized custom regex configuration')
    .optional(),
});

export type SecretKeysConfig = z.infer<typeof SecretKeysConfig>;

/**
 * Context requirements for the secret keys guardrail.
 */
export const SecretKeysContext = z.object({});

export type SecretKeysContext = z.infer<typeof SecretKeysContext>;

/**
 * Match keys at lexical boundaries. Retain dotted segments, URL escapes and
 * padding while stopping at surrounding punctuation.
 */
const KEY_PREFIX = /(?:key-|[sp]k[-_]|ghp_|AKIA|xox|SG\.|hf_|api-|apikey-|token-|secret-|SHA:)/u;
const KEY_TAIL = /[\p{L}\p{M}\p{N}_.%+~-]*=*/uy;
const EMBEDDED_PREFIX = new RegExp(KEY_PREFIX.source, 'gu');
const NUMERIC_KEY_SUFFIX = new RegExp(`(?:^|[-_])${KEY_PREFIX.source}\\d+$`, 'u');
const URL_SCHEME = /https?:\/\//i;
const URL_PARTS = /https?:\/\/([^/?#]*)(.*)/i;
const URL_COMPONENT = /[^/?#@&=]+/g;
const PREFIXED_KEY = new RegExp(
  `(?<![a-zA-Z0-9])(?<![a-zA-Z0-9][_-])(${KEY_PREFIX.source})${KEY_TAIL.source}`,
  'gu'
);
const BEARER = /(?:^|[^a-z0-9])Bearer$/i;

/**
 * File extensions to ignore when strict_mode is False.
 */
const ALLOWED_EXTENSIONS = [
  '.py',
  '.js',
  '.html',
  '.css',
  '.json',
  '.md',
  '.txt',
  '.csv',
  '.xml',
  '.yaml',
  '.yml',
  '.ini',
  '.conf',
  '.config',
  '.log',
  '.sql',
  '.sh',
  '.bat',
  '.dll',
  '.so',
  '.dylib',
  '.jar',
  '.war',
  '.php',
  '.rb',
  '.go',
  '.rs',
  '.ts',
  '.jsx',
  '.vue',
  '.cpp',
  '.c',
  '.h',
  '.cs',
  '.fs',
  '.vb',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
];

/**
 * Configuration presets for different sensitivity levels.
 */
const CONFIGS: Record<
  string,
  {
    min_length: number;
    min_entropy: number;
    min_diversity: number;
    strict_mode: boolean;
  }
> = {
  strict: {
    min_length: 10,
    min_entropy: 3.0, // Lowered from 3.5 to be more reasonable
    min_diversity: 2,
    strict_mode: true,
  },
  balanced: {
    min_length: 10, // Lowered to catch more common keys
    min_entropy: 3.8,
    min_diversity: 3,
    strict_mode: false,
  },
  permissive: {
    min_length: 20,
    min_entropy: 3.5,
    min_diversity: 2, // Lowered from 3 to be more reasonable
    strict_mode: false,
  },
};

/**
 * Calculate the Shannon entropy of a string.
 */
function entropy(s: string): number {
  if (s.length === 0) return 0;

  const counts: Record<string, number> = {};
  for (const c of s) {
    counts[c] = (counts[c] || 0) + 1;
  }

  let entropy = 0;
  for (const count of Object.values(counts)) {
    const probability = count / s.length;
    entropy -= probability * Math.log2(probability);
  }

  return entropy;
}

function looksRandom(s: string, cfg: (typeof CONFIGS)[string]): boolean {
  if (s.length < cfg.min_length) return false;
  const diversity = [
    s !== s.toUpperCase(),
    s !== s.toLowerCase(),
    /\d/.test(s),
    /\W/.test(s),
  ].filter(Boolean).length;
  return diversity >= cfg.min_diversity && entropy(s) >= cfg.min_entropy;
}

function hasAllowedExtension(value: string): boolean {
  return ALLOWED_EXTENSIONS.includes(value.slice(value.lastIndexOf('.')).toLowerCase());
}

// Word-separated paths can score highly from separators and a version
// suffix. Permit title case but keep checking mixed-case credentials.
function normalizedWordPath(component: string): string | undefined {
  // Components are already split at fragments. Ignore emphasis within a word.
  const normalized = component.replace(/\*/g, '');
  const part = unwrappedValue(normalized);
  const stem = hasAllowedExtension(part) ? part.slice(0, part.lastIndexOf('.')) : part;
  // A second word or a version suffix must follow the first word.
  if (
    /[-_]/.test(stem) &&
    /^[A-Z]?[a-z]+(?:[-_][A-Z]?[a-z]+)*(?:[-_][vV]?\d+(?:\.\d+)*)?$/.test(stem)
  )
    return normalized;
  return undefined;
}

// A marker in or after a prefix can leave just the prefix in the raw token.
// Retaining that prefix alone would mask unrelated words such as "task-list".
function rememberKey(
  credentials: Set<string>,
  text: string,
  start: number,
  prefix: string,
  end: number
): boolean {
  if (end <= start + prefix.length && /[*#]/.test(text[end])) return false;
  rememberValue(credentials, text.slice(start, end));
  return true;
}

// Joining a split prefix can also erase the separator after its value.
// These original tails are disjoint because each stops at the next marker.
function captureOriginalTail(
  credentials: Set<string>,
  original: string,
  offsets: Uint32Array,
  start: number,
  prefix: string,
  includeEmphasis: boolean
) {
  const rawStart = offsets[start];
  const rawEnd = offsets[start + prefix.length] ?? original.length;
  const split = rawEnd - rawStart > prefix.length;
  const crossesFragment = split && original.slice(rawStart, rawEnd).includes('#');
  if (split && (includeEmphasis || crossesFragment)) {
    KEY_TAIL.lastIndex = rawEnd;
    KEY_TAIL.test(original);
    if (KEY_TAIL.lastIndex > rawEnd) {
      rememberValue(credentials, prefix + original.slice(rawEnd, KEY_TAIL.lastIndex));
    }
  }
  return { rawEnd, crossesFragment };
}

/**
 * Capture the same values that identify the token, including every matching
 * URL component. A single token can contain more than one credential.
 */
function collectCredentials(
  variants: string[],
  cfg: (typeof CONFIGS)[string],
  credentials: Set<string>,
  alreadyMatched: boolean,
  budget: { remaining: number }
): boolean | undefined {
  const candidate = variants[variants.length - 1];
  const exemptUrl =
    !cfg.strict_mode && /^https?:\/\/[a-zA-Z0-9.-][a-zA-Z0-9./_-]*$/i.test(candidate);
  const original = variants[0];
  let found = alreadyMatched;
  let urlSource = original;
  let originalOffsets: Uint32Array | undefined;
  const scheme = original !== candidate && URL_SCHEME.exec(candidate);
  if (scheme || (original !== candidate && KEY_PREFIX.test(candidate))) {
    originalOffsets = new Uint32Array(candidate.length);
    let offset = 0;
    for (let i = 0; i < original.length; i++) {
      if (original[i] !== '#' && original[i] !== '*') originalOffsets[offset++] = i;
    }
  }
  if (scheme && originalOffsets) {
    // Restore only the scheme. Preserve separators and fragment boundaries
    // in the rest of the URL for component scanning and repeat masking.
    const start = originalOffsets[scheme.index];
    const end = originalOffsets[scheme.index + scheme[0].length - 1] + 1;
    if (end - start !== scheme[0].length) {
      urlSource = original.slice(0, start) + scheme[0] + original.slice(end);
    }

    // A component can start with a split key even when its joined form
    // looks like a word path. Recover boundaries erased by fragment markers.
    for (const { 0: prefix, index } of candidate.matchAll(EMBEDDED_PREFIX)) {
      const previous = index === 0 ? 0 : originalOffsets[index - 1] + 1;
      const markers = original.slice(previous, originalOffsets[index]);
      if (index && !/[/?@&=:]/.test(candidate[index - 1]) && !markers.includes('#')) continue;
      captureOriginalTail(credentials, original, originalOffsets, index, prefix, true);
      found = true;
    }
  }
  let urlForms: Set<string> | undefined;
  for (const token of variants) {
    // Preserve fragment boundaries when normalizing emphasis inside URLs.
    const urlToken = token === original ? urlSource : urlSource.replace(/\*/g, '');
    const url = URL_PARTS.exec(urlToken);
    // Emphasis within an ordinary path must not create a key boundary.
    // Still inspect the normalized word for a genuine component-start key.
    const prefixText =
      url && !cfg.strict_mode && token.includes('*')
        ? urlToken.replace(URL_COMPONENT, (part) => normalizedWordPath(part) ?? part)
        : token;
    // Removing emphasis can reveal a key at the start of a fragment. Keep
    // that form as well as the one with all formatting markers removed.
    const prefixForms =
      url && urlToken !== urlSource && urlToken !== prefixText
        ? [prefixText, urlToken]
        : [prefixText];
    for (const text of prefixForms) {
      for (const { 0: key, 1: prefix, index } of text.matchAll(PREFIXED_KEY)) {
        if (key === token && variants.length === 1) return true;
        rememberKey(credentials, text, index, prefix, index + key.length);
        if (!url && originalOffsets && text === candidate) {
          captureOriginalTail(credentials, original, originalOffsets, index, prefix, true);
        }
        found = true;
      }
    }

    if (!found && !exemptUrl && (cfg.strict_mode || !hasAllowedExtension(candidate))) {
      found = looksRandom(candidate, cfg);
    }

    if (url) {
      urlForms ??= new Set<string>();
      urlForms.add(urlToken);
    }
    if (!url && !found) continue;
    // Keep complete URL components. For other matched tokens also capture
    // values inside wrappers such as JSON and assignments.
    const userInfo = url ? url[1].slice(0, url[1].lastIndexOf('@') + 1) : '';
    const components = url ? userInfo + url[2] : '';
    const pathEnd = components.search(/[?#]/);
    const parts = url ? components.matchAll(/[^/?#:@&=]+/g) : token.matchAll(/[\w.%+~-]+=*/g);
    for (const { 0: part, index } of parts) {
      if (part === token) continue;
      // Keep word paths and ordinary anchors exempt. A fragment containing
      // a key prefix still needs checking even if the whole URL is exempt.
      const inPath = !!url && index >= userInfo.length && (pathEnd === -1 || index < pathEnd);
      const ordinaryAnchor = exemptUrl && !KEY_PREFIX.test(part);
      if (!cfg.strict_mode && (inPath || ordinaryAnchor) && normalizedWordPath(part)) continue;
      if (looksRandom(part, cfg)) {
        rememberValue(credentials, part);
        found = true;
      }
    }
  }

  // A filename in the query must not exempt a key in the path. Check the
  // whole URL once and retain every embedded value for repeat masking.
  if (urlForms && KEY_PREFIX.test(candidate)) {
    const inspectUrl = found || looksRandom(candidate, cfg);
    const joinedFragment = !urlForms.has(candidate);
    urlForms.add(candidate);
    for (const urlText of urlForms) {
      // A hostname can resemble a versioned filename. Never exempt the
      // authority from the whole-URL prefix check.
      const url = URL_PARTS.exec(urlText);
      const pathStart = url ? urlText.length - url[2].length : 0;
      const queryStart = urlText.indexOf('?', pathStart);
      const fragmentStart = urlText.indexOf('#', pathStart);
      // Keep colons intact for the SHA: prefix.
      for (const { 0: part, index } of urlText.matchAll(URL_COMPONENT)) {
        // The '=' survives joining split keys even when '#' is removed.
        // A filename in another parameter cannot exempt a numeric key.
        const assigned = urlText[index - 1] === '=';
        const numericKey = assigned && NUMERIC_KEY_SUFFIX.test(part);
        if (!inspectUrl && !numericKey) continue;
        // A detected component can resemble a versioned path. Always keep
        // its embedded keys, including those in fragment values.
        if (
          !numericKey &&
          index >= pathStart &&
          !credentials.has(part) &&
          normalizedWordPath(part)
        ) {
          const inQuery =
            queryStart !== -1 &&
            index > queryStart &&
            (fragmentStart === -1 || index < fragmentStart);
          if (!found || !(inQuery || assigned) || hasAllowedExtension(part)) continue;
        }
        let end = 0;
        let retained = false;
        for (const { 0: prefix, index: start } of part.matchAll(EMBEDDED_PREFIX)) {
          const afterPrefix = start + prefix.length;
          // An incidental prefix (as in "task-accesstoken-...") may precede the
          // actual key. Share the tail scan and bound overlapping suffix work,
          // including markers omitted from the normalized URL.
          const nested = start < end;
          if (afterPrefix > end) {
            KEY_TAIL.lastIndex = afterPrefix;
            KEY_TAIL.test(part);
            end = KEY_TAIL.lastIndex;
          }
          if (nested) {
            budget.remaining -=
              originalOffsets && urlText === candidate
                ? originalOffsets[index + end - 1] + 1 - originalOffsets[index + start]
                : end - start;
            if (budget.remaining < 0) return undefined;
          }
          if (originalOffsets && urlText === candidate) {
            const { rawEnd, crossesFragment } = captureOriginalTail(
              credentials,
              original,
              originalOffsets,
              index + start,
              prefix,
              found || !joinedFragment
            );
            if (joinedFragment && !crossesFragment && !numericKey) {
              // Use the complete key tail so punctuation next to a fragment
              // marker cannot truncate a credential or its repeated value.
              const value = original.slice(rawEnd, originalOffsets[index + end - 1] + 1);
              if (!value.includes('#') || !/[a-zA-Z]/.test(value) || !/\d/.test(value)) {
                continue;
              }
              // Preserve ordinary named anchors and numeric anchors after
              // an incidental prefix inside a word, such as task-list#123.
              const fragment = value.replace(/\*/g, '');
              const boundary = fragment.indexOf('#');
              const stem = fragment.slice(0, boundary);
              const versionOrFile = /\d\.\d/.test(stem) || hasAllowedExtension(stem);
              if ((versionOrFile || /^[a-z]/i.test(stem)) && normalizedWordPath(prefix + stem)) {
                const anchor = fragment.slice(boundary).replace(/^#+/, '');
                if (/^[a-z]+\d*$/i.test(anchor) || normalizedWordPath(anchor)) continue;
                if ((versionOrFile || !/[-_]/.test(part[start - 1])) && /^\d+$/.test(anchor)) {
                  continue;
                }
              }
              // The next marker can separate two keys in the same component.
              rememberValue(credentials, prefix + value.split(/[*#]+/, 2).join(''));
            }
          }

          if (rememberKey(credentials, urlText, index + start, prefix, index + end)) {
            retained = true;
          }
          found = true;
        }
        if (retained) rememberValue(credentials, part);
      }
    }
  }
  return found;
}

function unwrappedValue(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && /[\p{Quotation_Mark}\p{Ps}\p{Pi}<`*_~]/u.test(value[start])) start++;
  while (
    end > start &&
    /[\p{Quotation_Mark}\p{Pe}\p{Pf}\p{Terminal_Punctuation}>`*_~…]/u.test(value[end - 1])
  )
    end--;
  return value.slice(start, end);
}

function rememberValue(credentials: Set<string>, value: string): void {
  // Keep the original and also match repeats without Markdown or punctuation.
  credentials.add(value);
  const unwrapped = unwrappedValue(value);
  if (unwrapped && unwrapped !== value) credentials.add(unwrapped);
}

// Keep the original first and the normalized form last, avoiding duplicate work.
function tokenVariants(token: string): string[] {
  const normalized = token.replace(/[*#]/g, '');
  return normalized === token ? [token] : [token, normalized];
}

/**
 * Run the full custom scan under one deadline. Only fixed code runs in the VM.
 * Patterns and input are data, never script source.
 */
function markCustomMatches(
  text: string,
  patterns: string[],
  mask: Uint8Array,
  credentials: Set<string>
): boolean {
  // A repeat may omit markers inside a partial match. Keep both spellings
  // before the mask is expanded to include the rest of the token.
  function rememberMatchPart(value: string) {
    for (const variant of tokenVariants(value)) {
      if (variant) rememberValue(credentials, variant);
    }
  }

  // A match can consume the next credential's label. Restart after its
  // first character. Even a contained match may recur without its label.
  // Bound repeated work even for greedy expressions under the VM deadline.
  let remaining = MAX_REPEAT_COMPARISONS;
  function* matches(regex: RegExp, input: string) {
    regex.lastIndex = 0;
    let covered = 0;
    for (let match = regex.exec(input); match; match = regex.exec(input)) {
      remaining -= match[0].length;
      if (remaining < 0) throw new Error('Custom pattern scan limit exceeded');
      yield { match, overlap: match.index < covered };
      covered = Math.max(covered, regex.lastIndex);
      regex.lastIndex = match.index + 1;
    }
  }

  for (const source of patterns) {
    const regex = new RegExp(source, 'g');
    const zeroWidth = new Set<number>();
    for (const { match, overlap } of matches(regex, text)) {
      if (!match[0]) {
        // An overlapping assertion or a different alternative at the
        // same offset cannot establish a safe range. Treat any pipe as
        // a potential alternative without trying to parse regex syntax.
        if (overlap || source.includes('|')) return false;
        zeroWidth.add(match.index);
        continue;
      }
      for (const [value] of match[0].matchAll(/\S+/g)) rememberMatchPart(value);
      mask.fill(1, match.index, match.index + match[0].length);
    }

    // Preserve anchored patterns and marker normalization for individual tokens.
    for (const { 0: token, index } of text.matchAll(/\S+/g)) {
      let matched = false;
      for (const candidate of tokenVariants(token)) {
        for (const { match, overlap } of matches(regex, candidate)) {
          matched = true;
          if (match[0]) {
            rememberMatchPart(match[0]);
          } else if (!overlap && candidate === token) {
            // Overlaps can add secrets but cannot relax the assertion check.
            zeroWidth.delete(index + match.index);
          }
        }
      }
      if (matched) mask.fill(1, index, index + token.length);
    }
    // A full-text assertion alone gives no safe span to redact.
    if (zeroWidth.size) return false;
  }
  return true;
}

/**
 * A credential may also occur without its identifying context (e.g. a Bearer
 * value repeated elsewhere). Search only unmasked tokens and share the
 * comparison budget across original and normalized forms.
 */
function maskRepeats(
  text: string,
  mask: Uint8Array,
  credentials: Set<string>,
  remaining: number
): boolean {
  const lengths = [...new Set(Array.from(credentials, (value) => value.length))].sort(
    (a, b) => a - b
  );
  tokens: for (const { 0: token, index } of text.matchAll(/\S+/g)) {
    if (mask[index]) continue;
    for (const variant of tokenVariants(token)) {
      if (!variant) continue;
      for (const size of lengths) {
        if (size > variant.length) break;
        remaining -= (variant.length - size + 1) * size;
        if (remaining < 0) return false;
        for (let i = 0; i <= variant.length - size; i++) {
          if (credentials.has(variant.slice(i, i + size))) {
            mask.fill(1, index, index + token.length);
            continue tokens;
          }
        }
      }
    }
  }
  return true;
}

function blockedResult(): GuardrailResult {
  // Execution failures can be suppressed. An incomplete scan must still block.
  return {
    tripwireTriggered: true,
    info: {
      guardrail_name: 'Secret Keys',
      detected_secrets: [],
      masked_text: MASK,
      error: 'Secret Keys could not safely complete the scan',
    },
  };
}

function scanCustomPatterns(text: string, customRegex?: string[]) {
  if (text.length > MAX_INPUT_BYTES || Buffer.byteLength(text) > MAX_INPUT_BYTES) {
    return undefined;
  }

  // One byte per UTF-16 code unit lets overlapping matches share a single mask.
  const mask = new Uint8Array(text.length);
  const credentials = new Set<string>();
  if (customRegex?.length) {
    if (!validPatterns(customRegex)) return undefined;
    try {
      const complete = runInNewContext(
        'markCustomMatches(text, patterns, mask, credentials)',
        {
          markCustomMatches,
          text,
          patterns: customRegex,
          mask,
          credentials,
        },
        { timeout: PATTERN_TIMEOUT_MS }
      );
      if (!complete) return undefined;
    } catch {
      return undefined;
    }
  }

  return { mask, credentials };
}

/** @internal Apply bounded JSON patterns without scoring punctuation as entropy. */
export function blocksStructuredSecretPattern(text: string, patterns?: string[]): boolean {
  const scan = scanCustomPatterns(text, patterns);
  return !scan || scan.mask.includes(1);
}

function detectSecretKeys(
  text: string,
  cfg: (typeof CONFIGS)[string],
  customRegex?: string[]
): GuardrailResult {
  const scan = scanCustomPatterns(text, customRegex);
  if (!scan) return blockedResult();
  const { mask, credentials } = scan;
  const budget = { remaining: MAX_REPEAT_COMPARISONS };
  let bearerStart = -1;
  let hasUnmaskedTokens = false;
  for (const { 0: token, index } of text.matchAll(/\S+/g)) {
    const variants = tokenVariants(token);
    const candidate = variants[variants.length - 1];
    const end = index + token.length;
    const matched = bearerStart !== -1 || mask.subarray(index, end).includes(1);
    const detected = collectCredentials(variants, cfg, credentials, matched, budget);
    if (detected === undefined) return blockedResult();
    if (detected) {
      // A partial custom match must not expose the remainder of a credential.
      mask.fill(1, bearerStart === -1 ? index : bearerStart, end);
      for (const value of variants) {
        if (value) rememberValue(credentials, value);
        if (bearerStart !== -1) {
          // A formatting marker can also separate a Bearer value from a comment.
          const bearerValue = /[\w.+~/-]+=*/.exec(value);
          if (bearerValue) {
            const { 0: key, index: start } = bearerValue;
            const match = KEY_PREFIX.exec(unwrappedValue(candidate));
            const prefix = match?.index === 0 ? match[0] : '';
            rememberKey(credentials, value, start, prefix, start + key.length);
          }
        }
      }
    } else {
      hasUnmaskedTokens = true;
    }
    bearerStart = BEARER.test(candidate) ? index : -1;
  }
  if (
    hasUnmaskedTokens &&
    credentials.size &&
    !maskRepeats(text, mask, credentials, budget.remaining)
  ) {
    return blockedResult();
  }

  const secrets: string[] = [];
  const parts: string[] = [];
  let cursor = 0;
  let start = mask.indexOf(1);
  while (start !== -1) {
    if (secrets.length === MAX_DETECTIONS) return blockedResult();
    parts.push(text.slice(cursor, start), MASK);
    secrets.push(MASK);
    const end = mask.indexOf(0, start);
    cursor = end === -1 ? text.length : end;
    start = mask.indexOf(1, cursor);
  }
  parts.push(text.slice(cursor));

  return {
    tripwireTriggered: secrets.length > 0,
    info: {
      guardrail_name: 'Secret Keys',
      detected_secrets: secrets,
      masked_text: parts.join(''),
    },
  };
}

/**
 * Async guardrail function for secret key and credential detection.
 *
 * Scans the input for likely secrets or credentials (e.g., API keys, tokens)
 * using entropy, diversity, and pattern rules.
 *
 * @param _ctx Guardrail context (unused).
 * @param data Input text to scan.
 * @param config Configuration for secret detection.
 * @returns GuardrailResult indicating if secrets were detected, with findings in info.
 */
export const secretKeysCheck: CheckFn<SecretKeysContext, string, SecretKeysConfig> = async (
  _ctx,
  data,
  config
): Promise<GuardrailResult> => {
  const cfg = CONFIGS[config.threshold];
  return detectSecretKeys(data, cfg, config.custom_regex);
};

// Auto-register this guardrail with the default registry
defaultSpecRegistry.register(
  'Secret Keys',
  secretKeysCheck,
  'Checks that the text does not contain potential API keys, secrets, or other credentials',
  'text/plain',
  SecretKeysConfig as z.ZodType<SecretKeysConfig>,
  SecretKeysContext as z.ZodType<SecretKeysContext>,
  { engine: 'regex' }
);

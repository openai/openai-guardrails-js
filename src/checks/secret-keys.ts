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
const MARKED_VALUE = /[a-zA-Z0-9]+(?:[*#]+[a-zA-Z0-9]+)+/y;
const URL_SCHEME = /https?:\/\//i;
const PREFIXED_KEY = new RegExp(
  `(?<![a-zA-Z0-9])(?<![a-zA-Z0-9][_-])${KEY_PREFIX.source}${KEY_TAIL.source}`,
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
function isWordPath(component: string): boolean {
  // Components are already split at fragments. Ignore emphasis within a word.
  const part = unwrappedValue(component.replace(/\*/g, ''));
  const stem = hasAllowedExtension(part) ? part.slice(0, part.lastIndexOf('.')) : part;
  // A second word or a version suffix must follow the first word.
  return (
    /[-_]/.test(stem) && /^[A-Z]?[a-z]+(?:[-_][A-Z]?[a-z]+)*(?:[-_][vV]?\d+(?:\.\d+)*)?$/.test(stem)
  );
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
  let urlSource = original;
  if (original !== candidate && original.includes('#')) {
    const scheme = URL_SCHEME.exec(candidate);
    if (scheme && !URL_SCHEME.test(original.replace(/\*/g, ''))) {
      // Restore only through the scheme. Later markers can separate keys
      // or introduce a real fragment and must remain available for scanning.
      const end = scheme.index + scheme[0].length;
      let rawEnd = end;
      for (let i = 0; i < rawEnd; i++) {
        if (original[i] === '#' || original[i] === '*') rawEnd++;
      }
      urlSource = candidate.slice(0, end) + original.slice(rawEnd);
    }
  }
  let found = alreadyMatched;
  let urlForms: Set<string> | undefined;
  for (const token of variants) {
    for (const [key] of token.matchAll(PREFIXED_KEY)) {
      // The caller already retains whole tokens. A complete key needs no
      // further component scanning.
      if (key === token && variants.length === 1) return true;
      rememberValue(credentials, key);
      found = true;
    }

    if (!found && !exemptUrl && (cfg.strict_mode || !hasAllowedExtension(candidate))) {
      found = looksRandom(candidate, cfg);
    }

    // Preserve fragment boundaries when normalizing emphasis inside URLs.
    const urlToken = token === original ? urlSource : urlSource.replace(/\*/g, '');
    const url = /https?:\/\/([^/?#]*)(.*)/i.exec(urlToken);
    if (url) {
      urlForms ??= new Set<string>();
      urlForms.add(urlToken);
    }
    if (!url && !found) continue;
    // Keep complete URL components. For other matched tokens also capture
    // values inside wrappers such as JSON and assignments.
    const parts = url
      ? (url[1].slice(0, url[1].lastIndexOf('@') + 1) + url[2]).matchAll(/[^/?#:@&=]+/g)
      : token.matchAll(/[\w.%+~-]+=*/g);
    for (const [part] of parts) {
      if (part === token) continue;
      if (exemptUrl && isWordPath(part)) continue;
      if (looksRandom(part, cfg)) {
        rememberValue(credentials, part);
        found = true;
      }
    }
  }

  // A filename in the query must not exempt a key in the path. Check the
  // whole URL once and retain every embedded value for repeat masking.
  if (urlForms && KEY_PREFIX.test(candidate) && (found || looksRandom(candidate, cfg))) {
    const joinedFragment = !urlForms.has(candidate);
    let originalOffsets: Uint32Array | undefined;
    if (variants.length > 1) {
      originalOffsets = new Uint32Array(candidate.length);
      let offset = 0;
      for (let i = 0; i < original.length; i++) {
        if (original[i] !== '#' && original[i] !== '*') originalOffsets[offset++] = i;
      }
      urlForms.add(candidate);
    }
    for (const urlText of urlForms) {
      // Keep colons intact for the SHA: prefix.
      for (const { 0: part, index } of urlText.matchAll(/[^/?#@&=]+/g)) {
        if (isWordPath(part)) continue;
        let end = 0;
        for (const { 0: prefix, index: start } of part.matchAll(EMBEDDED_PREFIX)) {
          const afterPrefix = start + prefix.length;
          if (originalOffsets && urlText === candidate) {
            const rawStart = originalOffsets[index + start];
            // The next normalized offset skips markers both within the
            // prefix and immediately before its value.
            const rawEnd = originalOffsets[index + afterPrefix] ?? original.length;
            const split = rawEnd - rawStart > prefix.length;
            const crossesFragment = split && original.slice(rawStart, rawEnd).includes('#');
            if (split && (found || !joinedFragment || crossesFragment)) {
              // Joining a split prefix can also erase the next separator.
              // These original tails cannot overlap because each stops at
              // the first marker, including one in or after the next prefix.
              KEY_TAIL.lastIndex = rawEnd;
              KEY_TAIL.test(original);
              if (KEY_TAIL.lastIndex > rawEnd) {
                rememberValue(credentials, prefix + original.slice(rawEnd, KEY_TAIL.lastIndex));
              }
            }
            if (joinedFragment && !crossesFragment) {
              // Only join an anchor inside a mixed alphanumeric key value.
              // Requiring a word separator excludes incidental prefixes such
              // as "sk-" in "task-list" and keeps these value scans disjoint.
              if (!/[-_]/.test(part[start - 1])) continue;
              MARKED_VALUE.lastIndex = rawEnd;
              const value = MARKED_VALUE.exec(original)?.[0];
              if (!value?.includes('#') || !/[a-zA-Z]/.test(value) || !/\d/.test(value)) {
                continue;
              }
              // A word or version followed by a named anchor is still ordinary.
              if (/^(?:[a-z]+|v\d+)#+[a-z]+\d*$/i.test(value.replace(/\*/g, ''))) continue;
              // The next marker can separate two keys in the same component.
              rememberValue(credentials, prefix + value.split(/[*#]+/, 2).join(''));
            }
          }

          // An incidental prefix (as in "task-token-...") may precede the
          // actual key. Share the tail scan and bound overlapping suffix work.
          const nested = start < end;
          if (nested && !/[-_]/.test(part[start - 1])) continue;
          if (afterPrefix > end) {
            KEY_TAIL.lastIndex = afterPrefix;
            KEY_TAIL.test(part);
            end = KEY_TAIL.lastIndex;
          }
          if (nested) {
            budget.remaining -= end - start;
            if (budget.remaining < 0) return undefined;
          }
          // A marker before the value leaves only the bare prefix in this
          // form. The normalized form records the complete credential.
          if (end > afterPrefix || !/[*#]/.test(urlText[index + afterPrefix])) {
            rememberValue(credentials, part.slice(start, end));
          }
        }
        if (end) {
          rememberValue(credentials, part);
          found = true;
        }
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
  for (const source of patterns) {
    const regex = new RegExp(source, 'g');
    const zeroWidth = new Set<number>();
    for (const match of text.matchAll(regex)) {
      if (!match[0]) {
        zeroWidth.add(match.index);
        continue;
      }
      // Record the actual match before expanding it to whole tokens.
      for (const [value] of match[0].matchAll(/\S+/g)) rememberValue(credentials, value);
      mask.fill(1, match.index, match.index + match[0].length);
    }

    // Preserve anchored patterns and marker normalization for individual tokens.
    for (const { 0: token, index } of text.matchAll(/\S+/g)) {
      let matched = false;
      for (const candidate of tokenVariants(token)) {
        for (const match of candidate.matchAll(regex)) {
          matched = true;
          if (match[0]) {
            rememberValue(credentials, match[0]);
          } else if (candidate === token) {
            // Only original offsets can resolve a full-text assertion.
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

function detectSecretKeys(
  text: string,
  cfg: (typeof CONFIGS)[string],
  customRegex?: string[]
): GuardrailResult {
  if (text.length > MAX_INPUT_BYTES || Buffer.byteLength(text) > MAX_INPUT_BYTES) {
    return blockedResult();
  }

  // One byte per UTF-16 code unit lets overlapping matches share a single mask.
  const mask = new Uint8Array(text.length);
  const credentials = new Set<string>();
  if (customRegex?.length) {
    if (!validPatterns(customRegex)) return blockedResult();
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
      if (!complete) return blockedResult();
    } catch {
      return blockedResult();
    }
  }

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
          const bearerValue = /[\w.+~/-]+=*/.exec(value)?.[0];
          if (bearerValue) rememberValue(credentials, bearerValue);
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

/**
 * Keywords-based content filtering guardrail.
 *
 * This guardrail checks if specified keywords appear in the input text
 * and can be configured to trigger tripwires based on keyword matches.
 */

import { z } from 'zod';
import { defaultSpecRegistry } from '../registry';
import type { CheckFn, GuardrailResult } from '../types';

/**
 * Configuration schema for the keywords guardrail.
 */
export const KeywordsConfig = z.object({
  /** List of keywords to check for */
  keywords: z.array(z.string()).min(1),
});

export type KeywordsConfig = z.infer<typeof KeywordsConfig>;

// Schema for registry registration (without optional properties)
export const KeywordsConfigRequired = KeywordsConfig;

/**
 * Context requirements for the keywords guardrail.
 */
export const KeywordsContext = z.object({});

export type KeywordsContext = z.infer<typeof KeywordsContext>;

/**
 * Keywords-based content filtering guardrail.
 *
 * Checks if any of the configured keywords appear in the input text.
 * Can be configured to trigger tripwires on matches or just report them.
 *
 * @param _ctx Runtime context (unused for this guardrail)
 * @param text Input text to check
 * @param config Configuration specifying keywords and behavior
 * @returns GuardrailResult indicating if tripwire was triggered
 */
const WORD_CHAR_CLASS = '[\\p{L}\\p{N}_]';
const isWordChar = (() => {
  const wordCharRegex = new RegExp(WORD_CHAR_CLASS, 'u');
  return (char: string | undefined): boolean => {
    if (!char) return false;
    return wordCharRegex.test(char);
  };
})();

function normalizeForMatching(value: string): string {
  // Bound the work of canonical reordering on long runs of combining marks.
  // Half-width voiced marks also decompose to combining marks. Temporary
  // combining grapheme joiners separate runs during normalization only.
  return value
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/[\p{M}\uFF9E\uFF9F]{30}/gu, '$&\u034F')
    .normalize('NFKC')
    .replace(/\u034F/g, '');
}

function stripTrailingPunctuation(keyword: string): string {
  let end = keyword.length;
  while (end > 0 && '.,!?;:'.includes(keyword[end - 1])) {
    end -= 1;
  }
  return keyword.slice(0, end);
}

export const keywordsCheck: CheckFn<KeywordsContext, string, KeywordsConfig> = (
  _ctx,
  text,
  config
): GuardrailResult => {
  // Handle the case where config might be wrapped in another object
  const actualConfig = (config as Record<string, unknown>).config || config;
  const { keywords } = actualConfig as KeywordsConfig;

  // Keep literal patterns and their original word boundaries alongside normalized forms.
  const sanitizedKeywords = keywords.map(stripTrailingPunctuation);
  const normalizedKeywords = keywords.map((word) =>
    stripTrailingPunctuation(normalizeForMatching(word))
  );
  const keywordEntries = [...new Set([...sanitizedKeywords, ...normalizedKeywords])]
    .map((sanitized) => ({
      sanitized,
      escaped: sanitized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    }))
    .filter(({ sanitized }) => sanitized.length > 0);

  if (keywordEntries.length === 0) {
    return {
      tripwireTriggered: false,
      info: {
        matchedKeywords: [],
        originalKeywords: keywords,
        sanitizedKeywords,
        totalKeywords: keywords.length,
        textLength: text.length,
      },
    };
  }

  // Apply unicode-aware word boundaries per keyword so tokens that start/end with punctuation still match.
  const keywordPatterns = keywordEntries.map(({ sanitized, escaped }) => {
    const keywordChars = Array.from(sanitized);
    const firstChar = keywordChars[0];
    const lastChar = keywordChars[keywordChars.length - 1];
    const needsLeftBoundary = isWordChar(firstChar);
    const needsRightBoundary = isWordChar(lastChar);
    const leftBoundary = needsLeftBoundary ? `(?<!${WORD_CHAR_CLASS})` : '';
    const rightBoundary = needsRightBoundary ? `(?!${WORD_CHAR_CLASS})` : '';
    return `${leftBoundary}${escaped}${rightBoundary}`;
  });

  const patternText = `(?:${keywordPatterns.join('|')})`;
  const pattern = new RegExp(patternText, 'giu'); // case-insensitive, global, unicode aware

  const matches: string[] = [];
  const seen = new Set<string>();

  // Keep literal matches when removing invisible separators joins two words.
  const normalized = normalizeForMatching(text);
  for (const candidate of normalized === text ? [text] : [text, normalized]) {
    for (const [matchedText] of candidate.matchAll(pattern)) {
      const key = (
        stripTrailingPunctuation(normalizeForMatching(matchedText)) || matchedText
      ).toLowerCase();
      if (!seen.has(key)) {
        matches.push(matchedText);
        seen.add(key);
      }
    }
  }

  const tripwireTriggered = matches.length > 0;

  return {
    tripwireTriggered,
    info: {
      matchedKeywords: matches,
      originalKeywords: keywords,
      sanitizedKeywords: sanitizedKeywords,
      totalKeywords: keywords.length,
      textLength: text.length,
    },
  };
};

// Auto-register this guardrail with the default registry
defaultSpecRegistry.register(
  'Keyword Filter',
  keywordsCheck,
  'Checks for specified keywords in text',
  'text/plain',
  KeywordsConfigRequired,
  KeywordsContext,
  { engine: 'regex' }
);

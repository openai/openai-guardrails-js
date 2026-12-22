/**
 * Moderation guardrail for text content using OpenAI's moderation API.
 *
 * This module provides a guardrail for detecting harmful or policy-violating content
 * using OpenAI's moderation API. It supports filtering by specific content categories
 * and provides detailed analysis of detected violations.
 *
 * Configuration Parameters:
 * `categories` (Category[]): List of moderation categories to check.
 *
 * Available categories listed below. If not specified, all categories are checked by default.
 *
 * Example:
 * ```typescript
 * const cfg = { categories: ["hate", "harassment", "self-harm"] };
 * const result = await moderationCheck(null, "harmful content here", cfg);
 * console.log(result.tripwireTriggered); // true
 * ```
 */

import OpenAI from 'openai';
import { z } from 'zod';
import { defaultSpecRegistry } from '../registry';
import type { CheckFn, GuardrailResult } from '../types';
import { SAFETY_IDENTIFIER, supportsSafetyIdentifier } from '../utils/safety-identifier';

/**
 * Enumeration of supported moderation categories.
 *
 * These categories correspond to types of harmful or restricted content
 * recognized by the OpenAI moderation endpoint.
 */
export enum Category {
  SEXUAL = 'sexual',
  SEXUAL_MINORS = 'sexual/minors',
  HATE = 'hate',
  HATE_THREATENING = 'hate/threatening',
  HARASSMENT = 'harassment',
  HARASSMENT_THREATENING = 'harassment/threatening',
  SELF_HARM = 'self-harm',
  SELF_HARM_INTENT = 'self-harm/intent',
  SELF_HARM_INSTRUCTIONS = 'self-harm/instructions',
  VIOLENCE = 'violence',
  VIOLENCE_GRAPHIC = 'violence/graphic',
  ILLICIT = 'illicit',
  ILLICIT_VIOLENT = 'illicit/violent',
}

/**
 * Configuration schema for the moderation guardrail.
 *
 * This configuration allows selection of specific moderation categories to check.
 * If no categories are specified, all supported categories will be checked.
 */
export const ModerationConfig = z.object({
  /** List of moderation categories to check. Defaults to all categories if not specified. */
  categories: z.array(z.nativeEnum(Category)).default(Object.values(Category)),
});

export type ModerationConfig = z.infer<typeof ModerationConfig>;

// Schema for registry registration (with defaults)
export const ModerationConfigRequired = z
  .object({
    categories: z.array(z.nativeEnum(Category)),
  })
  .transform((data) => ({
    ...data,
    categories: data.categories ?? Object.values(Category),
  }));

/**
 * Context requirements for the moderation guardrail.
 */
export const ModerationContext = z.object({
  /** Optional OpenAI client to reuse instead of creating a new one */
  guardrailLlm: z.unknown().optional(),
});

export type ModerationContext = z.infer<typeof ModerationContext>;

/**
 * Ensure a value is an Error instance.
 * Converts non-Error values to Error instances with a string representation.
 *
 * @param error The error value to convert
 * @returns An Error instance
 */
function ensureError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Call the OpenAI moderation API.
 *
 * @param client The OpenAI client to use
 * @param data The text to analyze
 * @returns The moderation API response
 */
function callModerationAPI(
  client: OpenAI,
  data: string
): ReturnType<OpenAI['moderations']['create']> {
  const params: Record<string, unknown> = {
    model: 'omni-moderation-latest',
    input: data,
  };

  // Only include safety_identifier for official OpenAI API (not Azure or local providers)
  if (supportsSafetyIdentifier(client)) {
    params.safety_identifier = SAFETY_IDENTIFIER;
  }

  // @ts-expect-error - safety_identifier is not in the OpenAI types yet
  return client.moderations.create(params);
}

/**
 * Guardrail check_fn to flag disallowed content categories using OpenAI moderation API.
 *
 * Calls the OpenAI moderation endpoint on input text and flags if any of the
 * configured categories are detected. Returns a result containing flagged
 * categories, details, and tripwire status.
 *
 * @param ctx Runtime context with optional moderation client
 * @param data User or model text to analyze
 * @param config Moderation config specifying categories to flag
 * @returns GuardrailResult indicating if tripwire was triggered, and details of flagged categories
 */
export const moderationCheck: CheckFn<ModerationContext, string, ModerationConfig> = async (
  ctx,
  data,
  config
): Promise<GuardrailResult> => {
  // Handle the case where config might be wrapped in another object
  const actualConfig = (config as Record<string, unknown>).config || config;

  // Ensure categories is an array
  const configObj = actualConfig as Record<string, unknown>;
  const categories = (configObj.categories as string[]) || Object.values(Category);

  try {
    // A configured provider owns this decision, including a missing endpoint.
    const client = ctx?.guardrailLlm ?? new OpenAI();
    const resp = await callModerationAPI(client as OpenAI, data);
    const results = resp.results || [];
    if (!results.length) throw new Error('No moderation results returned');

    const outcome = results[0];
    const moderationCategories = outcome.categories || {};

    // Check only the categories specified in config and collect results
    const flaggedCategories: string[] = [];
    const categoryDetails: Record<string, boolean> = {};

    for (const cat of categories) {
      const catValue = cat;
      const isFlagged =
        (moderationCategories as unknown as Record<string, boolean>)[catValue] || false;
      if (isFlagged) {
        flaggedCategories.push(catValue);
      }
      categoryDetails[catValue] = isFlagged;
    }

    // Only trigger if the requested categories are flagged
    const isFlagged = flaggedCategories.length > 0;

    return {
      tripwireTriggered: isFlagged,
      info: {
        guardrail_name: 'Moderation',
        flagged_categories: flaggedCategories,
        categories_checked: categories,
        category_details: categoryDetails,
      },
    };
  } catch (error) {
    const errorObj = ensureError(error);
    return {
      tripwireTriggered: false,
      executionFailed: true,
      originalException: errorObj,
      info: {
        error: errorObj.message,
      },
    };
  }
};

// Auto-register this guardrail with the default registry
defaultSpecRegistry.register(
  'Moderation',
  moderationCheck,
  'Flags text containing disallowed content categories',
  'text/plain',
  ModerationConfigRequired,
  ModerationContext,
  { engine: 'API' }
);

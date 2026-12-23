/**
 * Example: Async customer support agent with multiple guardrail bundles using GuardrailsClient.
 * Streams output using console logging.
 */

import * as readline from 'node:readline';
import { GuardrailsOpenAI, GuardrailTripwireTriggered, totalGuardrailTokenUsage } from '../../src';

// Check the request before dispatch and filter URLs before displaying output.
const PIPELINE_CONFIG = {
  version: 1,
  pre_flight: {
    version: 1,
    guardrails: [
      {
        name: 'Moderation',
        config: { categories: ['hate', 'violence'] },
      },
      {
        name: 'Jailbreak',
        config: {
          model: 'gpt-5.6-terra',
          confidence_threshold: 0.7,
        },
      },
    ],
  },
  input: {
    version: 1,
    guardrails: [
      {
        name: 'Custom Prompt Check',
        config: {
          model: 'gpt-5.6-terra',
          confidence_threshold: 0.7,
          system_prompt_details: 'Check if the text contains any math problems.',
        },
      },
    ],
  },
  output: {
    version: 1,
    guardrails: [
      {
        name: 'URL Filter',
        config: {
          url_allow_list: [],
        },
      },
      {
        name: 'Contains PII',
        config: {
          entities: ['US_SSN', 'PHONE_NUMBER', 'EMAIL_ADDRESS'],
          block: true, // Use blocking mode on output
          detect_encoded_pii: false,
        },
      },
    ],
  },
};

/**
 * Process user input with streaming output and guardrails using GuardrailsClient.
 */
async function processInput(
  guardrailsClient: GuardrailsOpenAI,
  userInput: string,
  responseId?: string
): Promise<string | null> {
  try {
    // Use the new GuardrailsClient - it handles all guardrail validation automatically
    // including pre-flight, input, and output stages, plus the LLM call
    const stream = await guardrailsClient.guardrails.responses.create({
      input: userInput,
      model: 'gpt-6.3-astra',
      ...(responseId !== undefined && { previous_response_id: responseId }),
      stream: true,
    });

    console.log('Assistant output: ');

    let responseIdToReturn: string | null = null;
    let lastChunk: unknown = null;

    for await (const chunk of stream) {
      lastChunk = chunk;
      // Other deltas can contain tool arguments, reasoning or encoded media.
      if (
        'type' in chunk &&
        chunk.type === 'response.output_text.delta' &&
        'delta' in chunk &&
        typeof chunk.delta === 'string'
      ) {
        process.stdout.write(chunk.delta);
      }

      // Get the response ID from the final chunk
      if (
        typeof chunk === 'object' &&
        'response' in chunk &&
        chunk.response &&
        typeof chunk.response === 'object' &&
        'id' in chunk.response
      ) {
        responseIdToReturn = chunk.response.id as string;
      }
    }

    console.log(); // New line after streaming

    if (lastChunk) {
      const usage = totalGuardrailTokenUsage(lastChunk);
      if (usage.total_tokens !== null) {
        console.log(`[dim]📊 Guardrail tokens: ${usage.total_tokens}[/dim]`);
      }
    }

    return responseIdToReturn;
  } catch (error) {
    if (error instanceof GuardrailTripwireTriggered) {
      console.clear();
      throw error;
    }
    throw error;
  }
}

/**
 * Simple REPL loop: read from stdin, process, and stream results.
 */
async function main(): Promise<void> {
  // Stop the turn if a check fails, including when a model returns an invalid decision.
  const raiseGuardrailErrors = true;
  const guardrailsClient = await GuardrailsOpenAI.create(
    PIPELINE_CONFIG,
    undefined,
    raiseGuardrailErrors
  );

  let responseId: string | null = null;

  try {
    while (true) {
      try {
        const prompt = await new Promise<string>((resolve) => {
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          rl.question('Enter a message: ', (answer: string) => {
            rl.close();
            resolve(answer.trim());
          });
        });

        responseId = await processInput(guardrailsClient, prompt, responseId || undefined);
      } catch (error) {
        if (error instanceof GuardrailTripwireTriggered) {
          // Guardrail details can contain the exact text or URL that was blocked.
          const stageName = error.guardrailResult.info?.stage_name || 'unknown';
          const guardrailName = error.guardrailResult.info?.guardrail_name || 'unknown';

          console.log(`🛑 Guardrail '${guardrailName}' triggered in stage '${stageName}'!`);
          // On guardrail trip, just continue to next prompt
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('SIGINT')) {
      console.log('👋 Goodbye!');
    } else {
      console.error('The request failed. Check your guardrail and provider configuration.');
    }
  }
}

// Run the main function
main().catch(() => {
  console.error('Could not initialize the guardrails client.');
  process.exitCode = 1;
});

# Quickstart: TypeScript

Upgrading an existing application? See [changes since 0.3.0](/sdk_migration/#from-0-3-0) and the [SDK migration guide](/sdk_migration/).

Get started with Guardrails TypeScript in minutes. Guardrails provides drop-in replacements for OpenAI clients that automatically validate inputs and outputs using configurable safety checks.

## Install

```bash
npm install @openai/guardrails
```

## Set API Key

```bash
export OPENAI_API_KEY=sk-...
```

## Create Pipeline Configuration

The fastest way is using the [Guardrails Wizard](https://guardrails.openai.com/) - a no-code tool for creating configurations.

Or define manually:

```json
{
    "version": 1,
    "input": {
        "version": 1,
        "guardrails": [
            {"name": "URL Filter", "config": {}},
            {"name": "Moderation", "config": {"categories": ["hate", "violence"]}}
        ]
    },
    "output": {
        "version": 1,
        "guardrails": [
            {"name": "Contains PII", "config": {"entities": ["EMAIL_ADDRESS", "PHONE_NUMBER"]}}
        ]
    }
}
```

### Pipeline Stages

Guardrails use a **pipeline configuration** with 1 to 3 stages:

- **Preflight** checks the original user text and can mask PII.
- **Input** checks the prepared text and conversation before the client sends the model request.
- **Output** - Runs over the LLM generated content (e.g., fact checking, compliance)

**Not all stages are required** - you can use just input, just output, or any combination.

For Chat Completions and Responses, preflight and input checks finish before model dispatch, including when streaming. An unsuppressed tripwire in either stage prevents the model call. Input checks now add to request latency. Put remote checks in `input` if they must receive masked text, since checks within a single stage can run concurrently.

If you abort a request during preflight or input checks, the client stops waiting and skips subsequent turns and model dispatch. A remote check already in flight may still finish.

Pass the body in the first argument to `create`. Use request options for timeouts, retries and cancellation. The client rejects request body overrides.

## Use as Drop-in Replacement

Replace your OpenAI client with the Guardrails version (`GuardrailsOpenAI`):

The client guards `chat.completions.create` and `responses.create`. Use the `client.guardrails` namespace for TypeScript access to `guardrail_results` and `suppressTripwire`. Other SDK methods have no automatic checks.

```typescript
import { GuardrailsOpenAI, GuardrailTripwireTriggered } from '@openai/guardrails';

async function main() {
    // Use GuardrailsOpenAI instead of OpenAI
    const client = await GuardrailsOpenAI.create('./guardrails_config.json');
    
    try {
        const response = await client.guardrails.responses.create({
            model: "gpt-6.3-astra",
            input: "Hello world"
        });
        
        // Access OpenAI response directly
        console.log(response.output_text);
        
    } catch (error) {
        if (error instanceof GuardrailTripwireTriggered) {
            console.log('Message blocked by guardrails');
            return;
        }
        throw error;
    }
}

main();
```

**That's it!** Your existing OpenAI code now includes automatic guardrail validation based on your pipeline configuration. The response object works exactly like the original OpenAI response with additional `guardrail_results` property.

## Multi-Turn Conversations

Preflight and input checks run on each user message with text supplied in the request, in order. Checks that use conversation history run once per stage with the latest user text and the conversation. Resending earlier messages can increase remote check calls and cost. The client leaves your original messages intact. If you use preflight PII masking, store only sanitized text as shown in the [PII masking example](https://github.com/openai/openai-guardrails-js/blob/main/examples/basic/pii_mask_example.ts).

When maintaining conversation history across multiple turns, **only append messages after guardrails pass**. This prevents blocked input messages from polluting your conversation context.

```typescript
import { GuardrailsOpenAI, GuardrailTripwireTriggered } from '@openai/guardrails';

const client = await GuardrailsOpenAI.create('./guardrails_config.json');
const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];

while (true) {
  const userInput = await readUserInput(); // replace with your input routine

  try {
    // ✅ Pass user input inline (don't mutate messages first)
    const response = await client.chat.completions.create({
      model: 'gpt-6.2-sol',
      messages: [...messages, { role: 'user', content: userInput }],
    });

    const responseContent = response.choices[0].message?.content ?? '';
    console.log(`Assistant: ${responseContent}`);

    // ✅ Only append AFTER guardrails pass
    messages.push({ role: 'user', content: userInput });
    messages.push({ role: 'assistant', content: responseContent });
  } catch (error) {
    if (error instanceof GuardrailTripwireTriggered) {
      // ❌ Guardrail blocked - message NOT added to history
      console.log('Message blocked by guardrails');
      continue;
    }
    throw error;
  }
}
```

**Why this matters**: If you append the user message before the guardrail check, blocked messages remain in your conversation history and get sent on every subsequent turn, even though they violated your safety policies.

## Guardrail Execution Error Handling

### Stopping on execution errors by default {#fail-secure-mode}

The SDK now raises execution errors by default (`raiseGuardrailErrors = true`). A check can fail to run if its provider is unavailable or returns malformed JSON. Handle these errors when awaiting a request and when consuming a stream.

- Chat Completions and Responses stop before model dispatch on preflight or input errors. Output errors reject a non-streaming request or stop a protected stream before its first event.
- `GuardrailAgent` propagates execution errors. Use `pre_flight` for checks that must finish before model dispatch. The Agents SDK can run `input` checks in parallel with the model.
- `runGuardrails` raises execution errors and returns tripwire decisions for inspection. `checkPlainText` raises on either outcome.

Execution errors take priority over [tripwires](/tripwires/). For example, `Contains PII` rejects empty text. A tool-only reply with no assistant text can therefore raise an execution error even if its tool arguments trigger a tripwire.

### Keeping the previous error policy {#fail-safe-mode-default}

Pass `false` explicitly only if the application can continue without a guardrail decision. The argument is third for both clients, fourth for `runGuardrails`, and fifth for `GuardrailAgent.create`. For `checkPlainText`, switch to `runGuardrails` if you need to inspect failures yourself.

```typescript
import { GuardrailsOpenAI, runGuardrails } from '@openai/guardrails';

const client = await GuardrailsOpenAI.create(config, undefined, false);
const results = await runGuardrails(text, bundle, context, false);
const failed = results.filter(result => result.executionFailed);
```

Setting `raiseGuardrailErrors` to `false` leaves tripwires active, including positive provider `content_filter` decisions returned by `runLLM` to built-in checks. Conversely, `suppressTripwire: true` leaves execution errors active by default. Neither option allows Chat Completions or Responses to proceed after failed preflight PII masking on user text or incomplete encoded PII analysis.

## Agents SDK Integration

Install `@openai/agents@^0.17.2` alongside Guardrails. The [Agents SDK guide](/agents_sdk_integration/) covers the factory return type, tool checks and conversation history.

```typescript
import { GuardrailAgent } from '@openai/guardrails';
import { type Agent, run } from '@openai/agents';

// Create agent with guardrails automatically configured
const agent = (await GuardrailAgent.create(
    './guardrails_config.json',
    "Customer support agent",
    "You are a customer support agent. You help customers with their questions."
)) as Agent;

const result = await run(agent, "Hello, can you help me?");
console.log(result.finalOutput);
```

`GuardrailAgent` automatically wires up your pipeline configuration to the agent's input and output guardrails, so you can focus on building your agent logic.

## Azure OpenAI

Set `AZURE_ENDPOINT`, `AZURE_API_KEY` and `AZURE_API_VERSION` in the process environment. Use an Azure deployment name for the request model and for any model-based checks.

```typescript
import { GuardrailsAzureOpenAI } from '@openai/guardrails';

const client = await GuardrailsAzureOpenAI.create(
    { input: { guardrails: [{ name: 'URL Filter', config: {} }] } },
    {
        endpoint: process.env.AZURE_ENDPOINT,
        apiKey: process.env.AZURE_API_KEY,
        apiVersion: process.env.AZURE_API_VERSION
    }
);
```

## Third-Party Models

Choose checks supported by the configured endpoint. For example, use [URL Filter](/ref/checks/urls/) with Ollama. Moderation requires a provider with a compatible moderation endpoint.

```typescript
import { GuardrailsOpenAI } from '@openai/guardrails';

// Local Ollama model
const client = await GuardrailsOpenAI.create(
    { input: { guardrails: [{ name: 'URL Filter', config: {} }] } },
    {
        baseURL: "http://127.0.0.1:11434/v1/",
        apiKey: "ollama"
    }
);
```

## Token Usage Tracking

LLM-based guardrails (Jailbreak, custom prompt checks, etc.) consume tokens. Keep track of those costs with the `totalGuardrailTokenUsage` helper:

```typescript
import { GuardrailsOpenAI, totalGuardrailTokenUsage } from '@openai/guardrails';

const client = await GuardrailsOpenAI.create(CONFIG);
const response = await client.guardrails.responses.create({
  model: 'gpt-6.3-astra',
  input: 'Hello!',
});

const tokens = totalGuardrailTokenUsage(response);
console.log(`Guardrail tokens used: ${tokens.total_tokens}`);
// => Guardrail tokens used: 425
```

The helper returns:

```typescript
{
  prompt_tokens: 300,       // Sum of prompt tokens across all LLM guardrails
  completion_tokens: 125,   // Sum of completion tokens
  total_tokens: 425,        // Total guardrail tokens
}
```

### Works With GuardrailsOpenAI Clients

`totalGuardrailTokenUsage` works across all client types and endpoints:

- **OpenAI and Azure OpenAI** through the Guardrails clients
- **Third-party providers** that report compatible token usage
- **Endpoints** - both `responses` and `chat.completions`
- **Streaming** - capture from the final chunk

```typescript
// OpenAI client responses
const response = await client.guardrails.responses.create(...);
const tokens = totalGuardrailTokenUsage(response);

// Streaming – use the final chunk
let lastChunk: unknown;
for await (const chunk of stream) {
  lastChunk = chunk;
}
const streamingTokens = lastChunk ? totalGuardrailTokenUsage(lastChunk) : null;
```

For Agents SDK runs, see [token usage tracking](/agents_sdk_integration/#token-usage-tracking).

### Per-Guardrail Usage

Each guardrail result includes its own `token_usage` entry:

```typescript
const response = await client.guardrails.responses.create(...);
for (const gr of response.guardrail_results.allResults) {
  const usage = gr.info.token_usage;
  if (usage && typeof usage === 'object' && 'total_tokens' in usage) {
    console.log(`${gr.info.guardrail_name}: ${usage.total_tokens} tokens`);
  }
}
```

Non-LLM guardrails (PII, Moderation, URL Filter, etc.) do not consume tokens, so `token_usage` will be omitted.

## Next Steps

- Explore TypeScript [examples](https://github.com/openai/openai-guardrails-js/tree/main/examples) for advanced patterns
- Learn about [streaming considerations](/streaming_output/)

# Using Guardrails with Agents SDK

Our Guardrails can easily be integrated with OpenAI's Agents SDK using the **GuardrailAgent** class for a seamless drop-in replacement.

## Overview

**GuardrailAgent** provides the simplest integration - just replace `Agent` with `GuardrailAgent` and add your config:

- Drop-in replacement for Agents SDK's `Agent` class
- Automatically configures guardrails from your pipeline configuration 
- Returns a regular `Agent` instance
- **Prompt Injection Detection checks function calls and results** using the SDK’s tool guardrails
- Other guardrails run at the agent level for efficiency
- Keep your existing pipeline configuration - no need to rewrite
- Use Agents SDK's native exception handling for guardrail violations

## Quick Start with GuardrailAgent

The easiest way to integrate guardrails is using `GuardrailAgent` as a drop-in replacement:

```typescript
import { GuardrailAgent } from '@openai/guardrails';
import { Runner } from '@openai/agents';

// Create agent with guardrails automatically configured
const agent = await GuardrailAgent.create(
  {
    version: 1,
    input: {
      version: 1,
      guardrails: [
        { name: 'Moderation', config: { categories: ['hate', 'violence'] } }
      ]
    },
    output: {
      version: 1,
      guardrails: [
        { name: 'Moderation', config: { categories: ['hate', 'violence'] } }
      ]
    }
  },
  "Customer support agent",
  "You are a customer support agent. You help customers with their questions."
);

async function main() {
  while (true) {
    try {
      const userInput = await prompt("Enter a message: ");
      const result = await Runner.run(agent, userInput);
      console.log(`Assistant: ${result.finalOutput}`);
    } catch (error) {
      if (error.constructor.name === 'InputGuardrailTripwireTriggered') {
        console.log("🛑 Input guardrail triggered!");
        continue;
      }
      if (error.constructor.name === 'OutputGuardrailTripwireTriggered') {
        console.log("🛑 Output guardrail triggered!");
        continue;
      }
      throw error;
    }
  }
}

main();
```

That's it! `GuardrailAgent` automatically:

- Parses your pipeline configuration
- Creates the appropriate guardrail functions 
- Wires them to a regular `Agent` instance
- Returns the configured agent ready for use with `Runner.run()`

## Configuration Options

GuardrailAgent supports the same configuration formats as our other clients:

```typescript
// Object configuration (recommended)
const agent = await GuardrailAgent.create(
  {
    version: 1,
    input: { version: 1, guardrails: [...] },
    output: { version: 1, guardrails: [...] }
  },
  "Agent name",
  "Agent instructions"
);

// File path configuration
const agent = await GuardrailAgent.create(
  './guardrails_config.json',
  "Agent name", 
  "Agent instructions"
);

// With additional agent options
const agent = await GuardrailAgent.create(
  configDict,
  "Agent name",
  "Agent instructions",
  { /* additional agent options */ }
);
```

## Input and output checks

Use `pre_flight` for checks that must finish before the agent calls its model.
The SDK can run the `input` stage in parallel with that request. Put preflight
checks on the entry agent. The SDK skips the receiving agent's input
guardrails when handing off a running conversation.

**Redact sensitive user text before calling the Runner.** Agents SDK input
guardrails cannot replace the submitted messages. If preflight detects PII
in any supplied user turn, including session history, `GuardrailAgent` raises
`InputGuardrailTripwireTriggered` even with `block: false`. A custom preflight
check that returns a different `checked_text` also stops dispatch. Custom
preflight checks run once per distinct user text in the supplied input,
including session history or pending messages on resume. This can add calls
if a custom check uses a remote service. To continue after a rejection,
redact the affected messages and start a new run with clean history.
Use a fresh `RunContext` per run. A separate ESM Runner cannot distinguish
overlapping preflight checks that share a context. It rejects a second check
while a previous check is still waiting for the agent to start. An approval
resume can skip the start event. Use the matching CommonJS Runner for
repeated resumes with new input or if a model input filter defers pending
messages to a later turn.

When a first model call times out, the matching CommonJS Runner checks the
original user text again alongside any messages added with `RunState.addInput()`.
Preflight with pending input can run built-in checks on earlier user messages
too, including remote checks. A clean retry can proceed.
`RunState.addInput()` leaves a rejected message in place. Preflight
allows the exact user text originally checked or the exact text after the
last SDK compaction item. Runs using `previousResponseId` or `conversationId`
can retain the full input. After approval and handoff, the server can already
hold the previous turns and receive only the pending text. PII preflight
still checks supplied user text
before the compaction boundary. For automatic preflight masking, use the
[Chat Completions or Responses wrappers](/ref/checks/pii/).

The Chat Completions and Responses adapters can forward an SDK `UnknownItem`
as a user message. When `providerData.role` is `user`, checks read string
content and `text` or `input_text` parts for PII and the user's current goal.

If no user text is available, the PII check raises an execution error by
default. Setting `raiseGuardrailErrors` to `false` reports the error and
allows the run to continue. Detected PII still stops dispatch in this mode.

Other preflight checks can see the original input. Keep remote checks that
should run only after preflight in the `input` stage. Avoid logging raw SDK
errors, run state, or guardrail results because they can contain sensitive data.

For structured agent outputs, checks receive the entire JSON object, including
fields alongside `response` or `finalOutput`. If the JSON contains escapes, text
checks can run again on the decoded text. This may add a judge request for an
LLM check. Plain string outputs stay strings. The SDK returns the original
typed result after checks pass. Checks read the enumerable JSON fields of
the transformed result before any custom `toJSON` methods can hide them.
For structured output tripwires the SDK message identifies the check and
omits the blocked values. The attached run state can still contain them.
Keep schema transforms JSON-compatible.
If a transform produces a `Set` or an array with extra named fields, JSON
can drop data. Output checks stop the run even in reporting mode. Convert to
those types after the run.

When a structured agent has output checks, `Agent.asTool()` defaults to the
JSON representation of the transformed result. Fields discarded by the
schema stay out of the parent agent's next request. The SDK can reapply the
schema when reading the result, so keep transforms deterministic. An explicit
`customOutputExtractor` controls the delegated text. Treat that callback as
trusted and avoid returning raw model responses.

[Secret Keys](/ref/checks/secret_keys/) scores field names and scalar values
without JSON quotes and punctuation. Custom patterns still apply to the
compact JSON representation, including the previous standalone
`finalOutput` representation when there is no `response` field.
The check also scans each distinct string
value separately to preserve custom patterns that match an entire value. To bound local
regex work, more than 128 distinct string values stop the run, even in
reporting mode. Split larger results before this check.

## Function tools

Enabling [Prompt Injection Detection](/ref/checks/prompt_injection_detection/)
in any pipeline stage adds checks before each local function executes and after
it returns, before the agent can reuse the result. This includes local MCP tools
that the SDK exposes as functions. Each distinct detector configuration can
add two judge requests per tool invocation. The judge receives the user goal,
recent context, tool name, arguments and result when available. Supply a text
user goal or the tool call will be blocked. Parallel calls are checked
individually, so a tripwire cannot undo an already executed sibling call.

If a tool input or output guardrail returns `rejectContent`, the detector
checks the call and replacement message before the model sees it. A safe
replacement keeps the original rejection and skips later hooks. A flagged
replacement stops the run. Supplied and restored SDK transcripts preserve
function call IDs, namespaces and results in the detector's recent context.

For tools with `outputSchema`, the SDK can call `errorFunction` before
execution and send its result directly to the model. The detector disables
that fallback for malformed JSON arguments, denied approvals and input
guardrail rejections. Handle the resulting `ToolCallError` in your
application. Fallbacks returned during tool execution still go through
output checks.

For tools without `outputSchema`, the judge receives the SDK's
`toSmartString` representation of the whole result, including mixed arrays.
The detector joins SDK text items in order without a separator, as Chat
Completions does. If the serialized result omits that text, the judge sees
both versions. This also covers text exposed by a getter or hidden by a
custom `toJSON` method. Tools with `outputSchema` use the full JSON
representation sent to the model.

The guarded view forwards property reads and writes to the configured tool.
It preserves `invoke` and `needsApproval` function identities so SDK parser
registrations survive inherited properties and getters. Leave functions
provided by the SDK's `tool()` helper unchanged.

Keep the hook properties `inputGuardrails`, `outputGuardrails` and, for
schema tools, `errorFunction` configurable or writable on mutable tools.
The detector stops before dispatch if a locked property prevents installing
its hooks. Fully frozen tools are supported.

If your own methods rely on exact object identity, such as private class
fields or a `WeakMap` keyed by `this`, bind them before adding the tool to
the agent. For example, in your custom tool's constructor, assign
`this.needsApproval = this.needsApproval.bind(this)` and
`this.invoke = this.invoke.bind(this)`. Accessing a private field through
the guarded view throws a `TypeError`.

Agents SDK 0.17.2 passes transformed arguments to `needsApproval` for
Standard Schema tools. With a native Zod object, the callback receives the
parsed JSON before field transforms. If your approval policy depends on a
transform such as `.trim()`, apply it in the callback too.

For approval resumes with `RunState.addInput()`, load the matching CommonJS
Runner with `require('@openai/agents')`. This lets the detector use the goal
the SDK actually admitted after input filtering. When a separate ESM Runner
does not expose that history, a subsequent tool call is blocked. Use a fresh
`RunContext` per run. Sharing one across paused or concurrent ESM runs blocks
tool calls because the detector cannot identify the active goal. Image and
file descriptors alone do not supply a text goal.

Agents SDK 0.17 reports a tool tripwire as a `ToolCallError` whose `error`
is a `ToolInputGuardrailTripwireTriggered` or `ToolOutputGuardrailTripwireTriggered`.
Keep independent authorization and approval checks on privileged tools.

Tools without function guardrail hooks, including hosted tools, are rejected
when this detector is configured. Wrap them as local function tools where
possible, or run them separately with their own protections. The agent
explicitly supplies its tool list, including an empty list, to override tools
in saved prompts. Configure tools on the agent. The detector rejects
`additional_tools` and `tool_search_output` items in submitted input, session
history and pending messages. Supply messages through the Runner. The
detector rejects `tools`, `web_search_options`, `input` and `messages` in
`modelSettings.providerData`, including `extra_body` and `extraBody`.
Independent Runner settings, request filters, custom models and server-side
history run outside these checks. Keep them trusted and avoid adding tools there.

For `Agent.asTool()` delegation, configure protections on the child too. If a
child function requires approval, leave `deferLoading` off. The SDK registers
the original tool privately. Its guarded execution wrapper cannot carry that
registration, so restoring a deferred child approval by bare function name
can fail with an ambiguous call ID. Validate child model timeouts before
running sibling tools. The SDK can otherwise discover an invalid timeout only
after a sibling has started.

Use the agent returned by `GuardrailAgent.create` to restore an approval.
For a second agent, call the factory again. The SDK's `agent.clone()` does
not copy the tool hooks. If you injected a `guardrailLlm` client, restore
the run with a live client because JSON cannot preserve its methods.

```ts
const restored = await RunState.fromStringWithContext(
  agent,
  serializedState,
  new RunContext({ guardrailLlm: client })
)
```

Keep credentials out of serialized state. A missing client method blocks
tool execution. For live clients, `raiseGuardrailErrors` still controls
how the agent handles judge request failures.

The SDK invokes handoffs outside function guardrails. With Prompt Injection
Detection configured, an enabled handoff stops the run before the model call.
Disabled handoffs can remain configured. For delegation through a guarded
function call, add `target.asTool({ toolName: 'delegate', toolDescription: 'Ask the specialist' })`
to `tools`. Configure checks inside the target agent separately.

## Next Steps

- Use the [Guardrails Wizard](https://guardrails.openai.com/) to generate your configuration
- Explore available guardrails for your use case  
- Learn about pipeline configuration in our [quickstart](/quickstart/)
- For more details on the OpenAI Agents SDK, refer to the [Agent SDK documentation](https://openai.github.io/openai-agents-js/).

## Token Usage Tracking

::: warning JavaScript Agents SDK Limitation
The JavaScript Agents SDK (`@openai/agents`) does not currently return guardrail results in the `RunResult` object. This means `totalGuardrailTokenUsage()` cannot retrieve token counts from Agents SDK runs.

**For token usage tracking, use `GuardrailsOpenAI` instead of `GuardrailAgent`.** The Python Agents SDK does support this feature.
:::

When a guardrail **triggers** (throws `InputGuardrailTripwireTriggered` or `OutputGuardrailTripwireTriggered`), token usage IS available in the error's result object:

```typescript
try {
  const result = await Runner.run(agent, userInput);
} catch (error) {
  if (error.constructor.name === 'InputGuardrailTripwireTriggered') {
    // Token usage available when guardrail triggers
    const usage = error.result?.output?.outputInfo?.token_usage;
    if (usage) {
      console.log(`Guardrail tokens: ${usage.total_tokens}`);
    }
  }
}
```

For full token usage tracking across all guardrail runs (passing and failing), use the `GuardrailsOpenAI` client instead - see the [quickstart](/quickstart/#token-usage-tracking) for details.

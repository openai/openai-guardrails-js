# Using Guardrails with Agents SDK

`GuardrailAgent.create()` returns an Agents SDK agent with checks from your pipeline. Use the SDK's `run()` helper or a `Runner` instance to run it.

## Overview

| Stage | When it runs |
| --- | --- |
| `pre_flight` | Before model dispatch. Put checks that must block the request here. |
| `input` | Can run in parallel with the model. |
| `output` | Before the SDK returns the final output. |

Prompt Injection Detection also checks function calls and their results. Review the [tool restrictions](#function-tools) before enabling it on an existing agent.

## Quick Start with GuardrailAgent

Install `@openai/agents@^0.17.2` alongside `@openai/guardrails` and set `OPENAI_API_KEY`. The factory returns `Promise<unknown>` in TypeScript. For this text-only agent, use the SDK's default `Agent` type.

```typescript
import {
  type Agent,
  InputGuardrailTripwireTriggered,
  OutputGuardrailTripwireTriggered,
  run,
} from '@openai/agents';
import { GuardrailAgent } from '@openai/guardrails';

const moderation = { name: 'Moderation', config: { categories: ['hate', 'violence'] } };
const agent = (await GuardrailAgent.create(
  {
    pre_flight: { guardrails: [moderation] },
    output: { guardrails: [moderation] },
  },
  'Customer support',
  'Help customers with their questions.'
)) as Agent;

try {
  const result = await run(agent, 'How do I update my shipping address?');
  console.log(result.finalOutput);
} catch (error) {
  if (error instanceof InputGuardrailTripwireTriggered) {
    console.log('Input blocked.');
  } else if (error instanceof OutputGuardrailTripwireTriggered) {
    console.log('Output blocked.');
  } else {
    throw error;
  }
}
```

## Configuration Options

Pass a pipeline object, inline JSON or a configuration file path as the first argument. Supply SDK options such as the model in the fourth argument.

```typescript
import { GuardrailAgent } from '@openai/guardrails';

const supportAgent = await GuardrailAgent.create(
  './guardrails_config.json',
  'Customer support',
  'Help customers with their questions.',
  { model: 'gpt-6-luna' }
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

The SDK exposes guardrail results on completed runs, including `inputGuardrailResults` and `outputGuardrailResults`. Pass the run result to `totalGuardrailTokenUsage` to sum the usage entries those results contain.

```typescript
import { totalGuardrailTokenUsage } from '@openai/guardrails';

const result = await run(agent, 'How do I update my shipping address?');
const usage = totalGuardrailTokenUsage(result);
if (usage.total_tokens !== null) {
  console.log(usage.total_tokens);
}
```

The moderation checks above report no token counts. The helper returns `null` for unavailable totals. A check can make multiple calls and expose only its last result, so these totals can undercount usage. Avoid logging full results or errors, which may contain input or output text.

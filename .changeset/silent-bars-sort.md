---
"@openai/guardrails": minor
---

GuardrailAgent now blocks preflight inputs that require masking. Redact user text before running the agent. Structured output checks inspect the complete JSON object and can run again on decoded text when it contains escapes. Apply non-JSON transformations after the run. With output checks, structured `Agent.asTool()` results default to the transformed JSON value. Keep schema transforms deterministic and review custom extractors for raw data. Secret Keys scores field names and values without JSON punctuation, checks individual strings and stops structured results with more than 128 distinct string values.

Use a fresh `RunContext` for each ESM run. Preflight stops overlapping checks on a shared context. Use the matching CommonJS Runner when deferring pending input with a filter. With pending input, preflight can recheck earlier messages and repeat remote calls on resume. Custom preflight checks can run once per distinct user text, including pending messages on resume. Account for additional requests if your custom check calls a remote service.

Prompt Injection Detection checks each function call before execution and each result before reuse, including replacement messages from tool guardrails. For tools with `outputSchema`, handle malformed JSON arguments, denied approvals and input rejections as `ToolCallError` in your application. The detector disables unchecked pre-execution `errorFunction` fallbacks.

The detector adds judge requests and requires a text user goal. For tools without `outputSchema`, the judge can see both the SDK's serialized result and the joined text that Chat Completions receives. Use the matching CommonJS Runner when resuming with new input, a fresh `RunContext` per run, and `RunState.fromStringWithContext()` to restore injected judge clients.

With this detector enabled, configure tools on the agent. The agent overrides saved prompt tools. Remove `additional_tools` and `tool_search_output` from supplied history. Pass input through the Runner. The detector rejects `providerData` overrides for tools, web search, input and messages. Wrap unsupported tools as local functions or protect them separately outside the guarded agent. Enabled handoffs stop the run. Use `Agent.asTool()` for guarded delegation. Validate child model timeouts before running sibling tools. Disable deferred loading for child functions requiring approval so the SDK can restore their approvals.

Bind custom tool methods that rely on private fields or exact `this` identity to their instance before adding the tool. Leave the functions returned by the SDK's `tool()` helper unchanged to preserve input parsing during approval.

Keep guardrail hooks configurable or writable on mutable tools, or freeze the whole tool. The detector rejects individual locked hook properties that prevent installing checks.

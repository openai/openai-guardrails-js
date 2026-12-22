---
"@openai/guardrails": minor
---

GuardrailAgent now blocks preflight inputs that require masking. Redact user text before running the agent. Structured output checks inspect the complete JSON object and can run again on decoded text when it contains escapes.

Prompt Injection Detection checks each function call before execution and each result before reuse, including replacement messages from output guardrails. This adds judge requests and requires a text user goal. Use the matching CommonJS Runner when resuming with new input, a fresh `RunContext` per run, and `RunState.fromStringWithContext()` to restore injected judge clients.

With this detector enabled, configure tools on the agent. The agent overrides saved prompt tools and rejects `providerData` tool overrides. Wrap unsupported tools as local functions or protect them separately outside the guarded agent. Enabled handoffs stop the run. Use `Agent.asTool()` for guarded delegation.

---
"@openai/guardrails": minor
---

GuardrailAgent now blocks preflight inputs that require masking. Redact user text before running the agent. Structured output checks inspect the complete JSON object and can run again on decoded text when it contains escapes.

Prompt Injection Detection checks each function call before execution and each result before reuse. This adds judge requests and requires a text user goal. Use the matching CommonJS Runner when resuming with new input. With this detector enabled, wrap unsupported tools as local functions or protect them separately outside the guarded agent. Enabled handoffs stop the run. Use `Agent.asTool()` for guarded delegation.

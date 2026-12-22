---
"@openai/guardrails": minor
---

GuardrailAgent now blocks preflight inputs that require masking. Redact user text before running the agent. Structured output checks inspect the complete JSON object.

Prompt Injection Detection checks each function call before execution and each result before reuse. This adds judge requests and requires a user goal. With this detector enabled, wrap unsupported tools as local functions or protect them separately outside the guarded agent.

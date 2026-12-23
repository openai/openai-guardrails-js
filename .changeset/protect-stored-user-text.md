---
"@openai/guardrails": minor
---

When a Responses check loads stored history, preflight Contains PII stops the request if it detects PII in saved user text or cannot complete the analysis. This applies in masking and blocking modes, even with suppressed tripwires. The client cannot rewrite provider history. Start a new conversation with sanitized user text.

---
"@openai/guardrails": patch
---

Non-streaming Chat Completions and Responses output checks now inspect function arguments and custom tool inputs alongside assistant text. Prompt Injection Detection evaluates complete parallel batches even when they exceed `max_turns`. Prompt Injection Detection and Hallucination Detection keep judge instructions separate from untrusted evidence.

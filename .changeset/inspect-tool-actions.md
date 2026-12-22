---
"@openai/guardrails": patch
---

Non-streaming Chat Completions and Responses output checks now inspect function arguments and custom tool inputs. Prompt Injection Detection runs once per choice. Other text checks, including custom checks that request history, run separately for assistant text, each tool input and any additional decoded argument text. This can increase the number of results, latency and API costs.

Prompt Injection Detection evaluates complete parallel batches even when they exceed `max_turns`. Prompt Injection Detection and Hallucination Detection keep judge instructions separate from untrusted evidence.

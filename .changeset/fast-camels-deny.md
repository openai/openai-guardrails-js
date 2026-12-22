---
"@openai/guardrails": minor
---

Validate protected Chat and Responses streams before releasing text or tool calls.

With output guardrails, the first iteration now waits for the complete stream and its checks. A blocking tripwire rejects before any event. With `suppressTripwire: true`, inspect the results on each event before using the output. Use standard SDK events without `__synthesizeEventData`. Allow for the delay and handle `GuardrailExecutionError` when a protected stream exceeds the size, count or five-minute limits. Streams without output checks remain live and omit `accumulated_text` above 4 MiB.

---
"@openai/guardrails": minor
---

Validate protected Chat and Responses streams before releasing text or tool calls. Text checks include available audio transcripts, plaintext Responses reasoning summaries and reasoning text. Remote text checks receive these fields.

Breaking change for streams with output guardrails. The first iteration now waits for the complete stream and its checks. A blocking tripwire rejects before any event. With `suppressTripwire: true`, inspect the results on each event before using the output. Use standard SDK events without `__synthesizeEventData`. Allow for the delay and handle `GuardrailExecutionError` when a protected stream exceeds the size, count or five-minute limits. Streams without output checks remain live and omit `accumulated_text` above 4 MiB.

Protected Responses streams now reject inconsistent snapshots and unsupported actions, including MCP approval requests, shell, patch, computer and client-executed tool search calls. Use function or custom tools for actions that need streaming output checks.

---
'@openai/guardrails': minor
---

History-aware Responses checks now read stored conversations and previous response inputs and outputs under the configured client's credentials. For stored history, move per-request headers, query and transport overrides to client configuration or `withOptions()` so checks use the same project. Missing or incomplete history and tool continuations without a user goal stop the request with `GuardrailExecutionError` before model dispatch. Give the client read access, supply input through `create` parameters instead of overriding the body, and start a new conversation with an explicit goal when history exceeds 10 pages, 500 items, 4 MiB or 15 seconds.

---
"@openai/guardrails": patch
---

Chat Completions and Responses now wait for input checks before model dispatch, including streaming requests. Preflight masks detected PII across text parts and earlier user messages before input checks. Failed or incomplete preflight masking stops dispatch. Checking each supplied user turn can increase latency and remote check costs. Pass the request body in the first argument to `create` because body overrides in request options are rejected.

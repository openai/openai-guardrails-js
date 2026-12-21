---
"@openai/guardrails": patch
---

Improve PII detection and masking for invisible characters, partially URL-encoded addresses and folded Base64. Enforce the 10 KB limit before decoding and reduce processing time for long inputs with many potential matches.

---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations also add turn details without modifying the check's metadata.

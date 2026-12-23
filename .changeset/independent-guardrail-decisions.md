---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations also add turn details without modifying the check's metadata. Return plain data from custom checks. If a serializer relies on private class fields, bind it to a fresh instance for each result.

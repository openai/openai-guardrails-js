---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations also add turn details without modifying the check's metadata. For proxy metadata, provide the trigger role and message explicitly if needed. Evaluations omit these defaults to respect custom redactions. Return plain data from custom checks. If a serializer relies on private class fields, bind it to a fresh instance for each result.

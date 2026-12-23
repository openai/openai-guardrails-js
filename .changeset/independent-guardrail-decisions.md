---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations also add turn details without modifying the check's metadata. For proxy metadata, supply the trigger role and message explicitly if needed. Evaluations avoid injecting raw messages or undeclared roles into proxies. Return plain data from custom checks. If a serializer relies on private class fields, bind it to a fresh instance for each result.

For multipart input, provide literal entity mappings. A frozen result can supply `checked_text` alone for a single text part. For writable results, include `detected_entities: {}` with text-only masks as before. The client stops a request if a recovered replacement conflicts with another replacement, cannot be verified against literal masks, or would need to be split across multiple text parts.

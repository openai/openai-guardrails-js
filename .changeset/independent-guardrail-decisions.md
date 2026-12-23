---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations also add turn details without modifying the check's metadata. For proxy metadata, supply the trigger role and message explicitly if needed. Evaluations avoid injecting raw messages or undeclared roles into proxies. Return plain data from custom checks. If a serializer relies on private class fields, bind it to a fresh instance for each result.

For multipart input, provide literal entity mappings. When a frozen check supplies only replacement text, the client can apply it to a single text part. It stops the request if it cannot distribute that replacement across multiple parts.

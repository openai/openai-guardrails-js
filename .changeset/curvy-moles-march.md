---
"@openai/guardrails": patch
---

Benchmark reports now keep model and guardrail names within the selected output directory by percent-encoding reserved filename characters. Runs use a fresh directory when a name is already taken. Use the returned or logged directory path when locating reports.

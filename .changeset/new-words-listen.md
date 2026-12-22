---
"@openai/guardrails": patch
---

Inline pipeline JSON now loads correctly when values contain URLs, moderation categories such as `self-harm/intent`, escape sequences, or `.json` filenames. If a relative file path itself starts with `{"`, prefix it with `./` to distinguish it from inline JSON.

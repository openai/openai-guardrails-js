---
"@openai/guardrails": patch
---

Secret Keys now checks known key prefixes before exempting filenames in balanced and permissive modes. Filenames that begin with a recognized prefix, such as `api-reference.md`, can now trigger the guardrail. Detected tokens with internal `#` or `*` markers are also masked in the original text.

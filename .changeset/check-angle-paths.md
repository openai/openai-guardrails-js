---
"@openai/guardrails": patch
---

URL Filter checks path continuations across literal angle brackets in plain text, including scheme-relative links. Percent-encode angle brackets inside URLs and separate adjacent links with whitespace.

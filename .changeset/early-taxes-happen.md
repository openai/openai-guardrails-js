---
"@openai/guardrails": patch
---

URL Filter now checks bracketed IPv6 addresses, scheme-relative links, bracketed script payloads and paths containing backslashes. DNS names can no longer match IPv4 rules, and long invalid hostnames scan faster. Invalid URL Filter settings now fail when guardrails are initialized. Check your settings against the documented configuration types.

URL Filter blocks ambiguous tokens with more than 16 overlapping URL interpretations. Separate adjacent links with whitespace to keep them unambiguous.

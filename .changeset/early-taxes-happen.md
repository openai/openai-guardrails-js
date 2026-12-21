---
"@openai/guardrails": patch
---

URL Filter now checks bracketed IPv6 addresses, scheme-relative links, bracketed script payloads and paths containing backslashes. DNS names can no longer match IPv4 rules, and long invalid hostnames scan faster. Invalid URL Filter settings now fail when guardrails are initialized. Check your settings against the documented configuration types.

URL Filter blocks an ambiguous token if a scan exceeds 16 overlapping candidates. Explicit and scheme-relative URLs share a scan. Paths on bare domains and bare IPv4 addresses have separate scans. Use whitespace between adjacent links to keep them unambiguous.

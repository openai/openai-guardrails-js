---
"@openai/guardrails": patch
---

Mask folded Base64 PII split across message parts before sending Chat Completions and Responses requests. Bound the cost of processing long runs of combining marks.

Redact overlapping occurrences of the same custom Secret Keys pattern in diagnostics. Scans block if custom matches exceed 8,388,608 UTF-16 code units in total, including overlaps and token scans. Zero-width matches with ambiguous spans can now mask the entire input. Prefer patterns that consume the credential.

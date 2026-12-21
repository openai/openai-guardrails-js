---
'@openai/guardrails': patch
---

Escape control characters in evaluation sample IDs when logging warnings and errors. Hallucination Detection now reports malformed JSON without including model output in logs or parse errors.

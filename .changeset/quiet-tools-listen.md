---
"@openai/guardrails": patch
---

Prompt Injection Detection now checks actionable history before parsing fallback input. It reports `executionFailed` and respects `raiseGuardrailErrors` if conversation processing fails. Flatten fallback JSON nested more than 64 levels below the root before passing it to the check.

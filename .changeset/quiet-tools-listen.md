---
"@openai/guardrails": patch
---

Prompt Injection Detection now checks actionable history before parsing fallback input. If it cannot process a conversation, it reports `executionFailed` and respects `raiseGuardrailErrors`. Flatten conversation wrappers, message arrays and content nested beyond 64 levels before passing them to the SDK.

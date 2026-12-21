---
'@openai/guardrails': patch
---

In-memory vector stores now reject additions and deletions when created with `readOnly: true`. `createOpenAIVectorStoreFromPath` now stops polling on errors and requests cancellation after 30 minutes of waiting for file processing.

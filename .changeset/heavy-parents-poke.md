---
'@openai/guardrails': patch
---

In-memory vector stores now reject additions and deletions when created with `readOnly: true`. File processing in `createOpenAIVectorStoreFromPath` now stops on errors or after 30 minutes.

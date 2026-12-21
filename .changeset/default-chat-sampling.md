---
"@openai/guardrails": patch
---

LLM guardrails that use `chat-latest` on the standard OpenAI endpoint now omit `temperature` to avoid a 400. You can keep your existing guardrail configuration and request settings.

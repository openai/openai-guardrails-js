---
"@openai/guardrails": patch
---

LLM guardrails that use `chat-latest` on the global OpenAI endpoint now omit `temperature` to avoid a 400, including when you use mutual TLS. You can keep your existing guardrail configuration and request settings.

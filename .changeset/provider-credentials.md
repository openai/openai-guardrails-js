---
"@openai/guardrails": minor
---

Evaluation now requires explicit credentials for Azure and custom endpoints. Replace the CLI API key flag with OPENAI_API_KEY for default OpenAI or GUARDRAILS_EVAL_API_KEY for an explicit endpoint. In code, pass apiKey with baseUrl or azureEndpoint. Replace implicit OPENAI_BASE_URL routing, clear OPENAI_CUSTOM_HEADERS for alternate providers and use direct URLs. Azure uses the SDK's Azure client and API version. Moderation reports failed checks for missing endpoints and empty results and never retries a different provider.

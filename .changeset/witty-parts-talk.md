---
"@openai/guardrails": minor
---

Guardrail execution failures now raise by default. Chat Completions and Responses stop before model dispatch on preflight or input failure. Output errors can interrupt streams after earlier chunks were delivered. A textless tool reply can now surface the empty-text error from Contains PII.

To retain the previous error policy, pass `false` as the third argument to `GuardrailsOpenAI.create` or `GuardrailsAzureOpenAI.create`, the fourth to `runGuardrails`, or the fifth to `GuardrailAgent.create`. Use `runGuardrails` instead of `checkPlainText` to inspect failed results. Positive provider `content_filter` decisions in checks using `runLLM` now trigger tripwires even when execution errors are handled manually.

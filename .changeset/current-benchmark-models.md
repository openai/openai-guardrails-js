---
"@openai/guardrails": patch
---

Benchmark mode now compares `gpt-6.2-sol` and `gpt-6-luna` when you omit `--models`. Pass `--models` to choose your own models or deployment names. GPT-6 checks now use the model's default temperature.

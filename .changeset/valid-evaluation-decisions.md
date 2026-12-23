---
"@openai/guardrails": minor
---

Evaluation, benchmarking and latency measurements now reject failed guardrail decisions instead of counting them as negatives. Resolve check failures and rerun the evaluation. Supply JSON boolean values in the expected trigger map. Invalid labels now fail dataset validation.

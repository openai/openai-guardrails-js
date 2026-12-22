---
"@openai/guardrails": minor
---

Saved evaluation and benchmark reports omit sample IDs, inputs, details, extra labels, custom metrics and raw timings. Benchmark rows keep only the first check in the stage. Use evaluation mode for all measured checks. Join JSONL rows by their one-based position in an ordered dataset and use in-memory results for detailed diagnostics. Treat saved outcomes and configured names as sensitive.

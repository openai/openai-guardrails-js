---
"@openai/guardrails": patch
---

Evaluation results and metrics now include a unique run ID and stage in their filenames so stages and concurrent runs no longer overwrite each other. Update scripts that expect only a timestamp to match the new `_{timestamp}_{run_id}_{stage}` suffix.

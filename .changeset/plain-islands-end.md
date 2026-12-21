---
"@openai/guardrails": patch
---

The evaluation CLI and `GuardrailEval.run()` now preserve each stage's results and metrics across concurrent runs. Update scripts that expect timestamp-only filenames to match the new `_{timestamp}_{run_id}_{stage}` suffix. Standalone `JsonResultsReporter.save()` calls keep timestamp-only filenames and reject collisions with `EEXIST` to protect existing files.

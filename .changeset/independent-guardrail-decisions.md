---
"@openai/guardrails": patch
---

Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Incremental evaluations capture turn details separately. Return plain data from custom checks. If a serializer relies on private class fields, bind it to a fresh instance for each result.

For evaluation metadata with private fields, use reversible setters with matching getters. On frozen metadata, provide precomputed values or have computed redactions and scores read their turn annotations through `this`. The SDK can call setters on the original instance and restore readable values after capturing the turn. Evaluation stops if that instance cannot accept an annotation needed for scoring or redaction. Return a fresh instance if a setter is write-only or has other side effects. For proxy metadata, supply the trigger role and message explicitly if needed. Evaluations avoid injecting raw messages or undeclared roles into proxies.

For computed decisions and execution status, prefer a writable `info` data property. The SDK calls an `info` setter on the original result to preserve instance identity. It captures the decision and restores the original fields synchronously. If a setter uses private storage, it must accept the original metadata again. Use fresh results for setters with other side effects. On frozen records, return `tripwireTriggered` and any `executionFailed` flag as boolean data properties. A negative getter result with read-only `info` cannot be verified because the original object cannot receive the current stage. An unverifiable execution status follows the configured execution error policy.

The SDK stops the request or withholds the output if it cannot verify a decision, including when reading `info` or the decision throws, a stage setter rejects the assignment, or restoration fails. This applies even with `raiseGuardrailErrors: false`. Explicit tripwire suppression in reporting mode still returns the failure and applies readable masks.

For writable results, include `detected_entities: {}` with text-only masks on string input and provide literal entity mappings for message arrays. A frozen result can supply `checked_text` alone for a string or a single text part. The client stops a request if a recovered replacement conflicts with another replacement, cannot be verified against literal masks, or would need to be split across multiple text parts.

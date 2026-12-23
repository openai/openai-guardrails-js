---
"@openai/guardrails": minor
---

Preserve Responses tool namespaces in history and completed responses. Prompt Injection Detection now includes text from streamed function and custom tool results in the judge request and excludes file and image attachments from tool result text. Provide a text user goal when checking tool actions. Without one the output check now reports an execution failure, which stops delivery by default.

---
"@openai/guardrails": minor
---

`validateJson` and `OutputSchema.validateJson` now reject missing nested fields, incorrect property and array item types, forbidden extra fields and values outside `enum`.

Both validators now throw for invalid schemas, unsupported keywords and schema JSON nested beyond 100 levels. Use `type`, `properties`, `required`, `additionalProperties`, `items`, `enum` and `const`, or use a dedicated JSON Schema validator for constraints such as `$ref`, `pattern` and `anyOf`. Valid wrapped outputs still return the unwrapped value.

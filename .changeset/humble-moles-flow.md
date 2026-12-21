---
"@openai/guardrails": minor
---

Secret Keys detects wrapped keys, Bearer credentials, URL secrets and multiword custom patterns. It bounds scanning and masking work and blocks incomplete scans. The `detected_secrets` array now contains `<SECRET>` markers. Use its length for the number of redacted spans and stop relying on raw values. Check custom patterns against the documented limits.

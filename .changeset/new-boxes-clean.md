---
'@openai/guardrails': patch
---

Keyword Filter and Competitors now detect terms obscured by invisible Unicode characters or compatibility forms such as full-width letters. URL Filter applies `allowed_schemes` to `mailto:` links even when the recipient domain is allowed. Include `mailto` in `allowed_schemes` to permit mail links.

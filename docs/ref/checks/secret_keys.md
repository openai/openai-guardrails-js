# Secret Keys

Identifies potential API keys, secrets, and credentials in text using entropy analysis and pattern matching. Scans text for high-entropy strings that look like secrets, uses pattern matching to identify common secret formats, applies entropy analysis to detect random-looking strings, and helps prevent accidental exposure of sensitive credentials.

## Configuration

```json
{
    "name": "Secret Keys",
    "config": {
        "threshold": "balanced",
        "custom_regex": ["my-custom-[a-zA-Z0-9]{32}", "internal-[a-zA-Z0-9]{16}-key"]
    }
}
```

### Parameters

- **`threshold`** (optional): Detection sensitivity level (default: "balanced")
    - `"strict"` - Most sensitive, may have more false positives (commonly flag high entropy filenames or code)
    - `"balanced"` - Default setting, balanced between sensitivity and specificity  
    - `"permissive"` - Least sensitive, may have more false negatives
- **`custom_regex`** (optional): List of custom regex patterns to check for secrets

## Implementation Notes

- **Pre-configured Sensitivity**: Threshold values automatically set appropriate entropy, length, and diversity requirements
- **Pattern Matching**: Looks for common secret prefixes and formats

In balanced and permissive modes, the filename exemption applies only after
custom patterns and known key prefixes are checked. A token that starts with
a known prefix is flagged even if it ends in a common file extension. This
can also flag ordinary filenames such as `api-reference.md`.

## What It Returns

Returns a `GuardrailResult` with the following `info` dictionary:

```json
{
    "guardrail_name": "Secret Keys",
    "detected_secrets": ["sk-abc123...", "Bearer xyz789..."],
    "masked_text": "Original input text with <SECRET> markers"
}
```

- **`detected_secrets`**: List of potential secrets detected in the text
- **`masked_text`**: Text with detected secrets replaced by `<SECRET>` tokens

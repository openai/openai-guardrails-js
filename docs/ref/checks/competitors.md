# Competitor Detection

Flags mentions of competitors from a configurable list. Scans text for mentions of configured competitor names, uses case-insensitive matching to identify competitor references, triggers tripwire when competitor mentions are detected, and helps maintain business focus and prevent information sharing.

## Configuration

```json
{
    "name": "Competitors",
    "config": {
        "keywords": ["competitor1", "rival-company.com", "alternative-provider"]
    }
}
```

### Parameters

Set `keywords` to the list of competitor names, domains, or identifiers to detect.

## Implementation Notes

- The check uses the [Keyword Filter](/ref/checks/keywords/) to match names after removing Unicode default-ignorable characters and applying NFKC normalization.
- **Case Insensitive**: Detects variations in capitalization

## What It Returns

Returns a `GuardrailResult` with the following `info` dictionary:

```json
{
    "guardrail_name": "Competitors",
    "matchedKeywords": ["competitor1"],
    "originalKeywords": ["competitor1", "rival-company.com", "alternative-provider"],
    "sanitizedKeywords": ["competitor1", "rival-company.com", "alternative-provider"],
    "totalKeywords": 3,
    "textLength": 11
}
```

`matchedKeywords` lists the detected names. Compare `originalKeywords` with
`sanitizedKeywords` to see how the check normalized the configured names.

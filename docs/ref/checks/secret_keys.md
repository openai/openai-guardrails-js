# Secret Keys

Secret Keys checks text for potential API keys and credentials using known
prefixes, custom patterns, and estimates of randomness. A match triggers a
tripwire. As with any heuristic, the check can miss credentials or flag ordinary
text.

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

- `threshold` sets the minimum length, entropy and character diversity for
  detecting random-looking strings. Choose `"balanced"` (default), `"strict"`
  for higher sensitivity, or `"permissive"` for lower sensitivity.
- `custom_regex` accepts up to 32 JavaScript regular expression sources of
  up to 1,024 UTF-16 code units each. Invalid or oversized configurations
  fail validation. Patterns run against the full input and individual
  whitespace-delimited tokens, so patterns such as `"label\\s+\\w+"` can
  span words and anchored token patterns still work. If a zero-width assertion
  matches only across tokens or overlaps a full-text match, the check blocks
  and masks the entire input because it cannot safely identify the range to redact.
  The same precaution applies to a zero-width full-text match if its pattern
  contains a vertical bar, even a literal one. Prefer a pattern that consumes
  the credential itself.

## Implementation Notes

The check recognizes known prefixes inside common punctuation, quotes, JSON
and Markdown. It matches `Bearer` and the following token across whitespace.
For HTTP and HTTPS URLs, the check inspects user information, path segments,
query values and fragments for random-looking credentials. In balanced and
permissive modes, simple word-separated URL paths such as
`quick-start-guide-v2.html` and `example-configuration-v2` are exempt.

In balanced and permissive modes, the filename exemption applies only after
custom patterns and known key prefixes are checked. A token that starts with
a known prefix is flagged even if it ends in a common file extension. This
can also flag ordinary filenames such as `api-reference.md`.

The check masks whole tokens containing matches, merges overlapping ranges
and checks the remaining tokens for repeated values. A URL containing a
detected secret is masked in full.

## What It Returns

For two separate matches, `GuardrailResult.info` looks like this.

```json
{
    "guardrail_name": "Secret Keys",
    "detected_secrets": ["<SECRET>", "<SECRET>"],
    "masked_text": "First <SECRET> and second <SECRET>"
}
```

**Migration** — `detected_secrets` now contains a `<SECRET>` marker for each
redacted span, including repeated occurrences. Use `detected_secrets.length`
for the count. Code that reads or compares raw credentials must stop relying
on these entries. The same change applies to results attached to tripwire
exceptions. Avoid logging the full result because `masked_text` still includes
all surrounding text.

## Scan limits

The check accepts up to 1 MiB of UTF-8 text and reports up to 100,000
redacted spans. Custom patterns share a 50 ms execution deadline per check.
The total length of custom matches, including overlaps and token scans,
is limited to 8,388,608 UTF-16 code units per check.
The search for repeated credentials compares at most 8,388,608 UTF-16 code
units. If a scan exceeds a limit or custom pattern execution fails, the
tripwire triggers, `info.error` describes the failure, `masked_text` is
`<SECRET>`, and `detected_secrets` is empty. Check `tripwireTriggered` for
enforcement even when the count is zero.

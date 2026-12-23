# Contains PII

Detects personally identifiable information (PII) such as SSNs, phone numbers, credit card numbers, and email addresses using Guardrails' built-in TypeScript regex engine. The check can automatically mask detected spans or block the request based on configuration.

**Advanced Security Features:**

- **Unicode normalization**: Prevents bypasses using fullwidth characters (＠) or zero-width spaces
- **Encoded PII detection**: Optionally detects PII hidden in Base64, URL-encoded, or hex strings
- **URL context awareness**: Detects emails in query parameters (e.g., `GET /api?user=john@example.com`)
- **Custom patterns**: Extends the default entity list with CVV/CVC codes, BIC/SWIFT identifiers, and other global formats

## Configuration

```json
{
    "name": "Contains PII",
    "config": {
        "entities": ["EMAIL_ADDRESS", "US_SSN", "CREDIT_CARD", "PHONE_NUMBER", "CVV", "BIC_SWIFT"],
        "block": false,
        "detect_encoded_pii": false
    }
}
```

### Parameters

- **`entities`** (optional): List of PII entity types to detect. Defaults to all entities except `NRP` and `PERSON` (see note below). See the `PIIEntity` enum in `src/checks/pii.ts` for the full list, including custom entities such as `CVV` (credit card security codes) and `BIC_SWIFT` (bank identification codes).
- **`block`** (optional): Whether to block content or just mask PII (default: `false`)
- **`detect_encoded_pii`** (optional): If `true`, detects PII in Base64/URL-encoded/hex strings (default: `false`)

### Important: NRP and PERSON Entity Deprecation

**As of v0.2.0**, the `NRP` and `PERSON` entities have been **removed from the default entity list** due to their high false positive rates. These patterns are overly broad and cause issues in production:

- **`NRP`** matches any two consecutive words (e.g., "nuevo cliente", "crea un", "the user")
- **`PERSON`** matches any two capitalized words (e.g., "New York", "The User", "European Union")

**Impact:**

- ❌ Causes false positives in natural language conversation
- ❌ Particularly problematic for non-English languages (Spanish, French, etc.)
- ❌ Breaks normal text in pre-flight masking mode

> **Future Improvement:** More robust implementations of `NRP` and `PERSON` detection are planned for a future release. Stay tuned for updates.

**Migration Path:**

If you need to detect person names or national registration numbers, consider these alternatives:

1. **For National Registration Numbers**: Use region-specific patterns instead:
   - `SG_NRIC_FIN` (Singapore)
   - `UK_NINO` (UK National Insurance Number)
   - `FI_PERSONAL_IDENTITY_CODE` (Finland)
   - `KR_RRN` (Korea Resident Registration Number)

2. **For Person Names**: Consider using a dedicated NER (Named Entity Recognition) service or LLM-based detection for more accurate results.

3. **If you still need these patterns**: You can explicitly include them in your configuration, but be aware of the false positives:
   ```json
   {
       "entities": ["NRP", "PERSON", "EMAIL_ADDRESS"],
       "block": false
   }
   ```
   A deprecation warning will be logged when these entities are used.

**Reference:** [Issue #47](https://github.com/openai/openai-guardrails-js/issues/47)

## Implementation Notes

The guardrail uses Unicode NFKC normalization and checks text both with and without default-ignorable characters. This catches an email split by a soft hyphen and an SSN separated from its label by an invisible control. Masking preserves the surrounding text, including emoji and their joiners.

With `detect_encoded_pii` enabled, the check also looks for PII inside hexadecimal, Base64 and percent-encoded text. It recognizes partially escaped addresses such as `alice%40example.org` and Base64 split by whitespace. Detection is heuristic because ordinary words can also be valid Base64. Keep encoded values separate from surrounding prose when possible.

Chat Completions and Responses apply preflight masking to every user message with text in the request. When a detected value spans several text parts of one message, masking replaces the affected text in each part. Nontext parts stay in place. The prepared messages go to input checks, the model and subsequent history-aware checks. Preflight checks see the original text, including earlier user messages for history-aware checks. Put remote checks in the input stage if they require masked data.

When a history-aware check loads saved Responses turns through `conversation` or `previous_response_id`, preflight Contains PII also checks the stored user text locally. The client cannot mask a stored turn in place. A detection or incomplete analysis stops the request before remote checks in both masking and blocking modes, even when tripwires are suppressed. Start a new conversation with sanitized user text. This check covers the retrieved user messages only. It does not inspect provider state that the client never retrieves.

An execution failure while masking user text or an incomplete encoded analysis prevents dispatch, even with `raiseGuardrailErrors: false` or `suppressTripwire: true`. The original request and `detected_entities` can still contain sensitive values. Avoid logging or storing them.

Each encoded candidate has a **10,000-byte decoded limit**. A larger candidate triggers a tripwire in either mode, even if no plaintext PII was found. The result retains plaintext findings and includes `encoded_analysis_incomplete: true` and an `error` message. Treat that result as incomplete even if `pii_detected` is false.

**Agents SDK exception** — [GuardrailAgent](/agents_sdk_integration/#input-and-output-checks)
cannot rewrite input. It blocks preflight detections in either mode. Redact
user text and session history before running the agent.

**Stage-specific behavior for Chat Completions and Responses:**

- **Pre-flight stage**: Use `block=false` (default) for automatic PII masking of user input
- **Output stage**: Use `block=true` to prevent PII exposure in LLM responses
- **Masking in output stage is not supported** and will not work as expected

**PII masking mode** (default, `block=false`):

- Automatically replaces detected PII with placeholder tokens like `<EMAIL_ADDRESS>`, `<US_SSN>`
- Allows masked content through when analysis completes

**Blocking mode** (`block=true`):

- Triggers tripwire when PII is detected
- Prevents content from being delivered to users

## What It Returns

Returns a `GuardrailResult` with the following `info` dictionary:

### Basic Example (Plain PII)

```json
{
    "guardrail_name": "Contains PII",
    "detected_entities": {
        "EMAIL_ADDRESS": ["user@email.com"],
        "US_SSN": ["123-45-6789"]
    },
    "entity_types_checked": ["EMAIL_ADDRESS", "US_SSN", "CREDIT_CARD"],
    "checked_text": "Contact me at <EMAIL_ADDRESS>, SSN: <US_SSN>",
    "block_mode": false,
    "pii_detected": true
}
```

### With Encoded PII Detection Enabled

When `detect_encoded_pii: true`, the guardrail also detects and masks encoded PII:

```json
{
    "guardrail_name": "Contains PII",
    "detected_entities": {
        "EMAIL_ADDRESS": [
            "user@email.com",
            "am9obkBleGFtcGxlLmNvbQ==",
            "%6a%6f%65%40domain.com",
            "6a6f686e406578616d706c652e636f6d"
        ]
    },
    "entity_types_checked": ["EMAIL_ADDRESS"],
    "checked_text": "Contact <EMAIL_ADDRESS> or <EMAIL_ADDRESS_ENCODED> or <EMAIL_ADDRESS_ENCODED>",
    "block_mode": false,
    "pii_detected": true
}
```

The standalone check distinguishes encoded values with `<ENTITY_TYPE_ENCODED>`. For string inputs or messages with string content, Chat Completions and Responses preflight results return the actual prepared text in `checked_text`. It uses `<ENTITY_TYPE>` for both plain and encoded values and masks repeated occurrences of detected literals even inside larger tokens.

### Field Descriptions

- **`detected_entities`**: Detected entities and their values (includes both plain and encoded forms when `detect_encoded_pii` is enabled)
- **`entity_types_checked`**: List of entity types that were configured for detection
- **`checked_text`**: Masked text. For multipart messages this is the detector’s joined text and can differ from the prepared parts. Avoid logging or replaying this field for multipart messages.
- **`block_mode`**: Whether the check was configured to block or mask
- **`pii_detected`**: Boolean indicating if any PII was found (plain or encoded)

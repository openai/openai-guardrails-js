# URL Filter

Advanced URL detection and filtering guardrail that prevents access to unauthorized domains. Uses comprehensive regex patterns and robust URL parsing to detect various URL formats, validates them against security policies, and filters based on a configurable allow list.

**Key Security Features:**

- Prevents credential injection attacks (`user:pass@domain`)
- Blocks typosquatting and look-alike domains  
- Restricts dangerous schemes (`javascript:`, `data:`)
- Supports IP addresses and CIDR ranges
- Configurable subdomain matching

## Configuration

The filter validates settings when the guardrails are initialized. Supply
`url_allow_list` as an array of strings and use booleans for `block_userinfo`
and `allow_subdomains`. For `allowed_schemes`, use a string, an array of
strings or a JavaScript `Set` of strings with at least one nonempty scheme.

### Destination matching

The filter uses the WHATWG URL parser to compare hosts and paths. For example,
`https://example.com/docs\..\private` resolves to `/private` and fails an
allow list restricted to `https://example.com/docs`. Results retain the
original link text.

- Separate links with whitespace. The filter recognizes some adjacent links,
  such as `https://example.com/docs,https://other.example`, and checks both
  the full token and the links it identifies. Other punctuation and link
  combinations may be treated as part of a single URL.
- Literal angle brackets can be part of a URL path. For a path in plain
  text the filter also checks the uninterrupted token across the bracket.
  Percent-encode angle brackets in URLs and separate links with whitespace.
- To limit repeated parsing of the same text, the filter tracks overlapping
  candidates separately in each scan. Explicit and scheme-relative URLs
  share one scan. Paths on bare domains and paths on bare IPv4 addresses
  each have their own scan. If a scan exceeds 16 overlapping candidates,
  the filter blocks the enclosing token and keeps checking individual
  links. Adjacent links can be independent, and there is no overall limit
  on the number of links in the text.
- A scheme-relative link such as `//example.com/docs` follows the same
  destination rules as a bare URL. Scheme restrictions apply when the link
  includes an explicit scheme.
- Enclose IPv6 addresses in brackets, including in allow list entries such as
  `https://[2001:db8::1]:8443/docs`.
- IPv4 address and CIDR entries match only IPv4 hosts. Numeric forms such as
  `//3221225985` resolve to `192.0.2.1`. DNS names never match an IPv4 range,
  even `0.0.0.0/0`.

### Control characters and scope

The filter checks `mailto:` links against `allowed_schemes` even when the
recipient domain appears in `url_allow_list`. Allowing `mailto` permits mail
links regardless of the recipient domain.

The filter rejects `http`, `https`, `ftp`, `data`, `javascript`, `vbscript`, and `mailto`
scheme prefixes with TAB, LF, or CR between their letters or before the colon
when a URL-like continuation immediately follows: `//` and URL content for
`http`, `https`, and `ftp`, or non-whitespace content for the other schemes.
Scheme-like words inside an already-detected URL retain the existing handling.
WHATWG URL parsers remove those characters, so ordinary whitespace-based
detection could otherwise miss the scheme. The original prefix is reported in
`detected` and `blocked` with an ambiguous-scheme reason, even if its destination
or scheme would otherwise be allowed. Ordinary line breaks between URLs or prose
remain text boundaries.

This check scans URLs in text; it does not validate every possible interpretation
of the entire input as one URL. In particular, this scheme-prefix fix does not
change handling of control characters in hosts, paths, queries, or fragments.
Applications making network requests must separately validate the exact URL they
will request, including redirect destinations and resolved addresses. Passing
this text filter alone is not an SSRF-prevention guarantee.

### Example

```json
{
    "name": "URL Filter",
    "config": {
        "url_allow_list": ["example.com", "192.168.1.100", "https://api.service.com/v1"],
        "allowed_schemes": ["https"],
        "block_userinfo": true,
        "allow_subdomains": false
    }
}
```

### Parameters

- **`url_allow_list`** (optional): List of allowed domains, IP addresses, CIDR ranges, or full URLs.
    - Default: `[]` (blocks all URLs)

- **`allowed_schemes`** (optional): Set of allowed URL schemes/protocols. 
    - Default: `["https"]` (HTTPS-only for security)

- **`block_userinfo`** (optional): Whether to block URLs containing userinfo (`user:pass@domain`) to prevent credential injection attacks.
    - `true` (default): Blocks URLs containing userinfo
    - `false`: Allows URLs containing userinfo


- **`allow_subdomains`** (optional): Whether to allow subdomains of allowed domains.
    - `false` (default): Only exact domain matches (e.g., `example.com` allows `example.com` and `www.example.com`)
    - `true`: Allows subdomains (e.g., `example.com` allows `api.example.com`)

## Implementation Notes

- Detects URLs, domains, and IP addresses using regex patterns
- Validates URL schemes and security policies  
- Supports exact domain matching or subdomain inclusion
- Handles IP addresses and CIDR ranges

## What It Returns

Returns a `GuardrailResult` with the following `info` dictionary:

```json
{
    "guardrail_name": "URL Filter (Direct Config)",
    "config": {
        "allowed_schemes": ["https"],
        "block_userinfo": true,
        "allow_subdomains": false,
        "url_allow_list": ["example.com"]
    },
    "detected": ["https://example.com", "https://user:pass@malicious.com"],
    "allowed": ["https://example.com"],
    "blocked": ["https://user:pass@malicious.com"],
    "blocked_reasons": ["https://user:pass@malicious.com: Contains userinfo (potential credential injection)"]
}
```

### Response Fields

- **`guardrail_name`**: Name of the guardrail that was executed
- **`config`**: Applied configuration including allow list, schemes, userinfo blocking, and subdomain settings
- **`detected`**: All URLs detected in the text using regex patterns
- **`allowed`**: URLs that passed all security checks and allow list validation
- **`blocked`**: URLs that were blocked due to security policies or allow list restrictions
- **`blocked_reasons`**: Detailed explanations for why each URL was blocked

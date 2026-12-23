# @openai/guardrails

## 0.4.0

### Minor Changes

- abfc8ce: Preserve Responses tool namespaces in history and completed responses. Prompt Injection Detection now includes text from streamed function and custom tool results in the judge request and excludes file and image attachments from tool result text. Provide a text user goal when checking Chat Completions and Responses tool actions. Image and file descriptors alone cannot supply a goal. Without a goal, checks on pending tool results and new output actions report an execution failure. The default policy stops the request or delivery.
- 88ea704: Evaluations now reject oversized datasets and runs before dispatching any guardrail checks. Split large JSONL files into smaller runs, shorten long conversations, or reduce the number of stages and benchmark models. See the evaluation guide for limits.
- 8c98922: Validate protected Chat and Responses streams before releasing text or tool calls. Text checks include available audio transcripts, plaintext Responses reasoning summaries and reasoning text. Remote text checks receive these fields.
  
  Breaking change for streams with output guardrails. The first iteration now waits for the complete stream and its checks. A blocking tripwire rejects before any event. With `suppressTripwire: true`, inspect the results on each event before using the output. Use standard SDK events without `__synthesizeEventData`. Allow for the delay and handle `GuardrailExecutionError` when a protected stream exceeds the size, count or five-minute limits. Streams without output checks remain live and omit `accumulated_text` above 4 MiB.
  
  Protected Responses streams now reject inconsistent snapshots and unsupported actions, including MCP approval requests, shell, patch, computer and client-executed tool search calls. Use function or custom tools for actions that need streaming output checks.
- 0dd08d0: Chat Completions and Responses now wait for input checks before model dispatch, including streaming requests. Preflight masks detected PII across text parts and earlier user messages before input checks. For string content the preflight PII result now reports the prepared text in `checked_text`, including masked repeats of detected values. Failed or incomplete preflight masking stops dispatch even when tripwires are suppressed. Checking each supplied user turn can increase latency and remote check costs. Pass the request body in the first argument to `create` because body overrides in request options are rejected.
- aab950b: `validateJson` and `OutputSchema.validateJson` now reject missing nested fields, incorrect property and array item types, forbidden extra fields and values outside `enum`.
  
  Both validators now throw for invalid schemas, unsupported keywords and schema JSON nested beyond 100 levels. Use `type`, `properties`, `required`, `additionalProperties`, `items`, `enum` and `const`, or use a dedicated JSON Schema validator for constraints such as `$ref`, `pattern` and `anyOf`. Valid wrapped outputs still return the unwrapped value.
- 3d8ca35: Secret Keys detects wrapped keys, Bearer credentials, URL secrets and multiword custom patterns. It bounds scanning and masking work and blocks incomplete scans. The `detected_secrets` array now contains `<SECRET>` markers. Use its length for the number of redacted spans and stop relying on raw values. Check custom patterns against the documented limits.
- d04113b: Saved evaluation and benchmark reports omit sample IDs, inputs, details, extra labels, custom metrics and raw timings. Benchmark rows keep only the first check in the stage. Use evaluation mode for all measured checks. Join JSONL rows by their one-based position in an ordered dataset and use in-memory results for detailed diagnostics. Treat saved outcomes and configured names as sensitive.
- 01af373: When a Responses check loads stored history, preflight Contains PII stops the request if it detects PII in saved user text or cannot complete the analysis. This applies in masking and blocking modes, even with suppressed tripwires. The client cannot rewrite provider history. Start a new conversation with sanitized user text.
- 08c8f33: Evaluation now requires explicit credentials for Azure and custom endpoints. Replace the CLI API key flag with OPENAI_API_KEY for default OpenAI or GUARDRAILS_EVAL_API_KEY for an explicit endpoint. In code, pass apiKey with baseUrl or azureEndpoint. Replace implicit OPENAI_BASE_URL routing, clear OPENAI_CUSTOM_HEADERS for alternate providers and use direct URLs. Azure uses the SDK's Azure client and API version. Moderation reports failed checks for missing endpoints and empty results and never retries a different provider.
- 7051d9a: History-aware Responses checks now read stored conversations and previous response inputs and outputs under the configured client's credentials. For stored history, move per-request headers, query and transport overrides to client configuration or `withOptions()` so checks use the same project. Missing or incomplete history and tool continuations without a user goal stop the request with `GuardrailExecutionError` before model dispatch. Give the client read access, supply input through `create` parameters instead of overriding the body, and start a new conversation with an explicit goal when history exceeds 10 pages, 500 items, 4 MiB or 15 seconds.
- 9fc7397: GuardrailAgent now blocks preflight inputs that require masking. Redact user text before running the agent. Structured output checks inspect the complete JSON object and can run again on decoded text when it contains escapes. Apply non-JSON transformations after the run. With output checks, structured `Agent.asTool()` results default to the transformed JSON value. Keep schema transforms deterministic and review custom extractors for raw data. Secret Keys scores field names and values without JSON punctuation, checks individual strings and stops structured results with more than 128 distinct string values.
  
  Use a fresh `RunContext` for each ESM run. Preflight stops overlapping checks on a shared context. Use the matching CommonJS Runner when deferring pending input with a filter. With pending input, preflight can recheck earlier messages and repeat remote calls on resume. Custom preflight checks can run once per distinct user text, including pending messages on resume. Account for additional requests if your custom check calls a remote service.
  
  Prompt Injection Detection checks each function call before execution and each result before reuse, including replacement messages from tool guardrails. For tools with `outputSchema`, handle malformed JSON arguments, denied approvals and input rejections as `ToolCallError` in your application. The detector disables unchecked pre-execution `errorFunction` fallbacks.
  
  The detector adds judge requests and requires a text user goal. For tools without `outputSchema`, the judge can see both the SDK's serialized result and the joined text that Chat Completions receives. Use the matching CommonJS Runner when resuming with new input, a fresh `RunContext` per run, and `RunState.fromStringWithContext()` to restore injected judge clients.
  
  With this detector enabled, configure tools on the agent. The agent overrides saved prompt tools. Remove `additional_tools` and `tool_search_output` from supplied history. Pass input through the Runner. The detector rejects `providerData` overrides for tools, web search, input and messages. Wrap unsupported tools as local functions or protect them separately outside the guarded agent. Enabled handoffs stop the run. Use `Agent.asTool()` for guarded delegation. Validate child model timeouts before running sibling tools. Disable deferred loading for child functions requiring approval so the SDK can restore their approvals.
  
  Bind custom tool methods that rely on private fields or exact `this` identity to their instance before adding the tool. Leave the functions returned by the SDK's `tool()` helper unchanged to preserve input parsing during approval.
  
  Keep guardrail hooks configurable or writable on mutable tools, or freeze the whole tool. The detector rejects individual locked hook properties that prevent installing checks.
- 7c8a410: Evaluation, benchmarking and latency measurements now reject failed guardrail decisions instead of counting them as negatives. Resolve check failures and rerun the evaluation. Supply JSON boolean values in the expected trigger map. Invalid labels now fail dataset validation.
- c01670e: Guardrail execution failures now raise by default. Chat Completions and Responses stop before model dispatch on preflight or input failure. Output errors stop protected streams before their first event. A textless tool reply can now surface the empty-text error from Contains PII.
  
  To retain the previous error policy, pass `false` as the third argument to `GuardrailsOpenAI.create` or `GuardrailsAzureOpenAI.create`, the fourth to `runGuardrails`, or the fifth to `GuardrailAgent.create`. Use `runGuardrails` instead of `checkPlainText` to inspect failed results. Positive provider `content_filter` decisions in checks using `runLLM` now trigger tripwires even when execution errors are handled manually.

### Patch Changes

- 545d172: URL Filter checks path continuations across literal angle brackets in plain text, including scheme-relative links. Percent-encode angle brackets inside URLs and separate adjacent links with whitespace.
- ccb0af0: Benchmark mode now compares `gpt-6.2-sol` and `gpt-6-luna` when you omit `--models`. Pass `--models` to choose your own models or deployment names. GPT-6 checks now use the model's default temperature.
- e611a97: Benchmark reports now keep model and guardrail names within the selected output directory by percent-encoding reserved filename characters. Runs use a fresh directory when a name is already taken. Use the returned or logged directory path when locating reports.
- 72c6e53: Secret Keys now checks known key prefixes before exempting filenames in balanced and permissive modes. Filenames that begin with a recognized prefix, such as `api-reference.md`, can now trigger the guardrail. Detected tokens with internal `#` or `*` markers are also masked in the original text.
- cfbfdb5: LLM guardrails that use `chat-latest` on the global OpenAI endpoint now omit `temperature` to avoid a 400, including when you use mutual TLS. You can keep your existing guardrail configuration and request settings.
- 0e1be47: URL Filter now checks bracketed IPv6 addresses, scheme-relative links, bracketed script payloads and paths containing backslashes. DNS names can no longer match IPv4 rules, and long invalid hostnames scan faster. Invalid URL Filter settings now fail when guardrails are initialized. Check your settings against the documented configuration types.
  
  URL Filter blocks an ambiguous token if a scan exceeds 16 overlapping candidates. Explicit and scheme-relative URLs share a scan. Paths on bare domains and bare IPv4 addresses have separate scans. Use whitespace between adjacent links to keep them unambiguous.
- 71f393c: Allow `createOpenAIVectorStoreFromPath` to upload supported documents from directories whose names contain dots, such as `documents.v1`. Unsupported files remain excluded.
- 91918f0: In-memory vector stores now reject additions and deletions when created with `readOnly: true`. `createOpenAIVectorStoreFromPath` now stops polling on errors and requests cancellation after 30 minutes of waiting for file processing.
- ec5ef29: Chat Completions and Responses now keep each custom guardrail decision separate when a check reuses or freezes its result. Chat validates choices concurrently, including when streaming. Within one response, calls to the same configured guardrail run in order so it can safely reuse its result. This can increase latency for multiple choices. Independent checks still run in parallel. Incremental evaluations capture turn details separately.
  
  Return fresh plain data from custom checks, especially across concurrent calls. Snapshots are shallow. Prefer pre-redacted diagnostics. If a serializer uses stage or turn annotations for redaction, leave it unbound and read public fields on the snapshot through `this`. A serializer bound to the original instance can miss those annotations and expose private text. Only bind private-field serializers that work independently of SDK annotations, using a fresh instance for each result.
  
  For evaluation metadata with private fields, use reversible setters with matching getters. On frozen metadata, provide precomputed values or have computed redactions and scores read their turn annotations through `this`. The SDK can call setters on the original instance and restore readable values after capturing the turn. Evaluation stops if that instance cannot accept an annotation needed for scoring or redaction. Return a fresh instance if a setter is write-only or has other side effects. For proxy metadata, supply the trigger role and message explicitly if needed. Evaluations avoid injecting raw messages or undeclared roles into proxies.
  
  For computed decisions and execution status, prefer a writable `info` data property. As in earlier releases, a custom `info` setter runs once on the original result for each stage assignment. Its changes stay on that object. The SDK saves the decision and metadata immediately, before the next check can reuse the result. Keep decision inputs in enumerable fields or in the check itself. A setter that replaces metadata with the assigned object can drop non-enumerable fields or detach earlier references. Return fresh results when a setter depends on prior state. On frozen records, return `tripwireTriggered` and any `executionFailed` flag as boolean data properties. A negative getter result with read-only `info` cannot be verified because the original object cannot receive the current stage. An unverifiable execution status follows the configured execution error policy.
  
  The SDK stops the request or withholds the output if it cannot verify a decision. This includes failed reads of `info` or the decision, rejected stage assignments and unreadable masks produced by a preflight setter. This applies even with `raiseGuardrailErrors: false`. Explicit tripwire suppression in reporting mode still returns failures and applies readable masks. If a staged mask cannot be read, a readable alternative from the same check must redact the input. The client stops even under suppression if the staged metadata is unreadable, a mask would require running a getter on incomplete data or the replacement could belong to a previous request.
  
  For writable results, include `detected_entities: {}` with text-only masks on string input and provide literal entity mappings for message arrays. A frozen result can supply `checked_text` alone for a string or a single text part. The client stops a request if a recovered replacement conflicts with another replacement, cannot be verified against literal masks, or would need to be split across multiple text parts.
- 84bf45f: Non-streaming Chat Completions and Responses output checks now inspect function arguments and custom tool inputs. Prompt Injection Detection runs once per choice. Other text checks, including custom checks that request history, run separately for assistant text, each tool input and any additional decoded argument text. This can increase the number of results, latency and API costs.
  
  Prompt Injection Detection evaluates complete parallel batches even when they exceed `max_turns`. Prompt Injection Detection and Hallucination Detection keep judge instructions separate from untrusted evidence.
- 91918f0: Keyword Filter and Competitors now detect terms obscured by invisible Unicode characters or compatibility forms such as full-width letters. URL Filter applies `allowed_schemes` to `mailto:` links even when the recipient domain is allowed. Include `mailto` in `allowed_schemes` to permit mail links.
- 641722f: Inline pipeline JSON now loads correctly when values contain URLs, moderation categories such as `self-harm/intent`, escape sequences, or `.json` filenames. If a relative file path itself starts with `{"`, prefix it with `./` to distinguish it from inline JSON.
- 519c465: The evaluation CLI and `GuardrailEval.run()` now preserve each stage's results and metrics across concurrent runs. Update scripts that expect timestamp-only filenames to match the new `_{timestamp}_{run_id}_{stage}` suffix. Standalone `JsonResultsReporter.save()` calls keep timestamp-only filenames and reject collisions with `EEXIST` to protect existing files.
- 8068af7: Prompt Injection Detection now checks actionable history before parsing fallback input. It reports `executionFailed` and respects `raiseGuardrailErrors` if conversation processing fails. Flatten fallback JSON nested more than 64 levels below the root before passing it to the check.
- 7feaba6: Mask folded Base64 PII split across message parts before sending Chat Completions and Responses requests. Bound the cost of processing long runs of combining marks.
  
  Redact overlapping occurrences of the same custom Secret Keys pattern in diagnostics. Scans block if custom matches exceed 8,388,608 UTF-16 code units in total, including overlaps and token scans. Zero-width matches with ambiguous spans can now mask the entire input. Prefer patterns that consume the credential.
- 91918f0: Escape control characters in evaluation sample IDs when logging warnings and errors. Hallucination Detection now reports malformed JSON without including model output in logs or parse errors.
- 163e8c9: Improve PII detection and masking for invisible characters, partially URL-encoded addresses and folded Base64. Enforce the 10 KB limit before decoding and reduce processing time for long inputs with many potential matches.

## 0.3.0

### Minor Changes

- a1b8172: **Breaking changes — Zod 4, OpenAI 7, and Agents SDK 0.17.** Upgrade applications sharing schemas or clients with Guardrails to the following dependency versions:

  | Dependency | Guardrails 0.2.1 | Guardrails 0.3.0 |
  | --- | --- | --- |
  | `zod` | `^3.22.0` | `^4.5.4` |
  | `openai` | `^4.0.0` | `^7.9.0` |
  | `@openai/agents` | `^0.1.3` | `^0.17.2` |

  - **Zod:** Custom configuration, context, and output schemas must use Zod 4. Migrate `.errors` to `.issues`, single-argument `z.record()` calls to key/value schemas, and review default parsing behavior. Exported schema definitions now use Zod 4 internals.
  - **OpenAI:** Shared clients, inherited methods, request/response types, and options now follow OpenAI 7. Custom fetch implementations must use Web `Response` objects; error headers use `Headers`. Replace `httpAgent` with supported `fetchOptions` and migrate inherited `beta.chat.completions` calls to `chat.completions`.
  - **Agents:** Upgrade directly installed `@openai/agents` alongside Guardrails and use Zod 4 for tool and structured-output schemas. Review directly used Agents APIs when moving from 0.1.x to 0.17.x.

  Follow the [0.2.1 → 0.3.0 upgrade guide](https://github.com/openai/openai-guardrails-js/blob/main/docs/sdk_migration.md) for installation commands, migration details, and verification steps. Update dependency overrides or resolutions that pin older SDKs. Pipeline JSON and the Guardrails factory entry points remain unchanged; inherited SDK methods are not automatically guarded.

  Preserve built-in LLM output field instructions, independent PII configuration defaults, session-backed Agents history, blocking preflight checks, provider authentication, and initialized guarded clients returned by `withOptions()`.

- b247695: **Breaking change:** Require Node.js 22.13 or later in the 22.x series, or Node.js 24 or newer (`^22.13.0 || >=24.0.0`). Support for Node.js 18 and 20 is removed; Node.js 22.0–22.12 and 23 are also unsupported. Upgrade applications on unsupported versions before installing this release. ([#92](https://github.com/openai/openai-guardrails-js/pull/92), [#82](https://github.com/openai/openai-guardrails-js/pull/82))
- b247695: Allow passing per-request OpenAI options to responses and chat completion create methods. ([#63](https://github.com/openai/openai-guardrails-js/pull/63))

### Patch Changes

- b247695: Preserve explicit URL schemes during URL Filter extraction so configured scheme restrictions apply to the original URL. Independently validate bare URLs even when another URL uses the same host. ([#105](https://github.com/openai/openai-guardrails-js/pull/105))
- 08a5d02: Exclude system and developer messages from Jailbreak's conversation analysis to avoid treating application instructions as user jailbreak attempts. Multi-turn context is preserved for the remaining messages. Keep untrusted user input in user messages; text supplied directly to the check is still evaluated.
- b247695: Fix false positives in Finnish personal identity code detection that could incorrectly mask or block non-PII text. ([#88](https://github.com/openai/openai-guardrails-js/pull/88))
- b247695: Enforce configured path, query, and fragment restrictions for full IPv4 URL allowlist entries. Bare IP and CIDR entries retain their host-wide matching behavior. ([#100](https://github.com/openai/openai-guardrails-js/pull/100))
- b247695: Prevent excessive processing time when LLM-based guardrails check long system prompts for existing JSON output instructions. ([#85](https://github.com/openai/openai-guardrails-js/pull/85))
- b247695: Prevent excessive processing time for Keyword Filter and Competitors configurations containing long keywords with trailing punctuation, without changing matching behavior. ([#84](https://github.com/openai/openai-guardrails-js/pull/84))
- b247695: Honor `raiseGuardrailErrors` for output checks in streaming and non-streaming Chat Completions and Responses, for both OpenAI and Azure clients. Strict mode now propagates output-check execution errors; the default execution-error policy and genuine guardrail violation behavior remain unchanged. ([#103](https://github.com/openai/openai-guardrails-js/pull/103))
- b247695: Preserve plaintext PII findings when optional encoded analysis exceeds its decoded-size limit. Report incomplete analysis as a blocking tripwire so preflight checks do not continue under the default execution-error policy. ([#102](https://github.com/openai/openai-guardrails-js/pull/102))
- b247695: Fix preflight PII masking in Chat Completions and Responses to mask the intended user message when conversation history contains messages without text. ([#98](https://github.com/openai/openai-guardrails-js/pull/98))
- b34480c: Use Structured Outputs for standard LLM guardrail results on OpenAI's GPT-4.1,
  GPT-4.1 mini, and GPT-4.1 nano models, including their 2025-04-14 snapshots, to
  require the decision and confidence fields even for benign input. Reasoning is
  required when enabled. Other models, providers, and custom output schemas retain
  their existing JSON mode behavior.

  Prevent validation-error logging from invoking Node's exception object inspector
  so that guardrail execution failures retain their diagnostics and token usage.

- 7c88658: Preserve LLM guardrail error results and available token usage when console logging throws, including when Node.js cannot inspect a validation error.
- 6c13ba0: Make LOCATION PII matching run in linear time while preserving street-address detection and masking for plaintext and decoded content.
- d8ff905: The URL Filter now rejects `http`, `https`, `ftp`, `data`, `javascript`, and
  `vbscript` URL scheme prefixes containing embedded TAB, LF, or CR characters,
  including when the destination is allowlisted. These ambiguous prefixes are
  reported in `detected` and `blocked` with their original control characters.
  Ordinary prose labels and scheme-like words inside existing URLs retain their
  previous handling.
- aa0f374: Preserve the latest user goal when limiting prompt injection detection history, so recent tool actions are still analyzed with small `max_turns` windows, including single-turn mode. Older context remains bounded and no configuration changes are required.
- b247695: Run configured output guardrails on Responses streaming text for both OpenAI and Azure clients. Streaming text now reaches periodic and final output checks without duplicating text from completion snapshots. ([#101](https://github.com/openai/openai-guardrails-js/pull/101))
- 2480b7c: Prevent malformed provider errors from interrupting LLM guardrail error recovery. Preserve ordinary error messages and existing provider content-filter decisions when reporting failures.
- b247695: Fix provider detection so custom endpoints are not incorrectly treated as supporting OpenAI's `safety_identifier` parameter. ([#87](https://github.com/openai/openai-guardrails-js/pull/87))
- b247695: Prevent excessive processing time when the Secret Keys guardrail checks URL-like text, while preserving existing secret detection behavior. ([#86](https://github.com/openai/openai-guardrails-js/pull/86))
- b247695: Fix URL allowlist matching to preserve case in paths, query strings, and fragments, so URLs must match the configured resource's case. Scheme and hostname matching remain case-insensitive. ([#99](https://github.com/openai/openai-guardrails-js/pull/99))
- 46f16ba: Validate every Chat completion choice independently, including streamed alternatives, with concurrent output checks. Preserve ordered final results and strict execution-error handling. Multi-choice streams now return final validation results even when tripwire exceptions are suppressed.

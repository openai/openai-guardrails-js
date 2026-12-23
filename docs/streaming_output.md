# Streaming output {#streaming-vs-blocking}

Chat Completions and Responses run preflight and input checks before sending
the model request.

## Non-streaming requests {#non-streaming-blocking-safe-and-reliable-default}

With the default `stream: false`, the client checks the
completed response and returns it in one piece.

## Streaming requests {#streaming-fast-but-less-safe}

With `stream: true`, the client returns an async iterator. When the pipeline
has **output guardrails**, the first iteration waits for the complete stream
and its checks. The client then replays the original events in order, followed
by a final summary with `guardrail_results`. Allow for this delay when setting
timeouts. A blocking tripwire or strict execution failure rejects iteration
before any event or summary reaches the caller.

Without output guardrails, events arrive as the model generates them. The
client keeps up to 4 MiB of text for the optional `accumulated_text` summary.
Larger streams continue live and omit that field. Consume the original events
if your application needs the full text.

## Checking text and tools

The client checks assistant text or refusals for each Chat choice separately.
For Responses it checks each distinct message, text part and the combined
answer. This keeps commentary from hiding a match in the final answer.
Assistant audio transcripts receive separate text checks. If a protected
stream contains only a transcript, the summary uses that transcript as its text.

Responses plaintext reasoning summaries and reasoning text also go to the
configured text checks, including remote checks. The client checks both replay
order and part order when they differ. Each stays separate from the
answer and from `accumulated_text`. The client excludes encrypted reasoning,
binary audio and image data, and event metadata from these checks. Replayed
events still carry the original data. Display only `response.output_text.delta`
events when showing the answer.

The client assembles function arguments and custom tool inputs across events,
including deprecated Chat function calls. Prompt Injection Detection receives
the tool batch and conversation context once per choice. This includes text from
function and custom tool results in Responses output items, including text
parts alongside files and images. The judge does not receive file or image
data from those streamed results. A namespaced Responses
tool includes both `tool_namespace` and `tool_name` in that evidence.
Conflicting message parts, item identities, tool namespaces or a mix of prose
and refusal text cause an error before delivery.

**Breaking change for Responses tools.** Protected streams now reject MCP
approval requests, shell and local shell calls, patch operations, computer
actions, client-executed tool searches and unsupported `tool_call` items.
This includes command and patch deltas even when the stream has no final
item. These events raise `GuardrailExecutionError` even with suppressed
tripwires. Use function or custom tools for actions that need streaming
output checks. Validate tool inputs and authorize actions independently.

These checks do not validate or prevent server-executed tools such as web
search, code interpreter or remote MCP calls. Configure permissions and
approval controls on the provider side before enabling those tools.

By default, a failed output check raises before the first event. Pass `false`
as the third argument to `GuardrailsOpenAI.create` or `GuardrailsAzureOpenAI.create`
only if you can continue without a guardrail decision. In that mode, inspect
`executionFailed` in the results. Tripwire suppression leaves the execution
error policy unchanged. With
[`suppressTripwire: true`](/tripwires/), the client returns violations for your
application to handle. Checked events and the final summary carry the same
output results, even for a short stream. Inspect results before displaying
text or acting on a call. Count guardrail token usage once per stream.

```typescript
const stream = await client.guardrails.responses.create({
  model: 'gpt-6.3-astra',
  input: 'Summarize the schedule',
  stream: true,
  suppressTripwire: true,
});

for await (const event of stream) {
  const results = event.guardrail_results;
  if (results.tripwiresTriggered || results.allResults.some(r => r.executionFailed)) {
    break;
  }
  if ('type' in event && event.type === 'response.output_text.delta' &&
      'delta' in event && typeof event.delta === 'string') {
    process.stdout.write(event.delta);
  }
}
```

## Limits with output guardrails

Each stream allows up to 16,384 decoded events and 4 MiB of event JSON
including metadata. Normalized input history has a separate 4 MiB limit and
allows 500 entries. The client supports up to 16 Chat choices, 500 Responses
output items and 128 function or custom calls across the stream. The 128
Responses text parts allowed per stream include message, reasoning summary
and reasoning text parts. Use standard SDK events. Event envelopes such as those produced
by `__synthesizeEventData: true` raise `GuardrailExecutionError`. Collection
and validation have a shared five-minute deadline starting on first iteration.

Exceeding a limit raises `GuardrailExecutionError` before delivery, even with
suppressed tripwires. Reduce output length, choices or history, or use a
non-streaming request when these limits are unsuitable. Pass a request
`signal` to cancel collection or stop waiting for validation. A check that
has already started may continue to run.

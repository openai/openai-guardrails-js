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

The client checks complete text for each Chat choice separately. It checks
assistant audio transcripts as a separate text field when present. These
checks do not decode or validate the audio itself. For a protected stream
with only a transcript, the summary uses that transcript as its text.

The client assembles
function arguments and custom tool inputs across events, including deprecated
Chat function calls. Responses can repeat a value in several completion events.
The client checks each distinct message and text part as well as the combined
text. This keeps commentary from hiding a match in the final answer. Prompt
Injection Detection receives the tool batch and conversation context once
per choice. A namespaced Responses tool includes both `tool_namespace` and
`tool_name` in that evidence. Conflicting message parts, item identities,
tool namespaces or a mix of prose and refusal text cause an error before delivery.

**Breaking change for Responses tools.** Protected streams now reject local
shell, shell, patch, computer and client-executed tool search calls. This
includes command and patch deltas, even when the stream has no final item.
These actions and unsupported `tool_call` items raise `GuardrailExecutionError`
even with suppressed tripwires. Use function or custom tools for actions that
need streaming output checks. Validate tool inputs and authorize actions
independently before running a tool. These checks cannot prevent tools from
executing on the provider's servers.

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
output items, 128 Responses text parts and 128 function or custom calls across
the stream. Use standard SDK events. Event envelopes such as those produced
by `__synthesizeEventData: true` raise `GuardrailExecutionError`. Collection
and validation have a shared five-minute deadline starting on first iteration.

Exceeding a limit raises `GuardrailExecutionError` before delivery, even with
suppressed tripwires. Reduce output length, choices or history, or use a
non-streaming request when these limits are unsuitable. Pass a request
`signal` to cancel collection or stop waiting for validation. A check that
has already started may continue to run.

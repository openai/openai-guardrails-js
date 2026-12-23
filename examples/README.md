# Guardrails TypeScript examples

Run an example from the repository root with Node.js 22.13+ on the 22.x line or Node.js 24+. Set `OPENAI_API_KEY` in your environment for the OpenAI examples. They make live API requests.

```bash
npm ci
npx tsx examples/basic/hello_world.ts
```

Use synthetic inputs while experimenting. Some examples display model output, tool arguments or guardrail details.

| Example | What to try |
| --- | --- |
| [Hello world](basic/hello_world.ts) | Send a second message to continue a Responses conversation. |
| [PII masking](basic/pii_mask_example.ts) | Inspect how preflight prepares text before a Chat Completions request. |
| [Streaming](basic/streaming.ts) | Observe that output checks finish before the first event reaches the application. |
| [Suppressed tripwires](basic/suppress_tripwire.ts) | Read violations from the result. Execution errors still throw by default. |
| [Agents SDK](basic/agents_sdk.ts) | Run a guarded agent and keep conversation history locally. |
| [Prompt Injection Detection](basic/multiturn_with_prompt_injection_detection.ts) | Check function calls and results over multiple turns with mock tools. The model and judge calls are live. |
| [Azure OpenAI](basic/azure_example.ts) | Use an Azure deployment for Chat Completions and model-based checks. |
| [Local model](basic/local_model.ts) | Run URL Filter and Jailbreak checks with a local Ollama server. |

## Azure OpenAI

Export `AZURE_ENDPOINT`, `AZURE_API_KEY`, `AZURE_API_VERSION` and `AZURE_DEPLOYMENT` in your shell before starting the Azure example.

## Ollama

Start `ollama serve` in one terminal. In another, run the following commands from the repository root.

```bash
ollama pull gemma3
npx tsx examples/basic/local_model.ts
```

The example omits Moderation because Ollama does not provide the OpenAI moderation endpoint. If you require Moderation, choose a provider that supports it. A missing endpoint causes an execution error by default.

## Disclaimers

Please note that Guardrails may use Third-Party Services such as the [Presidio open-source framework](https://github.com/microsoft/presidio), which are subject to their own terms and conditions and are not developed or verified by OpenAI.

Developers are responsible for implementing appropriate safeguards to prevent storage or misuse of sensitive or prohibited content (including but not limited to personal data, child sexual abuse material, or other illegal content). OpenAI disclaims liability for any logging or retention of such content by developers. Developers must ensure their systems comply with all applicable data protection and content safety laws, and should avoid persisting any blocked content generated or intercepted by Guardrails.

# Guardrails

**Guardrails** is a safety framework for LLM applications that automatically validates inputs and outputs using configurable checks. Use the [Guardrails Wizard](https://guardrails.openai.com/) to create configurations, then drop in our client classes for automatic validation.

![Guardrails Wizard](/assets/images/guardrails_wizard_screenshot.png)

## Why Guardrails

- **Drop-in replacement** for OpenAI clients with automatic validation
- **No-code configuration** via the Guardrails Wizard
- **Pipeline-based** validation across input, output, and pre-flight stages
- **Production ready** for real-world LLM applications

## How It Works

1. **Configure**: Use the Wizard or define pipeline configurations
2. **Replace**: Use `GuardrailsOpenAI` instead of `OpenAI`
3. Call `client.guardrails.responses.create()` or `client.guardrails.chat.completions.create()` to run the configured checks.
4. Inspect `response.guardrail_results` and handle [tripwires and execution errors](/tripwires/).

## Built-in Guardrails

- **Content Safety**: Moderation, jailbreak detection
- **Data Protection**: PII detection, URL filtering  
- **Content Quality**: Hallucination detection, off topic prompts

## Quickstart

```typescript
import { GuardrailsOpenAI } from '@openai/guardrails';

async function main() {
  const client = await GuardrailsOpenAI.create({
    version: 1,
    output: {
      version: 1,
      guardrails: [
        { name: 'Moderation', config: { categories: ['hate', 'violence'] } }
      ]
    }
  });

  const response = await client.guardrails.responses.create({
    model: 'gpt-6-luna',
    input: 'Hello'
  });

  console.log(response.output_text);
}

main();
```

## Next Steps

- [Quickstart](/quickstart/)
- [Examples](/examples/) - See real implementations
- [Guardrails Wizard](https://guardrails.openai.com/) - Create configurations visually

## Disclaimers

Please note that Guardrails may use Third-Party Services such as the [Presidio open-source framework](https://github.com/microsoft/presidio), which are subject to their own terms and conditions and are not developed or verified by OpenAI.

Developers are responsible for implementing appropriate safeguards to prevent storage or misuse of sensitive or prohibited content (including but not limited to personal data, child sexual abuse material, or other illegal content). OpenAI disclaims liability for any logging or retention of such content by developers. Developers must ensure their systems comply with all applicable data protection and content safety laws, and should avoid persisting any blocked content generated or intercepted by Guardrails.

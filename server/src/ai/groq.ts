import type { LlmClient } from './llm';
import { OpenAiCompatLlm } from './openaiCompat';

/**
 * Groq through its OpenAI-compatible API. JSON mode with the schema in the prompt: structured outputs are only
 * available on some Groq models, and model names are configuration (Groq retires models; see P4.5).
 */
export class GroqLlm extends OpenAiCompatLlm {
  override readonly kind: LlmClient['kind'] = 'groq';
  constructor(
    apiKey: string,
    baseURL: string = 'https://api.groq.com/openai/v1',
    log: { warn: (o: object, m: string) => void } = { warn: () => undefined },
    opts: { fetch?: typeof fetch } = {},
  ) {
    super({ provider: 'groq', baseURL, apiKey, jsonMode: 'json_object', log, ...opts });
  }
}

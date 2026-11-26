import Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config/env';
import { KycError } from '@kyc/core';
import { FakeLlm } from './fake';
import { GroqLlm } from './groq';
import { OpenAiCompatLlm } from './openaiCompat';

export type LlmTask = 'explain' | 'followup' | 'concept' | 'check' | 'overview' | 'flow' | 'grade' | 'ask';

export interface LlmCall {
  task: LlmTask;
  model: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  effort: 'low' | 'medium' | 'high';
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface LlmOutput {
  /** Parsed JSON from the model, or null when the output was not valid JSON / was empty. */
  json: unknown;
  text: string;
  inputTokens: number;
  outputTokens: number;
  totalMs: number;
  stopReason: string | null;
  refused: boolean;
  /** Milliseconds until the first output token, when the provider streamed. */
  firstTokenMs?: number;
}

/** Provider boundary (docs/10 §7). Nothing outside src/ai/llm.ts knows about a specific provider. */
export interface LlmClient {
  readonly kind: 'anthropic' | 'fake' | 'groq' | 'openai_compat';
  complete(call: LlmCall): Promise<LlmOutput>;
  /**
   * Optional streaming variant: `onText` receives output as it is generated, and the result is the same as
   * `complete`. Providers without streaming omit it and callers fall back to `complete`.
   */
  stream?(call: LlmCall, onText: (delta: string) => void): Promise<LlmOutput>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Which models accept `thinking: {type: "disabled"}`. Sonnet 5.5 / Opus 5.5 / Fable reject it (400). */
export function thinkingFor(model: string): { type: 'disabled' } | undefined {
  return /haiku-5/.test(model) ? { type: 'disabled' } : undefined;
}

export class AnthropicLlm implements LlmClient {
  readonly kind = 'anthropic' as const;
  private readonly client: Anthropic;
  constructor(
    apiKey: string,
    private readonly log: { warn: (o: object, m: string) => void } = { warn: () => undefined },
    opts: { fetch?: typeof fetch; baseURL?: string } = {},
  ) {
    // Retries are handled here, with explicit bounds, so SDK-level retries are disabled.
    this.client = new Anthropic({
      apiKey,
      maxRetries: 0,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    });
  }

  /** Map a provider/SDK failure to a user-safe error and say whether one more attempt could help. */
  private mapError(e: unknown): { err: KycError; retry: boolean } {
    if (e instanceof KycError) return { err: e, retry: false };
    if (e instanceof Anthropic.APIConnectionTimeoutError)
      return { err: new KycError('AI_TIMEOUT'), retry: true };
    if (e instanceof Anthropic.RateLimitError) return { err: new KycError('AI_BUSY'), retry: true };
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      this.log.warn({ status: (e as { status?: number }).status }, 'AI provider rejected our credentials');
      return {
        err: new KycError('AI_NOT_CONFIGURED', 'The AI provider rejected this server’s credentials.'),
        retry: false,
      };
    }
    if (e instanceof Anthropic.APIConnectionError) return { err: new KycError('AI_ERROR'), retry: true };
    if (e instanceof Anthropic.APIError) {
      this.log.warn({ status: e.status, type: (e as { type?: string }).type }, 'AI provider error');
      // 5xx (including 529 overloaded) may clear up; other 4xx are our bug or a policy decision and will not.
      return { err: new KycError('AI_ERROR'), retry: e.status !== undefined && e.status >= 500 };
    }
    if ((e as Error)?.name === 'AbortError') return { err: new KycError('AI_TIMEOUT'), retry: false };
    return { err: new KycError('AI_ERROR'), retry: false };
  }

  private params(call: LlmCall) {
    const thinking = thinkingFor(call.model);
    return {
      model: call.model,
      max_tokens: call.maxTokens,
      system: call.system,
      messages: [{ role: 'user' as const, content: call.user }],
      ...(thinking ? { thinking } : {}),
      output_config: { effort: call.effort, format: { type: 'json_schema', schema: call.schema } },
    };
  }

  private toOutput(res: Anthropic.Message, started: number, firstTokenMs?: number): LlmOutput {
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    let json: unknown = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return {
      json,
      text,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      totalMs: Math.round(performance.now() - started),
      stopReason: res.stop_reason,
      refused: res.stop_reason === 'refusal',
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    };
  }

  async complete(call: LlmCall): Promise<LlmOutput> {
    const started = performance.now();
    let attempt = 0;
    for (;;) {
      try {
        const res = await this.client.messages.create(
          this.params(call) as Anthropic.MessageCreateParamsNonStreaming,
          { timeout: call.timeoutMs, ...(call.signal ? { signal: call.signal } : {}) },
        );
        return this.toOutput(res, started);
      } catch (raw) {
        const { err, retry } = this.mapError(raw);
        attempt++;
        if (attempt > 1 || !retry || call.signal?.aborted) throw err;
        const retryAfter = Number((raw as { headers?: Headers })?.headers?.get?.('retry-after') ?? 0);
        await sleep(Math.min(3000, retryAfter > 0 ? retryAfter * 1000 : 400 + Math.random() * 400));
      }
    }
  }

  /** Streaming request. No transparent retry: output may already have reached the caller. */
  async stream(call: LlmCall, onText: (delta: string) => void): Promise<LlmOutput> {
    const started = performance.now();
    let firstTokenMs: number | undefined;
    try {
      const s = this.client.messages.stream(this.params(call) as Anthropic.MessageStreamParams, {
        timeout: call.timeoutMs,
        ...(call.signal ? { signal: call.signal } : {}),
      });
      s.on('text', (delta: string) => {
        firstTokenMs ??= Math.round(performance.now() - started);
        onText(delta);
      });
      return this.toOutput(await s.finalMessage(), started, firstTokenMs);
    } catch (raw) {
      throw this.mapError(raw).err;
    }
  }
}

export { GroqLlm } from './groq';
export { OpenAiCompatLlm } from './openaiCompat';

export function createLlm(config: Config, log?: { warn: (o: object, m: string) => void }): LlmClient | null {
  if (config.LLM_PROVIDER === 'fake') return new FakeLlm();
  if (config.LLM_PROVIDER === 'groq') {
    if (!config.GROQ_API_KEY) return null;
    return new GroqLlm(config.GROQ_API_KEY, config.GROQ_API_BASE, log);
  }
  const effort = config.LLM_REASONING_EFFORT;
  if (config.LLM_PROVIDER === 'ollama')
    return new OpenAiCompatLlm({
      provider: 'ollama',
      baseURL: config.OLLAMA_API_BASE,
      reasoningEffort: effort ?? 'none',
      ...(log ? { log } : {}),
    });
  if (config.LLM_PROVIDER === 'openrouter') {
    if (!config.OPENROUTER_API_KEY) return null;
    return new OpenAiCompatLlm({
      provider: 'openrouter',
      baseURL: config.OPENROUTER_API_BASE,
      apiKey: config.OPENROUTER_API_KEY,
      reasoningEffort: effort,
      ...(log ? { log } : {}),
    });
  }
  if (config.LLM_PROVIDER === 'gemini') {
    if (!config.GEMINI_API_KEY) return null;
    return new OpenAiCompatLlm({
      provider: 'gemini',
      baseURL: config.GEMINI_API_BASE,
      apiKey: config.GEMINI_API_KEY,
      reasoningEffort: effort,
      ...(log ? { log } : {}),
    });
  }
  if (config.LLM_PROVIDER === 'openai_compat') {
    if (!config.OPENAI_COMPAT_API_BASE) return null;
    return new OpenAiCompatLlm({
      provider: 'openai_compat',
      baseURL: config.OPENAI_COMPAT_API_BASE,
      apiKey: config.OPENAI_COMPAT_API_KEY,
      reasoningEffort: effort,
      ...(log ? { log } : {}),
    });
  }
  if (!config.ANTHROPIC_API_KEY) return null;
  return new AnthropicLlm(config.ANTHROPIC_API_KEY, log);
}

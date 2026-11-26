import { KycError } from '@kyc/core';
import type { LlmCall, LlmClient, LlmOutput } from './llm';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type CompatProvider = 'groq' | 'ollama' | 'openrouter' | 'gemini' | 'openai_compat';

export interface CompatOptions {
  provider: CompatProvider;
  baseURL: string;
  /** Not needed by a local Ollama. */
  apiKey?: string | undefined;
  /**
   * `json_schema`: constrained decoding against the capability's schema (Ollama, OpenRouter, Gemini and most
   * OpenAI-compatible servers). `json_object`: JSON mode plus the schema in the prompt (Groq models without
   * structured outputs). A provider that rejects `json_schema` is retried once in `json_object` mode.
   */
  jsonMode?: 'json_schema' | 'json_object';
  /** Sent as `reasoning_effort` (e.g. "none" keeps a local thinking model fast). Omitted when undefined. */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | undefined;
  log?: { warn: (o: object, m: string) => void };
  fetch?: typeof fetch;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null; reasoning?: string }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Rough token estimate for providers that omit usage on a stream (4 characters per token). */
const estimate = (s: string) => Math.ceil(s.length / 4);

/** Some open models put their reasoning inline as <think>…</think>: never treat it as the answer. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

export function parseJsonText(text: string): unknown {
  const t = stripThinking(text);
  if (!t) return null;
  for (const candidate of [
    t,
    t
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim(),
  ]) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try the next form */
    }
  }
  // Last resort: the outermost {...} block (a model that adds a sentence around the JSON).
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(t.slice(a, b + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * One client for every OpenAI-compatible chat-completions API: Groq, a local Ollama, OpenRouter, Google Gemini's
 * OpenAI endpoint, or any self-hosted server. Bounded retries (one, only for 429/5xx/network), a hard timeout per
 * attempt, no retry after output has streamed, and every failure mapped to a user-safe error.
 */
export class OpenAiCompatLlm implements LlmClient {
  readonly kind: LlmClient['kind'] = 'openai_compat';
  readonly provider: CompatProvider;
  private readonly baseURL: string;
  private readonly fetchFn: typeof fetch;
  private jsonMode: 'json_schema' | 'json_object';

  constructor(private readonly opts: CompatOptions) {
    this.provider = opts.provider;
    this.baseURL = opts.baseURL.replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.jsonMode = opts.jsonMode ?? 'json_schema';
  }

  private get log() {
    return this.opts.log ?? { warn: () => undefined };
  }

  /** Map an HTTP / network failure to a user-safe KycError and say whether one more attempt could help. */
  protected mapError(status?: number): { err: KycError; retry: boolean } {
    if (status === 401 || status === 403) {
      this.log.warn({ status, provider: this.provider }, 'AI provider rejected our credentials');
      return {
        err: new KycError('AI_NOT_CONFIGURED', 'The AI provider rejected this server’s credentials.'),
        retry: false,
      };
    }
    if (status === 429) return { err: new KycError('AI_BUSY'), retry: true };
    if (status === 408 || status === 504) return { err: new KycError('AI_TIMEOUT'), retry: true };
    if (status !== undefined && status >= 500) {
      this.log.warn({ status, provider: this.provider }, 'AI provider error');
      return { err: new KycError('AI_ERROR'), retry: true };
    }
    if (status === 404) {
      this.log.warn(
        { status, provider: this.provider },
        'AI model or endpoint not found (check MODEL_* names)',
      );
      return {
        err: new KycError('AI_NOT_CONFIGURED', 'The configured AI model is not available.'),
        retry: false,
      };
    }
    return { err: new KycError('AI_ERROR'), retry: false };
  }

  private body(call: LlmCall, stream: boolean) {
    const schemaInPrompt = this.jsonMode === 'json_object';
    const system = schemaInPrompt
      ? `${call.system}\n\nIMPORTANT: Output ONLY a valid JSON object strictly matching this schema. No markdown fences, no explanatory text outside the JSON:\n${JSON.stringify(call.schema)}`
      : `${call.system}\n\nReply with a single JSON object that matches the response schema.`;
    return {
      model: call.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: call.user },
      ],
      response_format:
        this.jsonMode === 'json_schema'
          ? { type: 'json_schema', json_schema: { name: call.task, schema: call.schema, strict: false } }
          : { type: 'json_object' },
      max_tokens: call.maxTokens,
      temperature: 0.1,
      ...(this.opts.reasoningEffort ? { reasoning_effort: this.opts.reasoningEffort } : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : {}),
    };
  }

  /** One HTTP attempt with a hard timeout tied to the caller's signal. */
  private async post(
    call: LlmCall,
    stream: boolean,
  ): Promise<{ res: Response; done: () => void; aborted: () => boolean }> {
    const controller = new AbortController();
    const timer = call.timeoutMs > 0 ? setTimeout(() => controller.abort(), call.timeoutMs) : undefined;
    const onCallerAbort = () => controller.abort();
    if (call.signal?.aborted) {
      if (timer) clearTimeout(timer);
      throw new KycError('AI_TIMEOUT');
    }
    call.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const done = () => {
      if (timer) clearTimeout(timer);
      call.signal?.removeEventListener('abort', onCallerAbort);
    };
    try {
      const res = await this.fetchFn(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(this.body(call, stream)),
        signal: controller.signal,
      });
      return { res, done, aborted: () => controller.signal.aborted };
    } catch (e) {
      done();
      if ((e as Error)?.name === 'AbortError' || controller.signal.aborted) throw new KycError('AI_TIMEOUT');
      throw e;
    }
  }

  /** A 400 that names response_format/json_schema: this provider or model does not support structured outputs. */
  private async schemaUnsupported(res: Response): Promise<boolean> {
    if (res.status !== 400 || this.jsonMode !== 'json_schema') return false;
    const text = await res.text().catch(() => '');
    return /response_format|json_schema|structured/i.test(text);
  }

  private output(
    text: string,
    usage: ChatResponse['usage'],
    finish: string | null | undefined,
    started: number,
    prompt: string,
    firstTokenMs?: number,
  ): LlmOutput {
    return {
      json: parseJsonText(text),
      text: stripThinking(text),
      inputTokens: usage?.prompt_tokens ?? estimate(prompt),
      outputTokens: usage?.completion_tokens ?? estimate(text),
      totalMs: Math.round(performance.now() - started),
      stopReason: finish === 'length' ? 'max_tokens' : (finish ?? null),
      refused: finish === 'content_filter',
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    };
  }

  async complete(call: LlmCall): Promise<LlmOutput> {
    const started = performance.now();
    let attempt = 0;
    let downgraded = false;
    for (;;) {
      let posted;
      try {
        posted = await this.post(call, false);
      } catch (e) {
        if (e instanceof KycError) throw e;
        const { err, retry } = this.mapError(undefined);
        attempt++;
        if (attempt > 1 || !retry || call.signal?.aborted) throw err;
        await sleep(400 + Math.random() * 400);
        continue;
      }
      const { res, done } = posted;
      try {
        if (!res.ok) {
          if (!downgraded && (await this.schemaUnsupported(res))) {
            this.log.warn({ provider: this.provider }, 'structured outputs not supported; using JSON mode');
            this.jsonMode = 'json_object';
            downgraded = true;
            continue;
          }
          const { err, retry } = this.mapError(res.status);
          attempt++;
          if (attempt > 1 || !retry || call.signal?.aborted) throw err;
          const retryAfter = Number(res.headers.get('retry-after') ?? 0);
          await sleep(Math.min(3000, retryAfter > 0 ? retryAfter * 1000 : 400 + Math.random() * 400));
          continue;
        }
        const data = (await res.json()) as ChatResponse;
        const choice = data.choices?.[0];
        return this.output(
          choice?.message?.content ?? '',
          data.usage,
          choice?.finish_reason,
          started,
          call.system + call.user,
        );
      } catch (e) {
        if (e instanceof KycError) throw e;
        if ((e as Error)?.name === 'AbortError') throw new KycError('AI_TIMEOUT');
        throw new KycError('AI_ERROR');
      } finally {
        done();
      }
    }
  }

  /** Server-sent events stream. No transparent retry once output has reached the caller. */
  async stream(call: LlmCall, onText: (delta: string) => void): Promise<LlmOutput> {
    const started = performance.now();
    let posted = await this.post(call, true).catch((e: unknown) => {
      if (e instanceof KycError) throw e;
      throw this.mapError(undefined).err;
    });
    try {
      if (!posted.res.ok && (await this.schemaUnsupported(posted.res))) {
        posted.done();
        this.jsonMode = 'json_object';
        posted = await this.post(call, true);
      }
      const { res } = posted;
      if (!res.ok) throw this.mapError(res.status).err;
      if (!res.body) return this.complete(call);
      let text = '';
      let usage: ChatResponse['usage'];
      let finish: string | null = null;
      let firstTokenMs: number | undefined;
      const decoder = new TextDecoder();
      let buf = '';
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          let chunk: {
            choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[];
            usage?: ChatResponse['usage'];
          };
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          if (chunk.usage) usage = chunk.usage;
          const c = chunk.choices?.[0];
          if (c?.finish_reason) finish = c.finish_reason;
          const delta = c?.delta?.content;
          if (delta) {
            firstTokenMs ??= Math.round(performance.now() - started);
            text += delta;
            onText(delta);
          }
        }
      }
      return this.output(text, usage, finish, started, call.system + call.user, firstTokenMs);
    } catch (e) {
      if (e instanceof KycError) throw e;
      if ((e as Error)?.name === 'AbortError' || posted.aborted()) throw new KycError('AI_TIMEOUT');
      throw new KycError('AI_ERROR');
    } finally {
      posted.done();
    }
  }
}

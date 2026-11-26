import { describe, expect, it } from 'vitest';
import { createLlm, type LlmCall } from '../src/ai/llm';
import { OpenAiCompatLlm, parseJsonText, stripThinking } from '../src/ai/openaiCompat';
import { loadConfig } from '../src/config/env';

const call = (over: Partial<LlmCall> = {}): LlmCall => ({
  task: 'explain',
  model: 'qwen3.5:9b',
  system: 'SYS',
  user: 'USER',
  schema: { type: 'object', properties: { what: { type: 'string' } }, required: ['what'] },
  maxTokens: 300,
  effort: 'medium',
  timeoutMs: 5000,
  ...over,
});

type Seen = { url: string; body: Record<string, unknown>; headers: Record<string, string> };
function fakeFetch(responses: (() => Response)[], seen: Seen[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      body: JSON.parse(String(init.body)),
      headers: init.headers as Record<string, string>,
    });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next();
  }) as unknown as typeof fetch;
}
const chat = (content: string, finish = 'stop') =>
  Response.json({
    choices: [{ message: { content }, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

describe('OpenAI-compatible provider (Ollama, OpenRouter, Gemini, self-hosted)', () => {
  it('sends the schema as structured output, no key for a local server, and reasoning_effort when set', async () => {
    const seen: Seen[] = [];
    const llm = new OpenAiCompatLlm({
      provider: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1/',
      reasoningEffort: 'none',
      fetch: fakeFetch([() => chat('{"what":"adds two numbers"}')], seen),
    });
    const out = await llm.complete(call());
    expect(out.json).toEqual({ what: 'adds two numbers' });
    expect(out).toMatchObject({ inputTokens: 10, outputTokens: 5, stopReason: 'stop', refused: false });
    expect(seen[0]!.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(seen[0]!.headers.Authorization).toBeUndefined();
    expect(seen[0]!.body).toMatchObject({
      model: 'qwen3.5:9b',
      reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 'explain' } },
    });
  });

  it('falls back to JSON mode once when the provider rejects structured outputs', async () => {
    const seen: Seen[] = [];
    const llm = new OpenAiCompatLlm({
      provider: 'openrouter',
      baseURL: 'https://example.test/v1',
      apiKey: 'k',
      fetch: fakeFetch(
        [
          () => new Response('{"error":"response_format json_schema is not supported"}', { status: 400 }),
          () => chat('{"what":"x"}'),
        ],
        seen,
      ),
    });
    expect((await llm.complete(call())).json).toEqual({ what: 'x' });
    expect(seen[1]!.body.response_format).toEqual({ type: 'json_object' });
    expect(String((seen[1]!.body.messages as { content: string }[])[0]!.content)).toContain(
      'strictly matching this schema',
    );
    expect(seen[0]!.headers.Authorization).toBe('Bearer k');
  });

  it('maps failures without retry storms: 404 model, 401 key, one retry on 429', async () => {
    const seen: Seen[] = [];
    const notFound = new OpenAiCompatLlm({
      provider: 'ollama',
      baseURL: 'http://x/v1',
      fetch: fakeFetch([() => new Response('', { status: 404 })], seen),
    });
    await expect(notFound.complete(call())).rejects.toMatchObject({ code: 'AI_NOT_CONFIGURED' });
    const busy = new OpenAiCompatLlm({
      provider: 'gemini',
      baseURL: 'http://x/v1',
      fetch: fakeFetch(
        [
          () => new Response('', { status: 429, headers: { 'retry-after': '0' } }),
          () => new Response('', { status: 429 }),
        ],
        seen,
      ),
    });
    await expect(busy.complete(call())).rejects.toMatchObject({ code: 'AI_BUSY' });
    expect(seen.length).toBe(3); // 1 (404) + 2 (429 then one retry)
  });

  it('streams server-sent events, reports first-token latency and estimates usage when absent', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"{\\"what\\":"}}]}',
      'data: {"choices":[{"delta":{"content":"\\"streamed\\"}"},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    const llm = new OpenAiCompatLlm({
      provider: 'ollama',
      baseURL: 'http://x/v1',
      fetch: fakeFetch([() => new Response(sse, { headers: { 'content-type': 'text/event-stream' } })], []),
    });
    const deltas: string[] = [];
    const out = await llm.stream(call(), (d) => deltas.push(d));
    expect(deltas.join('')).toBe('{"what":"streamed"}');
    expect(out.json).toEqual({ what: 'streamed' });
    expect(out.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(out.outputTokens).toBeGreaterThan(0);
  });

  it('ignores inline reasoning and tolerates fences or a sentence around the JSON', () => {
    expect(stripThinking('<think>hmm</think>{"a":1}')).toBe('{"a":1}');
    expect(parseJsonText('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonText('Here you go: {"a":2} hope it helps')).toEqual({ a: 2 });
    expect(parseJsonText('no json')).toBeNull();
  });

  it('is selected by configuration, with explicit model names required', () => {
    const base = { DATABASE_URL: 'postgres://x', NODE_ENV: 'test' };
    expect(() => loadConfig({ ...base, LLM_PROVIDER: 'ollama' })).toThrow(
      /MODEL_FAST must name a current Ollama model/,
    );
    const cfg = loadConfig({
      ...base,
      LLM_PROVIDER: 'ollama',
      MODEL_FAST: 'qwen3.5:9b',
      MODEL_STRONG: 'qwen3.5:9b',
    });
    const llm = createLlm(cfg) as OpenAiCompatLlm;
    expect(llm.provider).toBe('ollama');
    expect(
      createLlm(loadConfig({ ...base, LLM_PROVIDER: 'gemini', MODEL_FAST: 'm', MODEL_STRONG: 'm' })),
    ).toBeNull();
    expect(() =>
      loadConfig({ ...base, LLM_PROVIDER: 'openai_compat', MODEL_FAST: 'm', MODEL_STRONG: 'm' }),
    ).toThrow(/OPENAI_COMPAT_API_BASE/);
  });
});

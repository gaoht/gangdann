import { describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../src/agent/protocol.js';

// --- Fake transport setup ---

function fakeTransport() {
  const create = vi.fn();
  const fakeClient = { chat: { completions: { create } } } as unknown;
  return { create, fakeClient };
}

// --- Helpers ---

function makeConfig(overrides?: Partial<{ baseUrl: string; apiKey: string; model: string; timeoutSeconds: number }>) {
  return {
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test-api-key-12345',
    model: 'gpt-test',
    timeoutSeconds: 5,
    ...overrides,
  };
}

function makeMessages(overrides?: Partial<AgentMessage>[]): AgentMessage[] {
  return [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'Hello' },
    ...(overrides?.map((m) => ({ role: 'user' as const, content: '', ...m })) ?? []),
  ];
}

function makeTools(): unknown[] {
  return [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from the filesystem',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    },
  ];
}

// NOTE: We use a dynamic import below because the source modules do not exist yet.
// Once created, these will import and run correctly.

describe('Model Provider', () => {
  it('passes model config (model name) to the API request', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'Hi there!' } }],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    await model.complete({ messages: makeMessages(), tools: [] });

    expect(create).toHaveBeenCalledTimes(1);
    const requestBody = create.mock.calls[0][0];
    expect(requestBody.model).toBe('gpt-test');
  });

  it('passes messages to the API request', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'Hi there!' } }],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    const messages = makeMessages();
    await model.complete({ messages, tools: [] });

    expect(create).toHaveBeenCalledTimes(1);
    const requestBody = create.mock.calls[0][0];
    expect(requestBody.messages).toEqual([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Hello' },
    ]);
  });

  it('passes tools schema to the API request', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'OK' } }],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    const tools = makeTools();
    await model.complete({ messages: makeMessages(), tools });

    expect(create).toHaveBeenCalledTimes(1);
    const requestBody = create.mock.calls[0][0];
    expect(requestBody.tools).toEqual(tools);
  });

  it('does not send tools key when tools array is empty', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'OK' } }],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    await model.complete({ messages: makeMessages(), tools: [] });

    expect(create).toHaveBeenCalledTimes(1);
    const requestBody = create.mock.calls[0][0];
    expect(requestBody.tools).toBeUndefined();
  });

  it('returns message kind for plain text responses', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'Hello, how can I help?' } }],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    const result = await model.complete({ messages: makeMessages(), tools: [] });

    expect(result).toEqual({ kind: 'message', content: 'Hello, how can I help?' });
  });

  it('returns tool_calls kind when model requests tool calls', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Let me check that file.',
            tool_calls: [
              {
                id: 'call_abc123',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"/tmp/test.txt"}' },
              },
            ],
          },
        },
      ],
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    const result = await model.complete({ messages: makeMessages(), tools: makeTools() });

    expect(result).toEqual({
      kind: 'tool_calls',
      content: 'Let me check that file.',
      calls: [{ id: 'call_abc123', name: 'read_file', arguments: { path: '/tmp/test.txt' } }],
    });
  });

  it('throws ModelTimeoutError when request exceeds timeout', async () => {
    const { create, fakeClient } = fakeTransport();
    // Simulate a request that never completes, but aborts when the signal fires
    create.mockImplementation((_body: unknown, opts?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        if (opts?.signal) {
          opts.signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        }
      });
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const { ModelTimeoutError } = await import('../../src/model/provider.js');
    const model = new OpenAICompatibleModel(makeConfig({ timeoutSeconds: 1 }), fakeClient as any);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toThrow(ModelTimeoutError);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toMatchObject({ timeoutMs: 1 });
  });

  it('wraps HTTP errors as ModelCallError with status and code', async () => {
    const { create, fakeClient } = fakeTransport();
    const httpError = new Error('Rate limit exceeded') as any;
    httpError.status = 429;
    httpError.code = 'rate_limit_exceeded';
    create.mockRejectedValue(httpError);

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const { ModelCallError } = await import('../../src/model/provider.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toThrow(ModelCallError);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toMatchObject({ status: 429, code: 'rate_limit_exceeded' });
  });

  it('does NOT leak API key in error messages', async () => {
    const { create, fakeClient } = fakeTransport();
    const httpError = new Error('Authentication failed for API key sk-test-api-key-12345: invalid') as any;
    httpError.status = 401;
    httpError.code = 'invalid_api_key';
    create.mockRejectedValue(httpError);

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const { ModelCallError } = await import('../../src/model/provider.js');
    const config = makeConfig({ apiKey: 'sk-test-api-key-12345' });
    const model = new OpenAICompatibleModel(config, fakeClient as any);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toThrow(ModelCallError);

    // The error message must not contain the API key
    try {
      await model.complete({ messages: makeMessages(), tools: [] });
    } catch (err: any) {
      expect(err.message).not.toMatch(/sk-test-api-key-12345/);
      expect(err.message).not.toMatch(/sk-/);
    }
  });

  it('handles missing choices gracefully', async () => {
    const { create, fakeClient } = fakeTransport();
    create.mockResolvedValue({ choices: [] });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const { ModelCallError } = await import('../../src/model/provider.js');
    const model = new OpenAICompatibleModel(makeConfig(), fakeClient as any);

    await expect(
      model.complete({ messages: makeMessages(), tools: [] }),
    ).rejects.toThrow(ModelCallError);
  });

  it('honours external AbortSignal', async () => {
    const { create, fakeClient } = fakeTransport();
    // Simulate a request that reacts to the signal abort
    create.mockImplementation((_body: unknown, opts?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        if (opts?.signal) {
          if (opts.signal.aborted) {
            reject(new DOMException('The operation was aborted', 'AbortError'));
            return;
          }
          opts.signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true },
          );
        }
      });
    });

    const { OpenAICompatibleModel } = await import('../../src/model/openai-compatible.js');
    const model = new OpenAICompatibleModel(makeConfig({ timeoutSeconds: 30 }), fakeClient as any);

    const controller = new AbortController();
    const promise = model.complete({ messages: makeMessages(), tools: [], signal: controller.signal });

    // Abort immediately
    controller.abort();

    await expect(promise).rejects.toThrow('The operation was aborted');
  });
});

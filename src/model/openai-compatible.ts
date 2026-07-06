import OpenAI from 'openai';
import type { AgentMessage, ToolCallRequest, ModelTurnOutput, TokenUsage } from '../agent/protocol.js';
import type { ChatModel } from './provider.js';
import { ModelCallError, ModelTimeoutError, type ModelStreamEvent } from './provider.js';

/**
 * Minimal config needed to initialise an OpenAI-compatible model adapter.
 * Maps directly to the per-agent model section in config.json.
 */
export interface OpenAIModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSeconds?: number;
}

/**
 * Adapter for any OpenAI-compatible Chat Completions endpoint.
 *
 * The optional `client` parameter allows tests to inject a fake transport
 * so zero real network calls are made during testing.
 */
export class OpenAICompatibleModel implements ChatModel {
  private client: OpenAI;
  private model: string;
  private timeoutSeconds: number;

  constructor(config: OpenAIModelConfig, client?: OpenAI) {
    this.model = config.model;
    this.timeoutSeconds = config.timeoutSeconds ?? 180;
    this.client =
      client ??
      new OpenAI({
        baseURL: config.baseUrl,
        apiKey: config.apiKey,
      });
  }

  async complete(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): Promise<ModelTurnOutput> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      this.timeoutSeconds * 1000,
    );

    // Forward external abort signal
    if (input.signal) {
      if (input.signal.aborted) {
        clearTimeout(timeoutId);
        throw input.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      input.signal.addEventListener(
        'abort',
        () => controller.abort(),
        { once: true },
      );
    }

    try {
      const response = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: input.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
            ...(m.tool_calls ? { tool_calls: m.tool_calls.map((tc) => ({
              id: tc.id, type: 'function' as const,
              function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments) },
            })) } : {}),
          })) as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
          ...(input.tools.length > 0 ? { tools: input.tools as OpenAI.Chat.Completions.ChatCompletionTool[] } : {}),
          // Enable thinking (deepseek / anthropic compatible endpoints)
          extra_body: {
            thinking: { type: 'enabled' },
          },
        },
        { signal: controller.signal },
      );

      const choice = response.choices[0];
      if (!choice) {
        throw new ModelCallError('模型未返回任何选择');
      }

      const message = choice.message as OpenAI.Chat.Completions.ChatCompletionMessage & { reasoning_content?: string };
      const reasoning = (message as any).reasoning_content ?? undefined;
      const usage = response.usage ? {
        prompt: response.usage.prompt_tokens,
        completion: response.usage.completion_tokens + (response.usage.completion_tokens_details as any)?.reasoning_tokens ?? 0,
        total: response.usage.total_tokens,
        cached: (response.usage?.prompt_tokens_details as any)?.cached_tokens ?? 0,
      } : undefined;

      // Tool calls
      if (message.tool_calls && message.tool_calls.length > 0) {
        const calls: ToolCallRequest[] = message.tool_calls.map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          arguments: JSON.parse(tc.function.arguments) as Record<string, unknown>,
        }));
        return { kind: 'tool_calls', content: message.content ?? undefined, calls, usage, reasoning };
      }

      // Plain text
      return { kind: 'message', content: message.content ?? '', usage, reasoning };
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      // Timeout (our own AbortController fired before the external signal)
      if (controller.signal.aborted && !input.signal?.aborted) {
        throw new ModelTimeoutError(
          `模型调用超时 (${this.timeoutSeconds}s)`,
          this.timeoutSeconds,
        );
      }

      // Already-wrapped errors pass through
      if (err instanceof ModelCallError || err instanceof ModelTimeoutError) {
        throw err;
      }

      // External abort
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }

      // OpenAI / network errors — wrap in ModelCallError, scrub secrets
      const anyErr = err as Record<string, unknown>;
      const rawMessage = String(anyErr['message'] ?? '');
      const safeMessage = rawMessage.replace(/sk-[a-zA-Z0-9_-]+/g, '***');

      throw new ModelCallError(safeMessage || '模型调用失败', {
        status: typeof anyErr['status'] === 'number' ? (anyErr['status'] as number) : undefined,
        code: typeof anyErr['code'] === 'string' ? (anyErr['code'] as string) : undefined,
      });
    }
  }

  async *stream(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): AsyncIterable<ModelStreamEvent> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      this.timeoutSeconds * 1000,
    );

    if (input.signal) {
      if (input.signal.aborted) {
        clearTimeout(timeoutId);
        throw input.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      input.signal.addEventListener(
        'abort',
        () => controller.abort(),
        { once: true },
      );
    }

    try {
      const stream = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: input.messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
            ...(m.tool_calls ? {
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.name,
                  arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments),
                },
              })),
            } : {}),
          })) as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
          ...(input.tools.length > 0 ? { tools: input.tools as OpenAI.Chat.Completions.ChatCompletionTool[] } : {}),
          stream: true,
          stream_options: { include_usage: true },
          extra_body: {
            thinking: { type: 'enabled' },
          },
        },
        { signal: controller.signal },
      );

      // Accumulate tool call fragments by index
      const toolCallAcc: Map<number, { id: string; name: string; arguments: string }> = new Map();
      let streamUsage: TokenUsage | undefined;

      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        // Text delta (including thinking/reasoning)
        if (delta.content) {
          yield { type: 'text_delta', delta: delta.content };
        }
        if ((delta as any).reasoning_content) {
          yield { type: 'text_delta', delta: (delta as any).reasoning_content, kind: 'thinking' };
        }

        // Tool call deltas — accumulate by index
        if (delta.tool_calls) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index;
            let acc = toolCallAcc.get(idx);
            if (!acc) {
              acc = { id: '', name: '', arguments: '' };
              toolCallAcc.set(idx, acc);
            }
            if (tcDelta.id) acc.id = tcDelta.id;
            if (tcDelta.function?.name) acc.name += tcDelta.function.name;
            if (tcDelta.function?.arguments) acc.arguments += tcDelta.function.arguments;
          }
        }

        // Capture usage from the last chunk (stream_options: { include_usage: true })
        if (chunk.usage) {
          streamUsage = {
            prompt: chunk.usage.prompt_tokens,
            completion: chunk.usage.completion_tokens,
            total: chunk.usage.total_tokens,
          };
        }
      }

      // Emit accumulated tool calls
      for (const [_idx, acc] of toolCallAcc) {
        if (acc.name) {
          let parsedArgs: Record<string, unknown> = {};
          try { parsedArgs = JSON.parse(acc.arguments); } catch { /* keep empty */ }
          yield {
            type: 'tool_call',
            call: { id: acc.id, name: acc.name, arguments: parsedArgs },
          };
        }
      }

      yield { type: 'done', usage: streamUsage };
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      if (controller.signal.aborted && !input.signal?.aborted) {
        throw new ModelTimeoutError(
          `模型调用超时 (${this.timeoutSeconds}s)`,
          this.timeoutSeconds,
        );
      }

      if (err instanceof ModelCallError || err instanceof ModelTimeoutError) {
        throw err;
      }

      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }

      const anyErr = err as Record<string, unknown>;
      const rawMessage = String(anyErr['message'] ?? '');
      const safeMessage = rawMessage.replace(/sk-[a-zA-Z0-9_-]+/g, '***');
      throw new ModelCallError(safeMessage || '模型调用失败', {
        status: typeof anyErr['status'] === 'number' ? (anyErr['status'] as number) : undefined,
        code: typeof anyErr['code'] === 'string' ? (anyErr['code'] as string) : undefined,
      });
    }
  }
}

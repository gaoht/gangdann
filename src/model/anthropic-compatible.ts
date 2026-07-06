import type { AgentMessage, ToolCallRequest, ModelTurnOutput, TokenUsage } from '../agent/protocol.js';
import type { ChatModel, ModelStreamEvent } from './provider.js';
import { ModelCallError, ModelTimeoutError } from './provider.js';

export interface AnthropicModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSeconds?: number;
}

// ── Message Conversion ──────────────────────────────────────────

interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'tool_result';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

function convertMessages(messages: AgentMessage[]): {
  system?: string;
  messages: AnthropicMessage[];
} {
  let system: string | undefined;
  const anthropicMessages: AnthropicMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      system = (system ? system + '\n\n' : '') + msg.content;
      continue;
    }

    if (msg.role === 'user') {
      anthropicMessages.push({ role: 'user', content: msg.content });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.content) {
          blocks.push({ type: 'text', text: msg.content });
        }
        for (const tc of msg.tool_calls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments as Record<string, unknown>,
          });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
      } else {
        anthropicMessages.push({ role: 'assistant', content: msg.content });
      }
      continue;
    }

    if (msg.role === 'tool') {
      // Anthropic uses role: 'user' for tool results
      anthropicMessages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.toolCallId ?? '',
            content: msg.content,
          },
        ],
      });
      continue;
    }
  }

  return { system, messages: anthropicMessages };
}

function convertTools(tools: unknown[]): unknown[] {
  return (tools as Array<{ function: { name: string; description: string; parameters: unknown } }>).map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
}

// ── Response Parsing ─────────────────────────────────────────────

interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
}

function toTokenUsage(usage: AnthropicUsage): TokenUsage {
  return {
    prompt: usage.input_tokens,
    completion: usage.output_tokens,
    total: usage.input_tokens + usage.output_tokens,
    cached: usage.cache_read_input_tokens ?? 0,
  };
}

function parseNonStreamResponse(data: {
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
  usage?: AnthropicUsage;
}): ModelTurnOutput {
  const textBlocks: string[] = [];
  const toolCalls: ToolCallRequest[] = [];

  for (const block of data.content) {
    if (block.type === 'text' && block.text) {
      textBlocks.push(block.text);
    }
    if (block.type === 'tool_use' && block.id && block.name) {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: block.input ?? {},
      });
    }
  }

  const usage = data.usage ? toTokenUsage(data.usage) : undefined;

  if (toolCalls.length > 0) {
    return { kind: 'tool_calls', content: textBlocks.join(''), calls: toolCalls, usage };
  }
  return { kind: 'message', content: textBlocks.join(''), usage };
}

// ── SSE Parsing ──────────────────────────────────────────────────

interface SSEEvent {
  type: string;
  [key: string]: unknown;
}

function parseSSELine(line: string): SSEEvent | null {
  if (line.startsWith('data: ')) {
    const data = line.slice(6);
    if (data === '[DONE]') return null;
    try {
      return JSON.parse(data) as SSEEvent;
    } catch {
      return null;
    }
  }
  return null;
}

// ── Model Class ──────────────────────────────────────────────────

export class AnthropicCompatibleModel implements ChatModel {
  private baseUrl: string;
  private apiKey: string;
  private model: string;
  private timeoutSeconds: number;

  constructor(config: AnthropicModelConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.apiKey = config.apiKey;
    this.model = config.model;
    this.timeoutSeconds = config.timeoutSeconds ?? 180;
  }

  async complete(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): Promise<ModelTurnOutput> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutSeconds * 1000);

    if (input.signal) {
      if (input.signal.aborted) {
        clearTimeout(timeoutId);
        throw input.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      input.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    const { system, messages } = convertMessages(input.messages);
    const anthropicTools = convertTools(input.tools);

    try {
      const body: Record<string, unknown> = {
        model: this.model,
        max_tokens: 8192,
        messages,
      };
      if (system) body.system = system;
      if (anthropicTools.length > 0) body.tools = anthropicTools;

      const response = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new ModelCallError(
          `Anthropic API error: HTTP ${response.status} — ${errText.slice(0, 200)}`,
          { status: response.status },
        );
      }

      const data = await response.json() as {
        content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
        usage?: AnthropicUsage;
      };
      return parseNonStreamResponse(data);
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      if (controller.signal.aborted && !input.signal?.aborted) {
        throw new ModelTimeoutError(`模型调用超时 (${this.timeoutSeconds}s)`, this.timeoutSeconds);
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
      });
    }
  }

  async *stream(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): AsyncIterable<ModelStreamEvent> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutSeconds * 1000);

    if (input.signal) {
      if (input.signal.aborted) {
        clearTimeout(timeoutId);
        throw input.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      input.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    const { system, messages } = convertMessages(input.messages);
    const anthropicTools = convertTools(input.tools);

    try {
      const body: Record<string, unknown> = {
        model: this.model,
        max_tokens: 8192,
        messages,
        stream: true,
      };
      if (system) body.system = system;
      if (anthropicTools.length > 0) body.tools = anthropicTools;

      const response = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new ModelCallError(
          `Anthropic API error: HTTP ${response.status} — ${errText.slice(0, 200)}`,
          { status: response.status },
        );
      }

      if (!response.body) {
        throw new ModelCallError('Anthropic API 未返回流式响应体');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      // Accumulate tool use blocks
      const toolAccum: Map<number, { id: string; name: string; inputJson: string }> = new Map();
      let currentBlockIndex = -1;
      let currentBlockType = '';
      let streamUsage: TokenUsage | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          const event = parseSSELine(trimmed);
          if (!event) continue;

          switch (event.type) {
            case 'content_block_start': {
              const block = event.content_block as { type: string; index: number; id?: string; name?: string } | undefined;
              if (block) {
                currentBlockIndex = block.index;
                currentBlockType = block.type;
                if (block.type === 'tool_use' && block.id) {
                  toolAccum.set(block.index, {
                    id: block.id,
                    name: block.name ?? '',
                    inputJson: '',
                  });
                }
              }
              break;
            }

            case 'content_block_delta': {
              const delta = event.delta as { type: string; text?: string; partial_json?: string; thinking?: string } | undefined;
              if (!delta) break;

              if (delta.type === 'text_delta' && delta.text) {
                yield { type: 'text_delta', delta: delta.text };
              }
              if (delta.type === 'thinking_delta' && delta.thinking) {
                yield { type: 'text_delta', delta: delta.thinking, kind: 'thinking' };
              }
              if (delta.type === 'input_json_delta' && delta.partial_json) {
                const acc = toolAccum.get(currentBlockIndex);
                if (acc) acc.inputJson += delta.partial_json;
              }
              break;
            }

            case 'content_block_stop':
              currentBlockIndex = -1;
              currentBlockType = '';
              break;

            case 'message_delta': {
              const msgDelta = event as { usage?: { input_tokens?: number; output_tokens?: number } };
              if (msgDelta.usage) {
                streamUsage = {
                  prompt: msgDelta.usage.input_tokens ?? 0,
                  completion: msgDelta.usage.output_tokens ?? 0,
                  total: (msgDelta.usage.input_tokens ?? 0) + (msgDelta.usage.output_tokens ?? 0),
                };
              }
              break;
            }

            case 'message_stop':
              // Stream ended — emit accumulated tool calls
              for (const [_idx, acc] of toolAccum) {
                if (acc.name) {
                  let parsedArgs: Record<string, unknown> = {};
                  try { parsedArgs = JSON.parse(acc.inputJson); } catch { /* keep raw string? no, keep empty */ }
                  yield {
                    type: 'tool_call',
                    call: { id: acc.id, name: acc.name, arguments: parsedArgs },
                  };
                }
              }
              yield { type: 'done', usage: streamUsage };
              return;
          }
        }
      }
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      if (controller.signal.aborted && !input.signal?.aborted) {
        throw new ModelTimeoutError(`模型调用超时 (${this.timeoutSeconds}s)`, this.timeoutSeconds);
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
      });
    }
  }
}

# Streaming Dialogue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 CLI 流式对话 —— 模型回复逐 token 输出到终端，包括 thinking 过程和最终答案。

**Architecture:** 纯增量方案。新增 `ChatModel.stream()` / `runAgentTurnStream()` / `ChannelPort.sendTextChunk()` 三条并行链路，保留所有旧接口不动。根据 `config.provider` 路由到 OpenAI 或 Anthropic adapter。`limits.stream` 开关控制是否启用流式。

**Tech Stack:** TypeScript ESM, Node.js 20+, OpenAI SDK v4, Vitest, Commander

## Global Constraints

- 保留 `complete()` / `runAgentTurn()` / `sendText()` 全部旧接口不动，飞书 daemon 继续用
- `limits.stream` 默认 `true`，在 config.json 的 limits 段配置
- 所有轮次的 text_delta 都推给 CLI（包括中间 tool-call 轮次的 thinking）
- Anthropic adapter 用 `fetch` 手动解析 SSE，不加新依赖
- ESM 项目，import 必须带 `.js` 后缀

## File Structure

| 文件 | 职责 |
|------|------|
| `src/common/config.ts` | Zod schema + DEFAULTS + ResolvedAgentConfig（新增 `stream` 字段） |
| `src/model/provider.ts` | ChatModel 接口（新增 `stream()` 方法签名） |
| `src/model/openai-compatible.ts` | OpenAI 兼容 adapter（新增 `stream()` 实现） |
| `src/model/anthropic-compatible.ts` | **新建** Anthropic Messages API adapter |
| `src/cli/app-factory.ts` | Model 工厂按 provider 路由；CLI REPL 移除 polling |
| `src/runtime/channel.ts` | ChannelPort 接口（新增 `sendTextChunk()`，删除 `StreamingReplyPort`） |
| `src/runtime/local-channel.ts` | LocalReplChannel（实现 `sendTextChunk()`） |
| `src/agent/loop.ts` | 新增 `runAgentTurnStream()` |
| `src/runtime/runtime.ts` | AgentRuntime 接收 `streamEnabled`，选路径 |

## Dependency Graph

```
Task 1 (config) ─────────────────────────────┐
Task 2 (provider interface) ──┬── Task 3 (openai stream) ──┬── Task 5 (factory)
                              └── Task 4 (anthropic) ──────┘         │
Task 6 (channel interface) ── Task 7 (local channel) ────────────────┤
Task 8 (agent loop stream) ─────────────────────────────────────────┤
                                                                     ▼
                                                            Task 9 (runtime wiring)
                                                                     │
                                                                     ▼
                                                            Task 10 (CLI display)
```

---

### Task 1: 配置 — `limits.stream` 字段

**Files:**
- Modify: `src/common/config.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `ResolvedAgentConfig.stream: boolean`

- [ ] **Step 1: 在 `limitsSchema` 中新增 `stream` 字段**

```typescript
// src/common/config.ts — limitsSchema 定义处（约第 43-51 行）
const limitsSchema = z.object({
  confirmationTimeoutSeconds: z.number().optional(),
  turnTimeoutSeconds: z.number().optional(),
  maxTurnIterations: z.number().optional(),
  maxWorkerConcurrency: z.number().optional(),
  maxChildAgentConcurrency: z.number().optional(),
  toolTimeoutSeconds: z.number().optional(),
  stream: z.boolean().optional(),  // 新增
});
```

- [ ] **Step 2: 在 `DEFAULTS` 中新增默认值**

```typescript
// src/common/config.ts — DEFAULTS 对象（约第 99-110 行）
const DEFAULTS = {
  confirmationTimeoutSeconds: 600,
  turnTimeoutSeconds: 180,
  maxTurnIterations: 15,
  maxWorkerConcurrency: 4,
  maxChildAgentConcurrency: 2,
  toolTimeoutSeconds: 60,
  stream: true,  // 新增：默认开启流式
  tools: {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
} as const;
```

- [ ] **Step 3: 在 `ResolvedAgentConfig` 接口中新增 `stream` 字段**

```typescript
// src/common/config.ts — ResolvedAgentConfig 接口（约第 82-95 行）
export interface ResolvedAgentConfig {
  // ... 现有字段不变 ...
  stream: boolean;  // 新增
}
```

- [ ] **Step 4: 在 `resolveAgent()` 中传递 `stream`**

```typescript
// src/common/config.ts — resolveAgent() return 语句（约第 140-159 行）
return {
  // ... 现有字段不变 ...
  stream: limits.stream ?? DEFAULTS.stream,  // 新增
};
```

- [ ] **Step 5: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 6: Commit**

```bash
git add src/common/config.ts
git commit -m "feat: add stream toggle to limits config

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 2: Model 接口 — `ChatModel.stream()` 方法签名

**Files:**
- Modify: `src/model/provider.ts`

**Interfaces:**
- Consumes: `AgentMessage`, `ModelStreamEvent`（已有）
- Produces: `ChatModel.stream(input): AsyncIterable<ModelStreamEvent>`

- [ ] **Step 1: 更新 `ChatModel` 接口，新增 `stream()` 方法**

```typescript
// src/model/provider.ts — 替换 ChatModel 接口（约第 7-17 行）
export interface ChatModel {
  /**
   * Send a completion request to the model.
   * Non-streaming only. Returns a single-turn output.
   */
  complete(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): Promise<ModelTurnOutput>;

  /**
   * Streaming completion. Returns an async iterable of stream events.
   * Each event is either a text delta, a tool call, or a done signal.
   */
  stream(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): AsyncIterable<ModelStreamEvent>;
}
```

- [ ] **Step 2: 更新 `ModelStreamEvent` 注释，去掉"保留未用"**

```typescript
// src/model/provider.ts — 替换 ModelStreamEvent 注释（约第 19-26 行）
/**
 * Event types emitted during model streaming.
 */
export type ModelStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; call: unknown }
  | { type: 'done' };
```

- [ ] **Step 3: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: `OpenAICompatibleModel` 报错缺少 `stream()` 实现（预期中，Task 3 修复）。

- [ ] **Step 4: Commit**

```bash
git add src/model/provider.ts
git commit -m "feat: add stream() method to ChatModel interface

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 3: OpenAI 兼容 — 实现 `stream()`

**Files:**
- Modify: `src/model/openai-compatible.ts`

**Interfaces:**
- Consumes: `ChatModel.stream()` signature (Task 2)
- Produces: `OpenAICompatibleModel.stream()` 实现

- [ ] **Step 1: 在 `OpenAICompatibleModel` 类中新增 `stream()` 方法**

在 `complete()` 方法之后（约第 143 行 `}` 之前）插入：

```typescript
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

      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        // Text delta
        if (delta.content) {
          yield { type: 'text_delta', delta: delta.content };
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

      yield { type: 'done' };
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
```

- [ ] **Step 2: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 3: Commit**

```bash
git add src/model/openai-compatible.ts
git commit -m "feat: implement stream() on OpenAICompatibleModel

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 4: Anthropic 兼容 — 新建 adapter（含 `complete()` + `stream()`）

**Files:**
- Create: `src/model/anthropic-compatible.ts`

**Interfaces:**
- Consumes: `ChatModel` interface (Task 2), `ModelConfig` from config
- Produces: `AnthropicCompatibleModel` class implementing `ChatModel`

- [ ] **Step 1: 创建 `src/model/anthropic-compatible.ts`**

```typescript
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
                yield { type: 'text_delta', delta: delta.thinking };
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
              yield { type: 'done' };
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
```

- [ ] **Step 2: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 3: Commit**

```bash
git add src/model/anthropic-compatible.ts
git commit -m "feat: add AnthropicCompatibleModel with complete() and stream()

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 5: Model 工厂 — 根据 `provider` 路由 adapter

**Files:**
- Modify: `src/cli/app-factory.ts`

**Interfaces:**
- Consumes: `OpenAICompatibleModel` (Task 3), `AnthropicCompatibleModel` (Task 4), `ModelConfig.provider`
- Produces: `defaultModelCreator()` 按 provider 分发

- [ ] **Step 1: 在 `app-factory.ts` 顶部新增 import**

```typescript
// src/cli/app-factory.ts — 在现有 imports 后追加
import { AnthropicCompatibleModel } from '../model/anthropic-compatible.js';
```

- [ ] **Step 2: 修改 `defaultModelCreator`，根据 provider 路由**

```typescript
// src/cli/app-factory.ts — 替换 defaultModelCreator（约第 57-59 行）
function defaultModelCreator(config: ModelConfig): ChatModel {
  if (config.provider === 'anthropic-compatible') {
    return new AnthropicCompatibleModel(config);
  }
  return new OpenAICompatibleModel(config);
}
```

- [ ] **Step 3: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 4: Commit**

```bash
git add src/cli/app-factory.ts
git commit -m "feat: route model creation by provider field

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 6: Channel 接口 — `ChannelPort.sendTextChunk()`

**Files:**
- Modify: `src/runtime/channel.ts`

**Interfaces:**
- Consumes: nothing
- Produces: `ChannelPort.sendTextChunk()` + 删除 `StreamingReplyPort`

- [ ] **Step 1: 在 `ChannelPort` 接口中新增 `sendTextChunk()`，删除 `StreamingReplyPort`**

```typescript
// src/runtime/channel.ts — ChannelPort 接口（约第 13-37 行），新增 sendTextChunk
export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  onInbound(
    handler: (message: InboundEnvelope) => Promise<void>,
  ): void;
  sendText(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void>;
  /** Tool-call progress. CLI shows inline without line break; Feishu uses separate card. */
  sendProgress(input: {
    agentId: string;
    sessionId: string;
    text: string;
  }): Promise<void>;
  sendConfirmation(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void>;
  /** Streaming text chunk. CLI prints to stdout immediately; Feishu no-ops for now. */
  sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    /** True on the first chunk of a new model response (prints prefix). */
    startNewMessage?: boolean;
  }): Promise<void>;
}
```

- [ ] **Step 2: 删除 `StreamingReplyPort`（约第 39-46 行）**

删除整个 `StreamingReplyPort` interface 定义。

- [ ] **Step 3: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: `LocalReplChannel` 和 `FeishuChannel` 报错缺少 `sendTextChunk()`（预期中，后续 task 修复）。

- [ ] **Step 4: Commit**

```bash
git add src/runtime/channel.ts
git commit -m "feat: add sendTextChunk() to ChannelPort, remove StreamingReplyPort

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 7: Local Channel — 实现 `sendTextChunk()`

**Files:**
- Modify: `src/runtime/local-channel.ts`

**Interfaces:**
- Consumes: `ChannelPort.sendTextChunk()` (Task 6)
- Produces: `LocalReplChannel.sendTextChunk()` 实现

- [ ] **Step 1: 在 `LocalReplChannel` 类中新增 `sendTextChunk()` 方法**

在 `sendProgress()` 方法之后（约第 162 行后）插入：

```typescript
  async sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    startNewMessage?: boolean;
  }): Promise<void> {
    if (!this.started) {
      throw new Error("Channel not started. Call start() before sendTextChunk().");
    }
    if (input.startNewMessage) {
      process.stdout.write('\n🤖 ');
    }
    process.stdout.write(input.chunk);
  }
```

- [ ] **Step 2: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 3: Commit**

```bash
git add src/runtime/local-channel.ts
git commit -m "feat: implement sendTextChunk() on LocalReplChannel

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 8: Agent Loop — 新增 `runAgentTurnStream()`

**Files:**
- Modify: `src/agent/loop.ts`

**Interfaces:**
- Consumes: `ChatModel.stream()` (Task 2), `ModelStreamEvent` (Task 2)
- Produces: `runAgentTurnStream()`, `RunAgentTurnInput.onToken`

- [ ] **Step 1: 在 `RunAgentTurnInput` 接口中新增 `onToken` 字段**

```typescript
// src/agent/loop.ts — RunAgentTurnInput 接口（约第 45-66 行），在 confirmInline 后追加
export interface RunAgentTurnInput {
  // ... 现有字段不变 ...
  /** Streaming token callback. Every text_delta from the model fires this. */
  onToken?: (delta: string) => void;
}
```

- [ ] **Step 2: 新增 `runAgentTurnStream()` 函数**

在 `runAgentTurn` 函数之后（约第 442 行后）插入：

```typescript
/**
 * Streaming version of runAgentTurn.
 *
 * Same tool-calling loop as runAgentTurn, but uses model.stream() instead of
 * model.complete(). Every text_delta from every iteration is forwarded to
 * input.onToken so the CLI can render tokens in real time.
 *
 * Tool calls are still accumulated and processed synchronously between
 * stream iterations — streaming is per-model-call, not end-to-end.
 */
export async function runAgentTurnStream(
  input: RunAgentTurnInput & { onToken: (delta: string) => void },
): Promise<AgentTurnResult> {
  const { agentId, sessionId, traceId, model, tools, safety, store, audit, limits, toolContext, onToken } = input;

  const currentMessages: AgentMessage[] = [...input.messages];
  const modelTools = makeModelTools(tools);
  const toolTimeoutMs = limits.toolTimeoutSeconds * 1000;

  let iteration = 0;
  const totalUsage: TokenUsage = { prompt: 0, completion: 0, total: 0, cached: 0 };

  while (iteration < limits.maxTurnIterations) {
    iteration++;

    writeTrace(audit, input, {
      eventType: 'turn_summary',
      summary: `Turn iteration ${iteration}/${limits.maxTurnIterations}`,
      data: { iteration, messageCount: currentMessages.length, thinking: 'enabled' },
    });

    // ── Stream from model ──────────────────────────────────
    const collectedTexts: string[] = [];
    const collectedCalls: ToolCallRequest[] = [];
    let firstToken = true;

    try {
      for await (const event of model.stream({
        messages: currentMessages,
        tools: modelTools.length > 0 ? modelTools : [],
      })) {
        if (event.type === 'text_delta') {
          collectedTexts.push(event.delta);
          onToken(event.delta);
          firstToken = false;
        }
        if (event.type === 'tool_call') {
          const call = event.call as ToolCallRequest;
          if (call.name) {
            collectedCalls.push(call);
          }
        }
        // done — stream ended, nothing to do here
      }
    } catch (err: unknown) {
      if (isModelTimeoutError(err)) {
        writeTrace(audit, input, {
          eventType: 'model.timeout',
          summary: `Model call timed out on iteration ${iteration}`,
          data: { iteration, timeoutMs: (err as ModelTimeoutError).timeoutMs },
          level: 'error',
        });
        return { status: 'failed', reason: 'Model call timed out', usage: totalUsage };
      }
      if (err instanceof ModelCallError) {
        writeTrace(audit, input, {
          eventType: 'model.error',
          summary: `Model call failed: ${err.message}`,
          data: { iteration, code: err.code, status: err.status },
          level: 'error',
        });
        return { status: 'failed', reason: `Model error: ${err.message}`, usage: totalUsage };
      }
      throw err;
    }

    const outputContent = collectedTexts.join('');

    // ── Plain message: done ─────────────────────────────────
    if (collectedCalls.length === 0) {
      store.appendMessage({ agentId, sessionId, role: 'assistant', content: outputContent });
      writeTrace(audit, input, {
        eventType: 'turn_complete',
        summary: `Turn completed in ${iteration} iteration(s)`,
        data: { iteration, outputKind: 'message' },
      });
      return { status: 'completed', text: outputContent, usage: totalUsage };
    }

    // ── Tool calls: process each ────────────────────────────
    currentMessages.push({
      role: 'assistant',
      content: outputContent || `[tool calls: ${collectedCalls.map((c) => c.name).join(', ')}]`,
      tool_calls: collectedCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    });

    store.appendMessage({
      agentId,
      sessionId,
      role: 'assistant',
      content: outputContent || `[tool calls: ${collectedCalls.map((c) => c.name).join(', ')}]`,
    });

    for (const call of collectedCalls) {
      const tool = findTool(tools, call.name);
      if (!tool) {
        const errorText = `Tool "${call.name}" not found in registered tools`;
        currentMessages.push({
          role: 'tool',
          content: errorText,
          toolCallId: call.id,
          name: call.name,
        });
        writeTrace(audit, input, {
          eventType: 'tool.not_found',
          summary: errorText,
          data: { toolCallId: call.id, toolName: call.name },
        });
        writeConv(audit, input, 'tool_call', `🔧 ${call.name}(${JSON.stringify(call.arguments)})`);
        writeConv(audit, input, 'tool_result', `❌ ${errorText}`);
        input.sendProgress?.(`\n🔧 ${call.name}: ❌ ${errorText}`);
        continue;
      }

      const decision = safety.evaluate(tool);
      const callSummary = `\n🔧 ${call.name}(${JSON.stringify(call.arguments)})`;
      writeConv(audit, input, 'tool_call', callSummary.trim());
      input.sendProgress?.(callSummary);

      if (decision.action === 'confirm') {
        if (input.confirmInline) {
          const approved = await input.confirmInline({ toolName: call.name, args: call.arguments as Record<string, unknown> });
          if (approved) {
            writeConv(audit, input, 'tool_result', `✅ ${call.name}: confirmed inline`);
            input.sendProgress?.(`✅ ${call.name}: 已确认`);
          } else {
            const denyText = `Tool "${call.name}" rejected by user`;
            currentMessages.push({
              role: 'tool',
              content: denyText,
              toolCallId: call.id,
              name: call.name,
            });
            writeConv(audit, input, 'tool_result', `🚫 ${call.name}: ${denyText}`);
            input.sendProgress?.(`🚫 ${call.name}: 已拒绝`);
            writeTrace(audit, input, {
              eventType: 'tool.denied',
              summary: denyText,
              data: { toolCallId: call.id, toolName: call.name },
            });
            continue;
          }
        } else {
          writeConv(audit, input, 'tool_result', `⏳ 等待确认: ${decision.reason}`);
          input.sendProgress?.(`⏳ ${call.name}: 等待确认`);
          const expiresAt = new Date(
            Date.now() + limits.confirmationTimeoutMinutes * 60 * 1000,
          ).toISOString();

          const params = JSON.stringify(call.arguments);
          const message = `Confirm execution of tool "${call.name}"?`;

          const conf = store.createConfirmation({
            agentId,
            sessionId,
            toolCallId: call.id,
            toolName: call.name,
            parameters: params,
            message,
            expiresAt,
          });

          writeTrace(audit, input, {
            eventType: 'tool.confirm',
            summary: `Tool "${call.name}" requires confirmation`,
            data: { toolCallId: call.id, toolName: call.name, confirmationId: conf.id, preview: decision.reason },
            level: 'info',
          });

          return {
            usage: totalUsage,
            status: 'waiting_confirmation',
            confirmationId: conf.id,
            prompt: decision.preview,
          };
        }
      }

      const result = await executeTool(tool, call.arguments, toolContext, decision, toolTimeoutMs);

      currentMessages.push({
        role: 'tool',
        content: result.text,
        toolCallId: call.id,
        name: call.name,
      });

      const icon = result.outcome === 'executed' ? '✅' : result.outcome === 'denied' ? '🚫' : result.outcome === 'timeout' ? '⏰' : '💥';
      writeConv(audit, input, 'tool_result', `${icon} ${call.name}: ${result.text}`);
      const traceEventType = `tool.${result.outcome}`;
      writeTrace(audit, input, {
        eventType: traceEventType,
        summary: `Tool "${call.name}" ${result.outcome}`,
        data: { toolCallId: call.id, toolName: call.name, resultPreview: result.text.slice(0, 200) },
        level: result.outcome === 'error' ? 'error' : result.outcome === 'timeout' ? 'warn' : 'debug',
      });
      input.sendProgress?.(`${icon} ${call.name}: ${result.outcome === 'executed' ? '完成' : result.outcome}`);
    }

    // ── Wrap-up on last iteration ───────────────────────────
    if (iteration === limits.maxTurnIterations - 1) {
      currentMessages.push({
        role: 'user',
        content: '<system-reminder>You have reached the maximum number of tool call iterations. Do NOT call any more tools. Summarize what you have found so far and provide a complete answer to the user\'s original question based on the information you already have. If you don\'t have enough data, clearly state what is missing.</system-reminder>',
      });
      continue;
    }

    if (iteration === limits.maxTurnIterations) {
      try {
        writeTrace(audit, input, {
          eventType: 'turn_summary',
          summary: `Turn iteration ${iteration}/${limits.maxTurnIterations} (final, no tools)`,
          data: { iteration },
        });
        const finalOutput = await model.complete({
          messages: currentMessages,
          tools: [],
        });

        if (finalOutput.usage) {
          totalUsage.prompt += finalOutput.usage.prompt;
          totalUsage.completion += finalOutput.usage.completion;
          totalUsage.total += finalOutput.usage.total;
          totalUsage.cached = (totalUsage.cached ?? 0) + (finalOutput.usage.cached ?? 0);
        }

        if (finalOutput.kind === 'message') {
          store.appendMessage({ agentId, sessionId, role: 'assistant', content: finalOutput.content });
          writeTrace(audit, input, {
            eventType: 'turn_complete',
            summary: `Turn completed in ${iteration} iteration(s) (wrapped up at limit)`,
            data: { iteration, outputKind: 'message' },
          });
          return { status: 'completed', text: finalOutput.content, usage: totalUsage };
        }

        const fallbackText = finalOutput.content ?? '(No response)';
        store.appendMessage({ agentId, sessionId, role: 'assistant', content: fallbackText });
        return { status: 'completed', text: fallbackText, usage: totalUsage };
      } catch (err: unknown) {
        writeTrace(audit, input, {
          eventType: 'turn_complete',
          summary: `Last-iteration model call failed after max iterations`,
          data: { iteration },
          level: 'error',
        });
        return {
          status: 'failed',
          reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations}) — final call failed`,
          usage: totalUsage,
        };
      }
    }
  }

  writeTrace(audit, input, {
    eventType: 'max_iterations_exceeded',
    summary: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
    data: { maxTurnIterations: limits.maxTurnIterations, iterations: iteration },
    level: 'warn',
  });

  return {
    status: 'failed',
    reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
    usage: totalUsage,
  };
}
```

- [ ] **Step 3: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 4: Commit**

```bash
git add src/agent/loop.ts
git commit -m "feat: add runAgentTurnStream() for streaming agent loop

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 9: Runtime — 根据 `streamEnabled` + channel 类型选择路径

**Files:**
- Modify: `src/runtime/runtime.ts`

**Interfaces:**
- Consumes: `runAgentTurnStream()` (Task 8), `ChannelPort.sendTextChunk()` (Task 6), `ResolvedAgentConfig.stream` (Task 1)
- Produces: `AgentRuntime` constructor 接收 `streamEnabled`，worker 分支执行

- [ ] **Step 1: 在 imports 中新增 `runAgentTurnStream` 和 `LocalReplChannel`**

```typescript
// src/runtime/runtime.ts — 替换现有的 import（约第 8 行）
import { runAgentTurn, runAgentTurnStream, type StateStore } from '../agent/loop.js';
```

并在 `runtime.ts` 顶部 import 段追加：

```typescript
import { LocalReplChannel } from './local-channel.js';
```

- [ ] **Step 2: `AgentRuntime` 构造函数新增 `streamEnabled` 参数**

```typescript
// src/runtime/runtime.ts — AgentRuntime 类（约第 49-73 行），构造函数中新增参数
export class AgentRuntime {
  // ... 现有字段不变 ...

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly locks: WorkerLocks,
    private readonly model: ChatModel,
    private readonly tools: ToolDefinition[],
    private readonly safety: SafetyEvaluator,
    private readonly toolContext: ToolContext,
    private readonly limits: RuntimeLimits = {
      maxTurnIterations: 15,
      toolTimeoutSeconds: 30,
      confirmationTimeoutMinutes: 5,
    },
    inboxes?: Map<string, SessionInbox>,
    private readonly confirmInline?: (params: { toolName: string; args: Record<string, unknown> }) => Promise<boolean>,
    private readonly streamEnabled: boolean = false,  // 新增
  ) {
    this.inboxes = inboxes ?? new Map();
  }
```

- [ ] **Step 3: 在 worker 中根据 channel 类型选择 `runAgentTurn` 或 `runAgentTurnStream`**

替换 `runWorker()` 中的第 242-263 行（从 `// 5. Run the agent turn` 到 `// 6. Dispatch result to channel` 之前）：

```typescript
      // 5. Run the agent turn — streaming for local, non-streaming for Feishu
      const isLocal = this.channel instanceof LocalReplChannel;
      const useStream = isLocal && this.streamEnabled;
      let result: AgentTurnResult;

      if (useStream) {
        result = await runAgentTurnStream({
          agentId: envelope.agentId,
          sessionId,
          traceId,
          messages,
          model: this.model,
          tools: this.tools,
          safety: this.safety,
          store,
          audit: this.audit,
          limits: this.limits,
          toolContext: this.toolContext,
          sendProgress: (text) => {
            this.channel?.sendProgress?.({
              agentId: envelope.agentId,
              sessionId,
              text,
            });
          },
          confirmInline: this.confirmInline,
          onToken: (delta) => {
            this.channel?.sendTextChunk?.({
              agentId: envelope.agentId,
              sessionId,
              chunk: delta,
            });
          },
        });
      } else {
        result = await runAgentTurn({
          agentId: envelope.agentId,
          sessionId,
          traceId,
          messages,
          model: this.model,
          tools: this.tools,
          safety: this.safety,
          store,
          audit: this.audit,
          limits: this.limits,
          toolContext: this.toolContext,
          sendProgress: (text) => {
            this.channel?.sendProgress?.({
              agentId: envelope.agentId,
              sessionId,
              text,
            });
          },
          confirmInline: this.confirmInline,
        });
      }
```

注意：需要先确认 `ChannelPort` 是否有 `channel` 属性。检查 `local-channel.ts` 中 `local-channel.ts` 有 `channel: ChannelKind = "local_repl"`，而 `FeishuChannel` 应该有类似属性。

- [ ] **Step 4: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 5: Commit**

```bash
git add src/runtime/runtime.ts
git commit -m "feat: wire streamEnabled and channel-aware routing in runtime

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 10: CLI 展示 — 移除 polling，事件驱动

**Files:**
- Modify: `src/cli/app-factory.ts`

**Interfaces:**
- Consumes: `LocalReplChannel.sendTextChunk()` (Task 7), `AgentRuntime.streamEnabled` (Task 9)
- Produces: CLI REPL 逐字显示 token 流，移除 `⏳ 模型处理中...`

- [ ] **Step 1: 修改 `createChatRunner` 中 `createRuntimeForAgent` 调用，传入 `stream` 配置**

找到 `createRuntimeForAgent` 调用（约第 239-242 行），它目前不接受 `streamEnabled`。需要在 `createRuntimeForAgent` 中也加入这个参数。

先修改 `createRuntimeForAgent` 函数签名（约第 119-124 行），新增可选参数：

```typescript
export async function createRuntimeForAgent(
  agent: ResolvedAgentConfig,
  config: Config,
  deps?: AppFactoryDeps,
  confirmInline?: (params: { toolName: string; args: Record<string, unknown> }) => Promise<boolean>,
  streamEnabled?: boolean,  // 新增
): Promise<CreateRuntimeResult> {
```

然后在创建 `AgentRuntime` 时传入（约第 169-181 行）：

```typescript
  const runtime = new AgentRuntime(
    db,
    audit,
    new WorkerLocks(),
    model,
    tools,
    safety,
    toolContext,
    limits,
    undefined, // inboxes
    confirmInline,
    streamEnabled ?? false,  // 新增
  );
```

- [ ] **Step 2: 在 `createChatRunner` 中传入 `streamEnabled`**

找到 `createRuntimeForAgent` 调用（约第 239 行）：

```typescript
    const { runtime, workspaceRoot } = await createRuntimeForAgent(agent, config, {
      openDb: opts?.openDb,
      createModel: opts?.createModel,
    }, confirmInline, agent.stream);  // 新增 agent.stream
```

- [ ] **Step 3: 修改 CLI REPL `line` 事件处理器**

替换 `rl.on('line', ...)` 回调（约第 256-306 行）：

```typescript
    rl.on('line', async (line: string) => {
      const trimmed = line.trim();
      if (trimmed === '/exit') {
        rl.close();
        await channel.stop();
        process.exit(0);
      }
      if (trimmed === '/new') {
        sessionSeq++;
        lastSessionSuffix = `${Date.now().toString(36)}-${sessionSeq}`;
        console.log(`[gangdann] 新会话已创建 (#${sessionSeq}, suffix: ${lastSessionSuffix})\n`);
        rl.prompt();
        return;
      }
      if (trimmed === '/usage') {
        const usage = runtime.getLastSessionUsage();
        const cachedStr = usage.cached ? `, 缓存 ${usage.cached}` : '';
        console.log(`📊 Token 用量 — 总计 ${usage.total} (输入 ${usage.prompt}, 输出 ${usage.completion}${cachedStr})\n`);
        rl.prompt();
        return;
      }
      if (!trimmed || processing) {
        if (!processing) rl.prompt();
        return;
      }

      processing = true;
      rl.pause();

      const beforeCount = channel.getSentTexts().length;
      const injectOpts: any = { agentId, sessionSuffix: lastSessionSuffix };
      await channel.inject(trimmed, injectOpts);

      // Wait for the worker to finish (sendText notifies completion)
      let texts = channel.getSentTexts();
      if (texts.length <= beforeCount) {
        await channel.waitForNextText();
      }

      // Print trailing newline after streaming output, then prompt
      console.log('');
      processing = false;
      rl.resume();
      rl.prompt();
    });
```

关键变化：
- 移除 `⏳ 模型处理中...`（token 流本身就是反馈）
- `sendText()` 触发 watcher 通知 CLI 消息结束
- 消息结束后打一个换行 `console.log('')`，恢复 prompt

- [ ] **Step 4: 运行类型检查**

```bash
npx tsc --noEmit
```
Expected: 无错误。

- [ ] **Step 5: 运行构建验证**

```bash
npm run build
```
Expected: 构建成功。

- [ ] **Step 6: Commit**

```bash
git add src/cli/app-factory.ts
git commit -m "feat: CLI streaming display — remove polling, show tokens in real time

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## 验证 Checklist

全部 task 完成后，运行：

- [ ] `npx tsc --noEmit` — 类型检查无错误
- [ ] `npm run build` — 构建成功
- [ ] `npm test` — smoke test 通过
- [ ] 手动测试：`gangdann chat --agent <id>` 观察 token 是否逐字流式输出
- [ ] 手动测试：`limits.stream: false` 配置下回退到旧行为

# 流式对话方案设计

**日期**: 2026-07-03
**范围**: CLI channel 流式输出（飞书 channel 暂不改动）
**配置**: `limits.stream` 控制开关，默认 `true`

## 目标

将当前阻塞式 `model.complete()` 调用改为流式输出，CLI 能逐字显示模型回复，包括中间 thinking 过程和最终答案。

## 设计原则

- **纯增量**：新增 `stream()` / `runAgentTurnStream()` / `sendTextChunk()`，保留所有旧接口不动
- **飞书不动**：`complete()` 和 `runAgentTurn()` 保持原有行为，飞书 daemon 继续用
- **所有轮次都流**：中间轮次的 thinking text_delta 和最终答案都逐 token 输出给 CLI

---

## 0. 配置

### `config.json` — `limits.stream`

```jsonc
{
  "limits": {
    "stream": true   // 默认 true，设为 false 关闭流式输出
  }
}
```

### `src/common/config.ts`

- `limitsSchema` 新增 `stream: z.boolean().optional()`
- `DEFAULTS` 新增 `stream: true`
- `ResolvedAgentConfig` 新增 `stream: boolean`
- `resolveAgent()` 传递 `limits.stream ?? DEFAULTS.stream`

### Runtime 消费

`runtime.ts` 中 worker 根据 `this.config.stream` 选择路径：
- `true` (LocalReplChannel) → `runAgentTurnStream()`
- `false` 或非 local → `runAgentTurn()`

---

## 1. Model 层

### `src/model/provider.ts`

`ChatModel` 接口新增 `stream()` 方法：

```typescript
export interface ChatModel {
  // 保留不动
  complete(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): Promise<ModelTurnOutput>;

  /** 流式补全，返回异步迭代器 */
  stream(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): AsyncIterable<ModelStreamEvent>;
}
```

`ModelStreamEvent` 已有定义，直接用：

```typescript
export type ModelStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; call: unknown }
  | { type: 'done' };
```

### `src/model/openai-compatible.ts`

实现 `stream()`：调用 OpenAI API 时传 `stream: true`，利用 `for await (const chunk of stream)` 迭代 SSE，每个 chunk 解析 delta：

- 纯文本内容 → 逐 chunk 发出 `text_delta`
- tool_calls delta → 累积，在流结束后统一发出 `tool_call`
- 流结束 → 发出 `done`
- 复用现有的 abort/timeout 逻辑

`complete()` 方法完全不动。

---

## 2. Agent Loop 层

### `src/agent/loop.ts`

**保留 `runAgentTurn()` 不动**，给飞书 daemon 使用。

**新增 `runAgentTurnStream()`**：

```typescript
export async function runAgentTurnStream(
  input: RunAgentTurnInput & { onToken: (delta: string) => void }
): Promise<AgentTurnResult>
```

核心逻辑：

```
while (iteration < maxTurnIterations):
  for await (event of model.stream(messages, tools)):
    text_delta → onToken(delta)        // 所有轮次都推给 CLI
    tool_call   → 累积到 calls[]
    done        → 跳出循环

  收集本轮完整 text 和 tool_calls

  if 本轮有 tool_calls:
    执行工具 → sendProgress → 继续循环
  else:
    return completed  // 最终文本答案
```

**`RunAgentTurnInput` 新增字段**：

```typescript
export interface RunAgentTurnInput {
  // ... 现有字段不变 ...
  /** 流式 token 回调。每个 text_delta 都会调用。 */
  onToken?: (delta: string) => void;
}
```

---

## 3. Channel 层

### `src/runtime/channel.ts`

`ChannelPort` 接口新增 `sendTextChunk()`，删除 `StreamingReplyPort`：

```typescript
export interface ChannelPort {
  // ... 现有方法不变 ...

  /** 流式文本块 */
  sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    /** 标记一轮模型调用开始（首 token 前打印前缀） */
    startNewMessage?: boolean;
  }): Promise<void>;
}
```

### `src/runtime/local-channel.ts`

实现 `sendTextChunk()`：

- `startNewMessage` 为 true 时，先打印 `\n🤖 ` 前缀
- 中间 chunk 直接 `process.stdout.write(chunk)` 逐字输出
- 不推入 `sentTexts` 数组（那是给旧 polling 用的）

`sendProgress` 保持不变，但需注意和流式 token 输出交错时，先换行再打印 tool progress。

---

## 4. Runtime 层

### `src/runtime/runtime.ts`

`AgentRuntime` 构造函数新增 `streamEnabled: boolean` 参数。

worker 中根据 channel 类型和配置选择路径：

- **LocalReplChannel + streamEnabled=true** → 调用 `runAgentTurnStream()`，传入 `onToken` → `channel.sendTextChunk()`
- **FeishuChannel 或 streamEnabled=false** → 保持 `runAgentTurn()`，原先逻辑不变

worker 完成后，`channel.sendText()` 通知消息结束。

---

## 5. CLI 展示层

### `src/cli/app-factory.ts`

改动点：

1. **移除** `⏳ 模型处理中...` 打印 —— token 流出来本身就是反馈
2. **移除** polling 等待逻辑（`getSentTexts()` / `waitForNextText()` 不再依赖来判断消息结束）
3. `sendText()` 调用时（worker 完成），打印换行 `\n`，然后 `rl.prompt()`
4. `sendProgress` 输出前先换行，避免和 token 流混乱

---

## 数据流总览

```
CLI 输入
  → channel.inject()
  → runtime.handleInbound()
  → runWorker()
  → runAgentTurnStream(messages, model, tools, ..., onToken)
      while 循环:
        for await (event of model.stream()):
          text_delta → onToken(delta)
                     → channel.sendTextChunk({ chunk: delta })
                     → process.stdout.write(delta)
          tool_call   → 累积
          done        → 收集本轮结果
        有 tool_calls → sendProgress() → 循环
        无 tool_calls → return completed
  → channel.sendText() 通知完成 → CLI 换行 + rl.prompt()
```

---

## 改动文件清单

| 文件 | 改动 |
|------|------|
| `src/common/config.ts` | `limits` 新增 `stream` 字段，`ResolvedAgentConfig` 传递 |
| `src/model/provider.ts` | `ChatModel` 接口新增 `stream()` 方法 |
| `src/model/openai-compatible.ts` | 实现 `stream()` |
| `src/agent/loop.ts` | 新增 `runAgentTurnStream()`，`RunAgentTurnInput` 加 `onToken` |
| `src/runtime/channel.ts` | `ChannelPort` 加 `sendTextChunk()`，删除 `StreamingReplyPort` |
| `src/runtime/local-channel.ts` | 实现 `sendTextChunk()` |
| `src/runtime/runtime.ts` | `AgentRuntime` 接收 `streamEnabled`，根据配置选择路径 |
| `src/cli/app-factory.ts` | 移除 polling，改为事件驱动 |

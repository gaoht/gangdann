# gangdann MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-06-23-gangdann-mvp-design-zh.md` 从零实现 gangdann MVP：一个以 `agent_id` 为隔离核心的 TypeScript/Node.js CLI daemon，支持本地 REPL、飞书长连接、多 Agent、工具调用、安全确认、长期记忆和同步子 Agent。

**Architecture:** 系统拆成五个纵向子系统：公共基础模块（配置、工作区、存储、审计）、运行时（消息入口、会话、收件箱、Worker 调度）、Agent 核心（Prompt、上下文、工具循环）、工具能力层（本地工具、记忆、飞书文档、确认、子 Agent）、入口层（CLI REPL 与飞书 daemon）。SQLite 只保存产品状态；JSONL 只保存 conversation/trace；所有运行路径必须携带 `agent_id`，禁止跨 Agent 共享 workspace、memory、tools、approvers 或 session。

**Tech Stack:** Node.js 20+, TypeScript 5.x, Vitest, Commander.js, Zod, fts5sqljs (FTS5-enabled WASM SQLite), OpenAI-compatible Chat Completions, `@larksuiteoapi/node-sdk`。

---

## 设计原则

- **从 spec 推导，不从旧计划继承：** 任务边界按产品运行链路和可验收能力划分，而不是按旧版文件顺序划分。
- **Vertical slice 优先：** 每个阶段尽量产出可运行能力；不先堆大量无入口代码。
- **状态与日志分离：** SQLite 不保存 `turns`、`workers`、`settings`、已完成 `tool_calls`；这些进入 JSONL trace。
- **Agent 隔离内建：** `agent_id` 出现在配置解析、workspace、SQLite 查询、memory FTS、tool context、Feishu bot 绑定、confirmation 权限中。
- **测试不联网：** OpenAI 与飞书均通过 adapter/fake client 测试；真实 SDK 只在生产 adapter 中出现。
- **MVP 不实现流式输出，但预留扩展点：** 第一期执行路径只调用整段 `sendText()` 和确认提示；接口层预留 `StreamingReplyPort`/`ModelStreamEvent` 类型，后续可接飞书流式卡片、SSE 或终端增量输出，不改 Runtime 主链路。


## 失败处理策略

所有失败都必须有用户可见结果、机器可恢复状态和 JSONL trace：

- **模型调用超时：** `src/model` 使用 `AbortController` 按 `turnTimeoutSeconds` 或单次 model timeout 取消请求；Agent turn 返回 `{ status: 'failed', reason: 'model_timeout' }`；Runtime 发送“模型调用超时，本轮已停止”给原 channel；写 `model.timeout` 和 `turn.failed` trace；worker lock 必须释放。
- **模型调用失败：** 捕获 OpenAI-compatible HTTP/network/schema 错误；脱敏记录 `model.error` trace，包含 status/code/message 摘要，不记录 API key；Agent turn 返回 failed；Runtime 发送“模型调用失败：<摘要>”。
- **工具调用超时：** `runToolWithSafety()` 对每个工具使用 `timeoutMs`；超时返回 tool result 文本 `工具执行超时: <toolName>` 给模型，写 `tool.timeout` trace；除非 turn 总超时，否则 loop 可继续一次模型总结。
- **工具调用失败：** 捕获工具 executor 异常，返回 tool result 文本 `工具执行失败: <toolName>: <摘要>`，写 `tool.error` trace；不能让异常越过 worker 导致 lock 泄漏。
- **确认超时：** confirmation 到期后状态变为 `expired`；后续 approve/reject 返回拒绝；写 `confirmation.expired` trace。
- **飞书发送失败：** `sendText()`/`sendConfirmation()` 失败只写 `channel.send_failed` trace 和 stderr，不重跑 Agent turn；session/messages 状态保持已写入，便于人工排查。

## 配置文件示例

默认配置路径为 `~/.gangdann/config.json`。示例展示两个飞书机器人绑定两个不同 Agent，并分别使用不同模型和工具权限：

```json
{
  "models": {
    "fast": {
      "provider": "openai-compatible",
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "sk-xxxx",
      "model": "gpt-4.1-mini",
      "timeoutSeconds": 60
    },
    "deepseek": {
      "provider": "openai-compatible",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "sk-yyyy",
      "model": "deepseek-chat",
      "timeoutSeconds": 90
    }
  },
  "defaultModel": "fast",
  "limits": {
    "confirmationTimeoutMinutes": 10,
    "turnTimeoutSeconds": 180,
    "maxTurnIterations": 20,
    "maxWorkerConcurrency": 4,
    "maxChildAgentConcurrency": 2,
    "toolTimeoutSeconds": 60
  },
  "agents": [
    {
      "id": "personal-assistant",
      "model": "fast",
      "feishuBot": {
        "appId": "cli_personal_bot",
        "appSecret": "personal-bot-secret",
        "botOpenId": "ou_personal_bot"
      },
      "tools": ["file.read", "search", "memory.search", "memory.write", "feishu.doc.search", "feishu.doc.read", "agent.run"],
      "skills": ["daily-assistant", "feishu-doc-reader"],
      "approverUserIds": ["ou_approver_1"]
    },
    {
      "id": "coding-worker",
      "model": "deepseek",
      "feishuBot": {
        "appId": "cli_coding_bot",
        "appSecret": "coding-bot-secret",
        "botOpenId": "ou_coding_bot"
      },
      "tools": ["file.read", "file.write", "search", "bash", "memory.search", "memory.write", "agent.run"],
      "skills": ["coding-worker"],
      "approverUserIds": ["ou_approver_2"]
    }
  ]
}
```

约定规则：不在配置中写 `workspaceRoot`；默认工作区固定为 `~/.gangdann/workspaces/<agent_id>`。第一期为了部署简单，模型 `apiKey` 和飞书 `appSecret` 直接放在配置文件中；后续再迁移到环境变量或密钥管理。`agents[].skills` 是第一期预留的技能启用列表，仅影响 prompt/工具装配的 allowlist，不实现完整 skill 安装系统。绑定规则：`agents[].feishuBot.appId` 必须全局唯一；daemon 为每个带 `feishuBot` 的 Agent 创建一个独立 FeishuChannel；收到事件时先由该 channel 固定得出 `agentId`，不做运行期动态路由。


## 对话流程交互架构

这张图只表达对话主链路和模块边界；具体工具实现、记忆索引、确认细节在各任务中展开。

```mermaid
flowchart LR
  LocalUser[本地用户] --> CLI[CLI chat]
  FeishuUser[飞书用户/群聊] --> FeishuBot[飞书 Bot]

  CLI --> LocalChannel[Local Channel]
  FeishuBot --> FeishuChannel[Feishu Channel]

  LocalChannel --> Runtime[Runtime\n会话调度 / Worker 管理]
  FeishuChannel --> Runtime

  Runtime --> State[(SQLite State\nsessions / messages / confirmations)]
  Runtime --> Worker[Turn Worker\n单 session 串行执行]
  Worker --> Agent[Agent Core\nprompt / context / loop]

  Agent --> Model[Model Layer\n统一模型协议适配]
  Model --> Agent

  Agent --> Tools[Tools Layer\n工具注册 / 安全评估 / 执行]
  Tools --> Agent

  Runtime --> Audit[JSONL Audit\nconversation / trace]
  Worker --> Audit
  Agent --> Audit
  Tools --> Audit

  Runtime --> LocalChannel
  Runtime --> FeishuChannel
  LocalChannel --> CLI --> LocalUser
  FeishuChannel --> FeishuBot --> FeishuUser
```

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as Channel
  participant R as Runtime
  participant W as Turn Worker
  participant A as Agent Core
  participant M as Model Layer
  participant T as Tools Layer
  participant S as State/Audit

  U->>C: 发送消息
  C->>R: InboundEnvelope(agentId, channel, text)
  R->>S: 持久化 session/message + conversation log
  R->>W: acquire worker lock + 启动 one-turn worker
  W->>A: 执行本轮 Agent turn
  A->>M: 请求模型
  M-->>A: 回复或工具调用
  opt 需要工具
    A->>T: 工具请求
    T-->>A: 工具结果 / 拒绝 / 等待确认 / 失败
    A->>M: 带工具结果继续推理
  end
  A-->>W: completed / waiting_confirmation / failed
  W-->>R: 返回 turn 结果并释放 worker lock
  R->>S: 写 trace，更新状态
  R->>C: 回复用户 / 确认提示 / 失败提示
  C-->>U: 返回结果
```

## 文件结构

```text
src/
├── index.ts
├── cli/
│   ├── command.ts
│   └── app-factory.ts
├── common/
│   ├── config.ts
│   ├── workspace.ts
│   ├── sandbox.ts
│   ├── database.ts
│   ├── schema.ts
│   └── audit.ts
├── runtime/
│   ├── channel.ts
│   ├── local-channel.ts
│   ├── sessions.ts
│   ├── inbox.ts
│   ├── worker-locks.ts
│   └── runtime.ts
├── agent/
│   ├── protocol.ts
│   ├── prompt.ts
│   ├── loop.ts
│   └── context.ts
├── model/
│   ├── provider.ts
│   └── openai-compatible.ts
├── tools/
│   ├── tools.ts
│   ├── safety.ts
│   ├── confirmations.ts
│   ├── local-tools.ts
│   ├── memory.ts
│   ├── subagents.ts
│   └── feishu-docs.ts
└── channels/feishu/
    ├── adapter.ts
    ├── events.ts
    ├── channel.ts
    └── messages.ts

tests/
├── common/
├── runtime/
├── agent/
├── tools/
├── channels/feishu/
└── acceptance/
```

## 数据模型

SQLite 只创建以下产品状态表：

- `agents(agent_id primary key, feishu_app_id unique nullable, model_id, workspace_root, created_at, updated_at)`
- `sessions(session_id primary key, agent_id, channel, external_id, status, created_at, updated_at, unique(agent_id, channel, external_id))`
- `messages(message_id primary key, agent_id, session_id, role, content, tool_call_id nullable, tool_name nullable, external_message_id nullable, created_at)`
- `confirmations(confirmation_id primary key, agent_id, session_id, tool_call_id, tool_name, args_json, status, requested_by_user_id, resolved_by_user_id nullable, expires_at, created_at, resolved_at nullable)`
- `memory_chunks(rowid integer primary key, agent_id, source, heading, content, updated_at)`
- `memory_chunks_fts(content, heading)`，使用 SQLite FTS5/BM25，查询必须带 `agent_id` 过滤。

禁止创建 `turns`、`workers`、`settings`、`tool_calls` 表。

## 关键接口

这些接口在早期任务固定，后续任务不得随意改名：

```typescript
export type ChannelKind = 'local_repl' | 'feishu_dm' | 'feishu_group';
export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';
export type ToolRisk = 'readonly' | 'write' | 'high_risk';
export type SafetyAction = 'allow' | 'deny' | 'confirm';
```

```typescript
export interface InboundEnvelope {
  agentId: string;
  channel: ChannelKind;
  externalSessionId: string;
  externalMessageId: string;
  senderUserId?: string;
  text: string;
  raw?: unknown;
}

export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  onInbound(handler: (message: InboundEnvelope) => Promise<void>): void;
  sendText(input: { agentId: string; sessionId: string; text: string; replyToExternalMessageId?: string }): Promise<void>;
  sendConfirmation(input: { agentId: string; sessionId: string; confirmationId: string; text: string }): Promise<void>;
}

// MVP 暂不调用该接口；保留给后续流式卡片、SSE、终端增量输出。
export interface StreamingReplyPort {
  begin(input: { agentId: string; sessionId: string; traceId: string }): Promise<{ streamId: string }>;
  append(input: { streamId: string; delta: string }): Promise<void>;
  complete(input: { streamId: string; finalText: string }): Promise<void>;
  fail(input: { streamId: string; reason: string }): Promise<void>;
}
```

```typescript
export interface ToolDefinition {
  name: string;
  description: string;
  risk: ToolRisk;
  parameters: Record<string, unknown>;
  timeoutMs?: number;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolContext {
  agentId: string;
  sessionId: string;
  traceId: string;
  workspaceRoot: string;
  requesterUserId?: string;
}
```

---

### Task 1: 基础项目骨架

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `src/index.ts`
- Create: `tests/common/smoke.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/common/smoke.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';

describe('common smoke', () => {
  it('exports main entrypoint', async () => {
    const mod = await import('../../src/index.js');
    expect(mod.main).toBeTypeOf('function');
  });
});
```

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/common/smoke.test.ts`

Expected: FAIL，报错包含 `Cannot find module '../../src/index.js'` 或依赖未安装。

- [ ] **Step 3: 写最小工程**

`package.json`:
```json
{
  "name": "gangdann",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "bin": { "gangdann": "./dist/index.js" },
  "scripts": { "build": "tsc -p tsconfig.json", "test": "vitest run", "dev": "tsx src/index.ts" },
  "dependencies": { "@larksuiteoapi/node-sdk": "^1.49.0", "sql.js": "^1.12.0", "commander": "^12.1.0", "openai": "^4.104.0", "zod": "^3.25.0" },
  "devDependencies": { "@types/node": "^20.19.0", "tsx": "^4.20.0", "typescript": "^5.8.0", "vitest": "^1.6.0" }
}
```

`tsconfig.json`:
```json
{
  "compilerOptions": { "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "rootDir": ".", "outDir": "dist", "strict": true, "esModuleInterop": true, "skipLibCheck": true, "types": ["node", "vitest/globals"] },
  "include": ["src/**/*.ts", "tests/**/*.ts", "vitest.config.ts"]
}
```

`vitest.config.ts`:
```typescript
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { globals: true, restoreMocks: true, testTimeout: 10000 } });
```

`src/index.ts`:
```typescript
export async function main(argv = process.argv): Promise<void> {
  if (argv.includes('--version')) console.log('0.1.0');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
```

- [ ] **Step 4: 验证通过**

Run: `npm install`

Expected: PASS。

Run: `npx vitest run tests/common/smoke.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts src/index.ts tests/common/smoke.test.ts
git commit -m "feat: initialize gangdann project skeleton"
```

---

### Task 2: 配置加载与 Agent 解析

**Files:**
- Create: `src/common/config.ts`
- Create: `tests/common/config.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/common/config.test.ts`:
```typescript
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveAgent, validateConfig } from '../../src/common/config.js';

function configFile(data: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), 'gangdann-config-')), 'config.json');
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

describe('config loader', () => {
  it('resolves model, limits, tools, approvers, and workspace by agent id', () => {
    const file = configFile({ models: { fast: { provider: 'openai-compatible', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-test', model: 'gpt-test' } }, defaultModel: 'fast', agents: [{ id: 'main', tools: ['file.read'], skills: ['daily-assistant'], approverUserIds: ['ou_1'] }] });
    const resolved = resolveAgent(loadConfig(file), 'main');
    expect(resolved.modelRef).toBe('fast');
    expect(resolved.model.model).toBe('gpt-test');
    expect(resolved.tools).toEqual(['file.read']);
    expect(resolved.skills).toEqual(['daily-assistant']);
    expect(resolved.approverUserIds).toEqual(['ou_1']);
    expect(resolved.turnTimeoutSeconds).toBe(180);
  });

  it('validates uniqueness and references', () => {
    const file = configFile({ models: { fast: { provider: 'openai-compatible', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-test', model: 'gpt-test' } }, agents: [
      { id: 'a', model: 'missing', feishuBot: { appId: 'cli_dup', appSecret: 'secret-a', botOpenId: 'ou_bot_a' }, tools: ['bad.tool'] },
      { id: 'a', model: 'fast', feishuBot: { appId: 'cli_dup', appSecret: 'secret-b', botOpenId: 'ou_bot_b' }, approverUserIds: [''] }
    ] });
    expect(validateConfig(loadConfig(file))).toEqual(expect.arrayContaining([
      'agent id 重复: a',
      'agent "a" 引用未知 model: missing',
      '飞书 appId 重复绑定: cli_dup',
      'agent "a" 配置未知工具: bad.tool',
      'agent "a" 配置了空审批用户 ID'
    ]));
  });
});
```

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/common/config.test.ts`

Expected: FAIL，报错包含 `Cannot find module '../../src/common/config.js'`。

- [ ] **Step 3: 写配置域实现**

`src/common/config.ts` 必须导出：

```typescript
export const KNOWN_TOOLS = ['bash', 'file.read', 'file.write', 'search', 'feishu.doc.search', 'feishu.doc.read', 'memory.search', 'memory.write', 'memory.reindex', 'agent.run'] as const;
export interface ResolvedAgentConfig { id: string; modelRef: string; model: { provider: string; baseUrl: string; apiKey: string; model: string; timeoutSeconds?: number }; tools: string[]; skills: string[]; approverUserIds: string[]; workspaceRoot: string; feishuBot?: { appId: string; appSecret: string; botOpenId: string }; turnTimeoutSeconds: number; maxTurnIterations: number; maxChildAgentConcurrency: number; toolTimeoutSeconds: number; }
export function loadConfig(path?: string): Config;
export function resolveAgent(config: Config, agentId: string): ResolvedAgentConfig;
export function validateConfig(config: Config): string[];
```

实现要求：使用 Zod；支持配置示例中的 `models`、`limits`、`agents`、`agents[].skills` 结构；默认 limits 为 confirmation 10 分钟、turn 180 秒、max iterations 20、worker concurrency 4、child concurrency 2、tool timeout 60 秒；`agent.model` 优先，否则 `defaultModel`；不支持配置 `workspaceRoot`，由 `~/.gangdann/workspaces/<agent_id>` 约定生成；第一期 `model.apiKey` 和 `feishuBot.appSecret` 直接读取配置文件；`feishuBot.appId` 必须唯一且绑定到唯一 `agentId`；所有错误返回中文字符串，不在 `validateConfig()` 中抛异常。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/common/config.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/common/config.ts tests/common/config.test.ts
git commit -m "feat: add agent-scoped config loader"
```

---
### Task 3: Agent 工作区与沙箱边界

**Files:**
- Create: `src/common/workspace.ts`
- Create: `src/common/sandbox.ts`
- Create: `tests/common/workspace.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/common/workspace.test.ts`:
```typescript
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureAgentWorkspace } from '../../src/common/workspace.js';
import { WorkspaceSandbox } from '../../src/common/sandbox.js';

describe('agent workspace boundary', () => {
  it('creates the spec-defined workspace files and folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-ws-'));
    const workspace = ensureAgentWorkspace({ agentId: 'main', root });
    expect(readFileSync(join(workspace, 'agent.md'), 'utf-8')).toContain('gangdann');
    expect(readFileSync(join(workspace, 'memory.md'), 'utf-8')).toContain('# Memory');
    expect(readFileSync(join(workspace, 'memory.md'), 'utf-8')).toContain('## 用户偏好');
  });

  it('blocks traversal and symlink escapes on platforms that allow symlink creation', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gangdann-safe-'));
    const outside = mkdtempSync(join(tmpdir(), 'gangdann-out-'));
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    const sandbox = new WorkspaceSandbox(workspace);
    expect(sandbox.resolve('note.txt').ok).toBe(true);
    expect(sandbox.resolve('../outside.txt').ok).toBe(false);

    if (process.platform === 'win32') return;
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'secret-link.txt'));
    expect(sandbox.resolve('secret-link.txt').ok).toBe(false);
  });
});
```

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/common/workspace.test.ts`

Expected: FAIL，报错包含 workspace/sandbox 模块不存在。

- [ ] **Step 3: 写 workspace 和 sandbox**

`ensureAgentWorkspace({ agentId, root? })` 默认 root 为 `~/.gangdann/workspaces/<agent_id>`；创建 `agent.md`、`memory.md`、`sessions/`、`logs/`、`skills/`。`WorkspaceSandbox.resolve(path)` 必须 realpath 检查已存在路径，阻断 `..` 和 symlink escape。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/common/workspace.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/common/workspace.ts src/common/sandbox.ts tests/common/workspace.test.ts
git commit -m "feat: add agent workspace boundary"
```

---

### Task 4: SQLite 产品状态存储

**Files:**
- Create: `src/common/schema.ts`
- Create: `src/common/database.ts`
- Create: `tests/common/database.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/common/database.test.ts` 必须用 `:memory:` 数据库验证：
- migration 后存在 `agents`、`sessions`、`messages`、`confirmations`、`memory_chunks` 和 FTS 表。
- 不存在 `turns`、`workers`、`settings`、`tool_calls`。
- `createOrGetSession()` 对同一 `agent_id + channel + external_id` 幂等。
- messages、confirmations、memory search 都按 `agent_id` 隔离。`role = "tool"` 的 message 必须保存 `tool_call_id` 和 `tool_name`。confirmation 必须保存 `tool_call_id`、`tool_name` 和 `expires_at`。

数据库使用 sql.js (WASM SQLite)。测试中用 `await initSqlJs()` 初始化 SQL 模块，`new SQL.Database()` 建内存数据库。所有 repo 函数接收 `SQL.Database` 实例作为第一个参数；`db.run(sql, params)` 执行写操作，`db.exec(sql)` 执行 schema migration，`db.prepare(sql)` 创建 prepared statement。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/common/database.test.ts`

Expected: FAIL，报错包含 database/schema 模块不存在。

- [ ] **Step 3: 写数据库模块**

`src/common/schema.ts` 提供 `migrate(db)`。`src/common/database.ts` 提供：

```typescript
import type { Database } from 'sql.js';
export function openStateDatabase(path: string): Promise<Database>;
export function upsertAgent(db: Database, input: { agentId: string; feishuAppId?: string; modelId: string; workspaceRoot: string }): void;
export function createOrGetSession(db: Database, input: { agentId: string; channel: string; externalId: string }): SessionRecord;
export function appendMessage(db: Database, input: { agentId: string; sessionId: string; role: string; content: string; toolCallId?: string; toolName?: string; externalMessageId?: string }): MessageRecord;
export function listMessages(db: Database, agentId: string, sessionId: string, limit: number): MessageRecord[];
export function createConfirmation(db: Database, ...): ConfirmationRecord;
export function resolveConfirmation(db: Database, ...): ConfirmationRecord;
export function replaceMemoryChunks(db: Database, agentId: string, chunks: MemoryChunkInput[]): void;
export function searchMemory(db: Database, agentId: string, query: string, limit: number): MemoryChunkRecord[];
```

实现可以用类 `StateStore` 包装，但公开能力必须覆盖以上行为。FTS 查询必须先按 `agent_id` 限定候选，避免跨 Agent 泄露。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/common/database.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/common/schema.ts src/common/database.ts tests/common/database.test.ts
git commit -m "feat: add sqlite product state store"
```

---

### Task 5: JSONL 审计日志

**Files:**
- Create: `src/common/audit.ts`
- Create: `tests/common/audit.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/common/audit.test.ts` 验证：
- `appendAuditEvent()` 写 JSONL 到 `<workspace>/logs/session-<sessionId>.jsonl`。
- `category: 'conversation'` 可被 `readConversation()` 单独读取。
- `readTrace()` 返回 conversation + trace 的完整事件。
- 事件支持 `traceId`、`parentTraceId`，用于 worker/subagent 关联。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/common/audit.test.ts`

Expected: FAIL，报错包含 audit 模块不存在。

- [ ] **Step 3: 写审计端口**

定义：

```typescript
export type AuditCategory = 'conversation' | 'trace';
export interface AuditEvent { ts: string; category: AuditCategory; eventType: string; agentId: string; sessionId?: string; traceId?: string; parentTraceId?: string; summary: string; data?: Record<string, unknown>; }
export class AuditLog { append(event: AuditEvent): void; readConversation(sessionId: string): AuditEvent[]; readTrace(sessionId: string): AuditEvent[]; }
```

不得记录 API key、飞书 app secret、完整 Authorization header。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/common/audit.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/common/audit.ts tests/common/audit.test.ts
git commit -m "feat: add jsonl audit log"
```

---

### Task 6: Runtime Channel 契约

**Files:**
- Create: `src/runtime/channel.ts`
- Create: `src/runtime/local-channel.ts`
- Create: `tests/runtime/channel.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/runtime/channel.test.ts` 验证：
- `LocalReplChannel.inject('hello')` 产生 `InboundEnvelope`。
- envelope 包含 `agentId`、`channel: 'local_repl'`、`externalSessionId: 'local:<agentId>'`。
- `sendText()` 收集回复，便于 CLI 和 runtime 测试。
- `LocalReplChannel` 必须实现 `sendConfirmation()`，测试断言确认提示被记录。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/runtime/channel.test.ts`

Expected: FAIL，报错包含 runtime channel 模块不存在。

- [ ] **Step 3: 写 ChannelPort 与 LocalReplChannel**

`src/runtime/channel.ts` 固定 `InboundEnvelope`、`ChannelPort` 和预留的 `StreamingReplyPort` 接口。`sendConfirmation()` 是必填方法；MVP 中 `LocalReplChannel` 和 `FeishuChannel` 都必须实现，不能 no-op。`StreamingReplyPort` 只定义类型，不接入 Runtime 执行路径。`src/runtime/local-channel.ts` 只做内存 channel，不直接读 stdin；stdin/stdout 在 CLI 任务实现。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/runtime/channel.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/runtime/channel.ts src/runtime/local-channel.ts tests/runtime/channel.test.ts
git commit -m "feat: add runtime channel contract"
```

---

### Task 7: Runtime 收件箱与 Worker 锁

**Files:**
- Create: `src/runtime/sessions.ts`
- Create: `src/runtime/inbox.ts`
- Create: `src/runtime/worker-locks.ts`
- Create: `tests/runtime/session-worker.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/runtime/session-worker.test.ts` 验证：
- `resolveSessionForInbound()` 根据 `agentId + channel + externalSessionId` 创建/复用 session。
- `SessionInbox` 将 follow-up/steer 消息在下一 turn 开始时一次 drain。
- `WorkerLocks` 保证同一 `agent_id + session_id` 同时最多一个 active worker。
- lock 状态不写入 SQLite。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/runtime/session-worker.test.ts`

Expected: FAIL，报错包含 sessions/inbox/worker-locks 模块不存在。

- [ ] **Step 3: 写 session、inbox、lock**

`resolveSessionForInbound(store, envelope)` 只处理 session 映射，不执行 agent loop。`SessionInbox` 暴露 `enqueue()`、`drain()`、`size()`。`WorkerLocks.acquire(agentId, sessionId)` 返回 worker handle；`release(handle)` 释放。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/runtime/session-worker.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/runtime/sessions.ts src/runtime/inbox.ts src/runtime/worker-locks.ts tests/runtime/session-worker.test.ts
git commit -m "feat: add session inbox and worker locks"
```

---
### Task 8: Agent Prompt 与上下文组装

**Files:**
- Create: `src/agent/protocol.ts`
- Create: `src/agent/context.ts`
- Create: `src/agent/prompt.ts`
- Create: `tests/agent/prompt-context.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/agent/prompt-context.test.ts` 验证：
- prompt 包含内置规则、当前 Agent 的 `agent.md`、最近 session messages、memory snippets。
- prompt 不包含其他 Agent 的 memory。
- `AgentMessage`、`ModelTurnOutput`、`ToolCallRequest` 类型满足 Agent loop 后续需要。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/agent/prompt-context.test.ts`

Expected: FAIL，报错包含 agent protocol/prompt/context 模块不存在。

- [ ] **Step 3: 写 Agent prompt/context 基础接口**

`src/agent/protocol.ts` 定义：

```typescript
export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';
export interface AgentMessage { role: AgentMessageRole; content: string; name?: string; toolCallId?: string; }
export interface ToolCallRequest { id: string; name: string; arguments: Record<string, unknown>; }
export type ModelTurnOutput = { kind: 'message'; content: string } | { kind: 'tool_calls'; content?: string; calls: ToolCallRequest[] };
```

`context.ts` 负责加载 SQLite messages 和 memory snippets；`prompt.ts` 负责组合内置规则、`agent.md`、session context 和 memory。模型接入不放在 `src/agent`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/prompt-context.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/protocol.ts src/agent/context.ts src/agent/prompt.ts tests/agent/prompt-context.test.ts
git commit -m "feat: add agent prompt and context builder"
```

---

### Task 9: Model Provider 与 OpenAI-compatible 适配器

**Files:**
- Create: `src/model/provider.ts`
- Create: `src/model/openai-compatible.ts`
- Create: `tests/model/model-provider.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/model/model-provider.test.ts` 验证：
- `OpenAICompatibleModel` 通过注入 fake transport 验证 request 使用 `models[agent.model || defaultModel]` 的 `baseUrl`、`apiKey`、`model`。
- 工具 schema 被传入模型请求。
- 模型 adapter 支持 timeout，超时时抛出规范化 `ModelTimeoutError`。
- HTTP/network/schema 失败被包装成规范化 `ModelCallError`，错误摘要不包含 API key。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/model/model-provider.test.ts`

Expected: FAIL，报错包含 model provider 模块不存在。

- [ ] **Step 3: 写模型适配层**

`src/model/provider.ts` 定义：

```typescript
import type { AgentMessage, ModelTurnOutput } from '../agent/protocol.js';
export interface ChatModel { complete(input: { messages: AgentMessage[]; tools: unknown[]; signal?: AbortSignal }): Promise<ModelTurnOutput>; }
// MVP 暂不实现 stream()；先固定事件类型，后续模型 adapter 可扩展。
export type ModelStreamEvent = { type: 'text_delta'; delta: string } | { type: 'tool_call'; call: unknown } | { type: 'done' };
export class ModelCallError extends Error { readonly code?: string; readonly status?: number; }
export class ModelTimeoutError extends Error { readonly timeoutMs: number; }
```

`src/model/openai-compatible.ts` 实现 OpenAI-compatible Chat Completions adapter。该模块负责不同模型供应商和协议适配，Agent 层只依赖 `ChatModel`。本任务只实现非流式 `complete()`；`ModelStreamEvent` 作为后续扩展类型保留。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/model/model-provider.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/model tests/model/model-provider.test.ts
git commit -m "feat: add model provider adapter"
```

---
### Task 10: 工具注册与安全评估

**Files:**
- Create: `src/tools/tools.ts`
- Create: `src/tools/safety.ts`
- Create: `tests/tools/tools-safety.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/tools-safety.test.ts` 验证：
- Tool registry 只向模型暴露 Agent allowlist 中存在的工具。
- readonly 工具 `allow`。
- write/high_risk 工具有 approver 时 `confirm`。
- write/high_risk 没有 approver 时 `deny`。
- 不在 Agent allowlist 的工具 `deny`。
- `runToolWithSafety()` 在 `deny` 和 `confirm` 时不调用工具 executor。
- `timeoutMs` 超时时返回规范化 tool timeout 结果，并写入 trace。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/tools-safety.test.ts`

Expected: FAIL，报错包含 tools 或 safety 模块不存在。

- [ ] **Step 3: 写工具与安全核心**

`src/tools/tools.ts` 定义 `ToolDefinition`、`ToolContext`、`ToolRegistry`、`runToolWithSafety()`；`ToolDefinition.timeoutMs` 可覆盖 `limits.toolTimeoutSeconds`。`src/tools/safety.ts` 定义：

```typescript
export type SafetyDecision =
  | { action: 'allow'; reason: string }
  | { action: 'deny'; reason: string }
  | { action: 'confirm'; reason: string; preview: string };
```

SafetyEvaluator 是唯一安全策略入口；工具内部只保留资源边界保护，不自行决定审批人。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/tools-safety.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/tools/tools.ts src/tools/safety.ts tests/tools/tools-safety.test.ts
git commit -m "feat: add tool registry and safety core"
```

---

### Task 11: 本地工作区工具

**Files:**
- Create: `src/tools/local-tools.ts`
- Create: `tests/tools/local-tools.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/local-tools.test.ts` 验证：
- `file.read` risk 为 `readonly`，读取 workspace 内文件，拒绝越界。
- `file.write` risk 为 `write`，写 workspace 内文件，拒绝越界。
- `search` risk 为 `readonly`，只返回 workspace 内文本匹配。
- `bash` risk 为 `high_risk`，工作目录固定 workspace；命令带明显越界行为时拒绝。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/local-tools.test.ts`

Expected: FAIL，报错包含 local-tools 模块不存在。

- [ ] **Step 3: 写本地工具**

`createLocalWorkspaceTools(sandbox)` 返回四个 `ToolDefinition`。所有路径参数先走 `WorkspaceSandbox.resolve()`。`bash` 使用 `child_process.spawn`，默认超时 60 秒，stdout/stderr 截断到 20KB。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/local-tools.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/tools/local-tools.ts tests/tools/local-tools.test.ts
git commit -m "feat: add sandboxed local tools"
```

---

### Task 12: 工具确认流程

**Files:**
- Create: `src/tools/confirmations.ts`
- Create: `tests/tools/confirmations.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/confirmations.test.ts` 验证：
- pending confirmation 写入 SQLite，包含 `tool_call_id`、`tool_name`、`args_json`、`expires_at`。
- 只有 Agent 配置的 `approverUserIds` 能 approve/reject。
- 非审批人确认被拒绝。
- 过期 confirmation 不能 approve。
- approve/reject 都写 JSONL trace。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/confirmations.test.ts`

Expected: FAIL，报错包含 confirmations 模块不存在。

- [ ] **Step 3: 写确认能力**

实现：

```typescript
export function requestToolConfirmation(input: { agentId: string; sessionId: string; toolCallId: string; toolName: string; args: Record<string, unknown>; requesterUserId?: string; expiresAt: string }): ConfirmationRecord;
export function resolveToolConfirmation(input: { confirmationId: string; decision: 'approved' | 'rejected'; resolverUserId: string; approverUserIds: string[] }): ConfirmationRecord;
```

确认权限基于 Agent 配置审批人，不基于当前请求发起人。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/confirmations.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/tools/confirmations.ts tests/tools/confirmations.test.ts
git commit -m "feat: add tool confirmation capability"
```

---

### Task 13: 长期记忆工具

**Files:**
- Create: `src/tools/memory.ts`
- Create: `tests/tools/memory.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/memory.test.ts` 验证：
- `parseMemoryMarkdown()` 按 Markdown heading 生成 chunks。
- `reindexMemory(agentId, memoryFile)` 将 chunks 写入 SQLite FTS。
- `memory.search` 只搜索当前 `agentId`。
- `memory.write` 追加到当前 workspace 的 `memory.md` 并触发 reindex。
- `memory.reindex` risk 为 `readonly` 或低风险重建，不修改源文件。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/memory.test.ts`

Expected: FAIL，报错包含 memory 模块不存在。

- [ ] **Step 3: 写 memory 能力**

`src/tools/memory.ts` 同时导出 parser/indexer 和三种工具 factory：`createMemorySearchTool()`、`createMemoryWriteTool()`、`createMemoryReindexTool()`。`memory.md` 是源文件，SQLite 是索引，不允许直接编辑 SQLite 作为唯一状态。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/memory.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/tools/memory.ts tests/tools/memory.test.ts
git commit -m "feat: add markdown memory capability"
```

---

### Task 14: Agent 工具调用循环

**Files:**
- Create: `src/agent/loop.ts`
- Create: `tests/agent/loop.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/agent/loop.test.ts` 用 fake model 和 fake tool 验证：
- 模型直接返回 message 时，loop 完成并持久化 assistant message。
- 模型返回 tool call 时，先 safety，再工具执行，再将带 `tool_call_id` 的 tool result 加入下一轮模型输入。
- safety deny 时工具不执行，deny 信息进入 tool result。
- safety confirm 时用当前 `ToolCallRequest.id` 创建 confirmation，保存 `tool_call_id`，返回 `waiting_confirmation`，worker 可释放。
- 超过 `maxTurnIterations` 返回 failed。
- 模型调用超时/失败时返回 failed，写 `model.timeout` 或 `model.error` trace。
- 工具调用超时/失败时生成 tool result 文本并继续让模型总结，写 `tool.timeout` 或 `tool.error` trace。
- 每轮写 JSONL trace summary。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/agent/loop.test.ts`

Expected: FAIL，报错包含 agent loop 模块不存在。

- [ ] **Step 3: 写 agent loop**

`runAgentTurn()` 输入：`agentId`、`sessionId`、`traceId`、`messages`、`model`、`tools`、`safety`、`store`、`audit`、`limits`、`toolContext`。输出：

```typescript
export type AgentTurnResult =
  | { status: 'completed'; text: string }
  | { status: 'waiting_confirmation'; confirmationId: string; prompt: string }
  | { status: 'failed'; reason: string };
```

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/loop.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/loop.ts tests/agent/loop.test.ts
git commit -m "feat: add agent tool-calling loop"
```

---
### Task 15: Runtime 调度器

**Files:**
- Create: `src/runtime/runtime.ts`
- Create: `tests/runtime/runtime.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/runtime/runtime.test.ts` 验证：
- inbound message 先持久化 messages 和 conversation audit。
- 当前 session 无 active worker 时启动 one-turn worker。
- 当前 session 有 active worker 时只进入 inbox，不并发执行第二个 worker。
- worker turn 开始时 drain inbox 批处理消息。
- completed 调用 `channel.sendText()`。
- waiting_confirmation 调用 `channel.sendConfirmation()`。
- worker 完成、失败、等待确认后释放 lock。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/runtime/runtime.test.ts`

Expected: FAIL，报错包含 runtime 调度器模块不存在。

- [ ] **Step 3: 写 runtime 编排**

`AgentRuntime` 只负责编排，不包含模型策略和工具策略。飞书 channel handler 只做入队和调度，不在事件回调中同步等待模型长耗时完成。turn/worker 生命周期写 JSONL trace，不写 SQLite worker 表。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/runtime/runtime.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/runtime/runtime.ts tests/runtime/runtime.test.ts
git commit -m "feat: add runtime orchestrator"
```

---

### Task 16: 飞书事件适配与 Channel

**Files:**
- Create: `src/channels/feishu/adapter.ts`
- Create: `src/channels/feishu/events.ts`
- Create: `src/channels/feishu/messages.ts`
- Create: `src/channels/feishu/channel.ts`
- Create: `tests/channels/feishu/channel.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/channels/feishu/channel.test.ts` 使用 fake adapter，不真实联网，验证：
- 私聊事件转 `channel: 'feishu_dm'`。
- 群聊只有 mention 当前 bot 时转 `channel: 'feishu_group'`，否则忽略。
- `appId` 对应一个固定 `agentId`，不得运行期跨 Agent 路由。
- 两个 fake bot appId 分别绑定两个 Agent，事件进入不同 workspace/session。
- 重复 `message_id` 去重。
- `sendText()` 调用 adapter `sendText(chatId, text, replyToMessageId)`。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/channels/feishu/channel.test.ts`

Expected: FAIL，报错包含 feishu 模块不存在。

- [ ] **Step 3: 写 Feishu adapter/channel**

`src/channels/feishu/adapter.ts` 定义：

```typescript
export interface FeishuAdapter {
  start(onEvent: (event: unknown) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendText(input: { chatId: string; text: string; replyToMessageId?: string }): Promise<void>;
}
```

生产实现使用 `@larksuiteoapi/node-sdk` 的 `Client`、`WSClient`、`EventDispatcher`。`FeishuChannel` 构造参数：`agentId`、`appId`、`botOpenId`、`adapter`。消息解析放在 `events.ts`，发送格式放在 `messages.ts`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/channels/feishu/channel.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/channels/feishu tests/channels/feishu/channel.test.ts
git commit -m "feat: add feishu websocket channel"
```

---

### Task 17: 飞书只读文档工具

**Files:**
- Modify: `src/channels/feishu/adapter.ts`
- Create: `src/tools/feishu-docs.ts`
- Create: `tests/tools/feishu-docs.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/feishu-docs.test.ts` 用 fake document adapter 验证：
- 当前 Agent 没有 `feishuBot` 时返回错误。
- `feishu.doc.search` risk 为 `readonly`，返回标题和 token。
- `feishu.doc.read` risk 为 `readonly`，支持 docx token；wiki node token 先解析到实际文档 token。
- 内容超过 30000 字符时截断。
- 工具只使用当前 Agent 绑定的 app，不读取其他 Agent secret。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/feishu-docs.test.ts`

Expected: FAIL，报错包含 feishu-docs 模块不存在。

- [ ] **Step 3: 写只读文档工具**

`src/tools/feishu-docs.ts` 定义 `FeishuDocumentPort`，生产实现可基于 SDK Client 或 REST endpoint。工具 factory 接收 `agentConfig` 和 document port，返回 `feishu.doc.search`、`feishu.doc.read` 两个 readonly tools。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/feishu-docs.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/channels/feishu/adapter.ts src/tools/feishu-docs.ts tests/tools/feishu-docs.test.ts
git commit -m "feat: add feishu readonly document capability"
```

---

### Task 18: 同步子 Agent 工具

**Files:**
- Create: `src/tools/subagents.ts`
- Create: `tests/tools/subagents.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/tools/subagents.test.ts` 验证：
- `agent.run` 是普通 `ToolDefinition`，risk 为 `high_risk`。
- researcher preset 只允许 readonly tools。
- general preset 继承 parent allowlist。
- child turn 使用同一 `agentId`、workspace、memory 隔离。
- child result 作为 tool result 返回，不直接调用 Channel。
- JSONL trace 包含 `parentTraceId`。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/tools/subagents.test.ts`

Expected: FAIL，报错包含 subagents 模块不存在。

- [ ] **Step 3: 写 agent.run 工具**

`createAgentRunTool()` 接收 `runAgentTurn` 依赖、当前 agent context、tool registry。MVP 只实现同步 foreground child worker；不实现后台子 Agent 和 `agent.send_message`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/tools/subagents.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/tools/subagents.ts tests/tools/subagents.test.ts
git commit -m "feat: add synchronous subagent tool"
```

---

### Task 19: 应用组装与 CLI 入口

**Files:**
- Create: `src/cli/app-factory.ts`
- Create: `src/cli/command.ts`
- Modify: `src/index.ts`
- Create: `tests/acceptance/cli.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/acceptance/cli.test.ts` 验证：
- `createCommand()` 注册 `chat --agent <agent_id>` 和 `daemon`。
- `chat` 使用 `LocalReplChannel` 并复用 `AgentRuntime`。
- `daemon` 为每个配置 `feishuBot` 的 Agent 创建独立 `FeishuChannel`。
- `appId -> agentId` 绑定来自配置文件，两个 bot 分别进入不同 Agent runtime。
- 配置校验失败时 CLI 返回可测试错误。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/acceptance/cli.test.ts`

Expected: FAIL，报错包含 cli 模块不存在。

- [ ] **Step 3: 写 application factory 和 CLI**

`app-factory.ts` 负责组装 config、state store、workspace、audit、model、tools、runtime 和 channels。`command.ts` 只处理命令参数、stdin/stdout、进程生命周期。`index.ts` 只调用 `createCommand().parseAsync(argv)`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/acceptance/cli.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/cli src/index.ts tests/acceptance/cli.test.ts
git commit -m "feat: add cli entrypoints"
```

---

### Task 20: MVP 验收场景

**Files:**
- Create: `tests/acceptance/local-agent.test.ts`
- Create: `tests/acceptance/feishu-agent.test.ts`
- Create: `tests/acceptance/security-memory.test.ts`

- [ ] **Step 1: 写失败验收测试**

`local-agent.test.ts` 验证：不接入飞书时，fake model + `LocalReplChannel` 可完成多轮 `gangdann chat --agent main` 等价对话。

`feishu-agent.test.ts` 验证：两个 fake 飞书 bot 分别映射不同 Agent；私聊和群聊 @ 可对话；群聊非 @ 不触发；两个 Agent 的模型 ID、workspace、memory、tools、approvers 隔离。

`security-memory.test.ts` 验证：readonly 工具无需确认；write/high_risk 需要审批；被拒绝工具不执行；SQLite 可恢复 sessions/messages/pending confirmations/memory search；JSONL 可读 conversation 和 trace。

- [ ] **Step 2: 验证失败**

Run: `npx vitest run tests/acceptance`

Expected: FAIL，暴露尚未接好的应用组装和验收缺口。

- [ ] **Step 3: 修通 MVP 集成**

只修集成缺口，不新增 spec 之外功能。确保：
- `gangdann chat --agent <agent_id>` 使用同一个 runtime 路径。
- `gangdann daemon` 为每个飞书 app 建立独立长连接。
- 模型失败/超时、工具失败/超时都有用户可见回复、JSONL trace 和 worker lock 释放。
- 所有 tool call 前经过 SafetyEvaluator。
- 所有 pending/resolved confirmation 写 SQLite。
- 已完成 tool call 和 safety decision 写 JSONL trace。
- 飞书文档工具保持只读。

- [ ] **Step 4: 全量验证**

Run: `npx vitest run`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

Run: `node dist/index.js --version`

Expected: 输出 `0.1.0`。

- [ ] **Step 5: 提交**

```bash
git add tests/acceptance src
git commit -m "feat: complete gangdann mvp acceptance scenarios"
```

---

## 自审清单

**Spec 覆盖：**

| Spec 需求 | 对应任务 |
| --- | --- |
| CLI daemon 与本地 REPL | Task 1, 6, 15, 19, 20 |
| 飞书长连接，不用 HTTP callback | Task 16, 19, 20 |
| 多 Agent 隔离 | Task 2, 3, 4, 8, 13, 16, 20 |
| Runtime Worker 与 one-turn worker | Task 7, 15 |
| Runtime Inbox 与 follow-up/steer 批处理 | Task 7, 15 |
| 独立模型接入层与 OpenAI-compatible 协议 | Task 9 |
| 模型失败/超时处理 | Task 9, 14, 20 |
| 工具失败/超时处理 | Task 10, 11, 14, 20 |
| 不同飞书机器人绑定不同 Agent | Task 2, 16, 19, 20 |
| 配置文件示例 | 配置文件示例章节, Task 2 |
| 自研 Agent loop 与 tool-calling | Task 14 |
| 本地 workspace 工具 | Task 11 |
| 飞书只读文档工具 | Task 17 |
| Tool Safety Evaluator | Task 10 |
| 写/高风险确认流程 | Task 12, 14, 20 |
| SQLite 产品状态 | Task 4 |
| JSONL conversation/trace 审计 | Task 5, 14, 15, 18, 20 |
| `agent.md` prompt profile | Task 3, 8 |
| `memory.md` + SQLite FTS/BM25 | Task 4, 13 |
| `agent.run` 子 Agent | Task 18 |
| MVP 验收检查 | Task 20 |

**明确排除：** Web UI、HTTP callback、飞书写文档工具、完整 skills/MCP 生命周期、后台子 Agent、`agent.send_message`、embedding memory、飞书群聊 thread 级 session、实际流式输出实现均未进入任务；流式仅保留接口扩展点。

**占位符扫描：** 未发现禁用占位表达。每个任务都有文件路径、失败测试、验证失败命令、实现边界、验证通过命令和提交命令。

**类型一致性：** `InboundEnvelope`、`ChannelPort`、`StreamingReplyPort`、`AgentMessage`、`ModelTurnOutput`、`ModelStreamEvent`、`ToolDefinition`、`ToolContext`、`SafetyDecision`、`AgentTurnResult` 在早期任务定义，后续任务沿用这些名称。

## 执行交接

计划已完成并保存到 `docs/superpowers/plans/2026-06-24-gangdann-mvp-from-spec-zh.md`。两种执行方式：

1. **Subagent-Driven（推荐）** - 每个任务派发一个新子 Agent，任务间审查，快速迭代。
2. **Inline Execution** - 在当前会话使用 executing-plans 执行，按批次设置检查点。

请选择执行方式。






















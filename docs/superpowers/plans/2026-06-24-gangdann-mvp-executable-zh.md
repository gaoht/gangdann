# gangdann MVP Implementation Plan（可执行中文计划）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建 gangdann 私有飞书聊天 Agent 系统 CLI daemon MVP，支持本地 REPL、飞书长连接、多 Agent 隔离、工具调用、安全确认、长期记忆和同步子 Agent 编排。

**Architecture:** TypeScript/Node.js CLI daemon。Channel 层统一本地 REPL 与飞书入口，Runtime 层负责 session、inbox、worker 调度，Agent 层负责 prompt、模型调用、tool-calling、安全评估和确认流程。SQLite 只保存产品状态，JSONL 保存 conversation/trace 审计；所有隔离以 `agent_id` 为核心维度。

**Tech Stack:** Node.js 20+, TypeScript 5.x, Vitest, Commander.js, Zod, better-sqlite3, OpenAI SDK, `@larksuiteoapi/node-sdk`。

---

## 计划边界

本计划替代旧版 `docs/superpowers/plans/2026-06-23-gangdann-mvp.md`。旧版覆盖面足够，但任务过大、TDD 不清晰、飞书 SDK 落地细节不足；本版把 MVP 拆成能逐步验证、能被子 Agent 独立执行的任务。

**MVP 包含：**
- `gangdann chat --agent <agent_id>` 本地 REPL。
- `gangdann daemon` 飞书长连接入口。
- 多 Agent 的 `agent.md`、`memory.md`、workspace、tools、approvers、model、sessions 隔离。
- OpenAI-compatible 模型客户端与自管 tool-calling loop。
- 本地工具：`file.read`、`file.write`、`search`、`bash`。
- 飞书只读工具：`feishu.doc.search`、`feishu.doc.read`。
- Tool Safety Evaluator、写操作/高风险确认、SQLite 状态、JSONL 审计。
- `memory.search`、`memory.write`、`memory.reindex`、同步 `agent.run`。

**MVP 不包含：** Web/Desktop UI、飞书 HTTP Callback、飞书写入类文档工具、完整 skills 安装系统、完整 MCP 生命周期、后台子 Agent、`agent.send_message`、embedding 记忆检索、飞书群聊 thread 级 session。

## 官方参考

- 飞书/Lark Node SDK：`https://github.com/larksuite/node-sdk`
- 飞书长连接：`https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/use-websocket`
- 飞书 Node SDK 回调处理：`https://open.feishu.cn/document/server-side-sdk/nodejs-sdk/handling-callbacks`

落地决策：飞书 Channel 使用 `@larksuiteoapi/node-sdk` 的 `Client`、`WSClient`、`EventDispatcher`。生产代码用 SDK adapter 包装官方 SDK；单元测试只注入 fake adapter，禁止真实联网。

## 文件结构

```text
src/
├── index.ts
├── cli/{commands.ts,runtime-factory.ts}
├── config/{defaults.ts,schema.ts,loader.ts}
├── storage/{db.ts,migrations.ts,repos/*}
├── audit/{events.ts,writer.ts,reader.ts}
├── workspace/{init.ts,sandbox.ts}
├── channel/{types.ts,local-repl.ts,feishu/*}
├── runtime/{inbox.ts,worker-manager.ts,runtime.ts}
└── agent/{types.ts,profile.ts,prompt-builder.ts,model-client.ts,loop.ts,confirmations.ts,memory/*,tools/*}
tests/
├── config/ ├── storage/ ├── audit/ ├── workspace/ ├── channel/ ├── runtime/ ├── agent/ └── e2e/
```

## 执行切片

1. **Core State:** 项目骨架、配置、workspace、SQLite、JSONL。
2. **Local Agent:** 本地 REPL、runtime、worker、prompt、模型客户端、agent loop。
3. **Tools Safety:** 工具注册、本地工具、安全评估、确认、memory、agent.run。
4. **Feishu:** 飞书长连接、路由、发送、只读文档工具、daemon 集成。

---

### Task 1: 项目骨架与测试基线

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `src/index.ts`
- Create: `tests/smoke.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/smoke.test.ts`:
```typescript
import { describe, expect, it } from 'vitest';

describe('project smoke', () => {
  it('loads CLI entry module', async () => {
    const mod = await import('../src/index.js');
    expect(mod.main).toBeTypeOf('function');
  });
});
```

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/smoke.test.ts`

Expected: FAIL，报错包含 `Cannot find module '../src/index.js'` 或依赖未安装。

- [ ] **Step 3: 写最小项目配置**

`package.json`:
```json
{
  "name": "gangdann",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "bin": { "gangdann": "./dist/index.js" },
  "scripts": { "dev": "tsx src/index.ts", "build": "tsc -p tsconfig.json", "test": "vitest run", "test:watch": "vitest" },
  "dependencies": { "@larksuiteoapi/node-sdk": "^1.49.0", "better-sqlite3": "^11.10.0", "commander": "^12.1.0", "openai": "^4.104.0", "zod": "^3.25.0" },
  "devDependencies": { "@types/better-sqlite3": "^7.6.13", "@types/node": "^20.19.0", "tsx": "^4.20.0", "typescript": "^5.8.0", "vitest": "^1.6.0" }
}
```

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": ".",
    "outDir": "dist",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "declaration": true,
    "sourceMap": true,
    "types": ["node", "vitest/globals"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts", "vitest.config.ts"],
  "exclude": ["node_modules", "dist"]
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
  main().catch((err) => { console.error(err); process.exitCode = 1; });
}
```

- [ ] **Step 4: 验证通过**

Run: `npm install`

Expected: PASS。

Run: `npx vitest run tests/smoke.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts src/index.ts tests/smoke.test.ts
git commit -m "feat: initialize gangdann typescript project"
```

---

### Task 2: 配置加载与校验

**Files:**
- Create: `src/config/defaults.ts`
- Create: `src/config/schema.ts`
- Create: `src/config/loader.ts`
- Create: `tests/config/loader.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/config/loader.test.ts`:
```typescript
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveAgentConfig, validateConfig } from '../../src/config/loader.js';

function writeConfig(content: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), 'gangdann-config-')), 'config.json');
  writeFileSync(file, JSON.stringify(content, null, 2));
  return file;
}

describe('config loader', () => {
  it('loads models and resolves agent defaults', () => {
    const file = writeConfig({ models: { fast: { baseUrl: 'https://api.example.test/v1', apiKeyEnv: 'OPENAI_API_KEY', model: 'gpt-test' } }, defaultModel: 'fast', agents: [{ id: 'main', tools: ['file.read'], approverUserIds: ['ou_1'] }] });
    const agent = resolveAgentConfig(loadConfig(file), 'main');
    expect(agent.model).toBe('fast');
    expect(agent.tools).toEqual(['file.read']);
    expect(agent.turnTimeoutSeconds).toBe(180);
  });

  it('reports duplicate agents, duplicate feishu apps, invalid models, and invalid tools', () => {
    const file = writeConfig({ models: { fast: { baseUrl: 'https://api.example.test/v1', apiKeyEnv: 'OPENAI_API_KEY', model: 'gpt-test' } }, agents: [
      { id: 'main', model: 'missing', feishuBot: { appId: 'cli_same', appSecretEnv: 'A_SECRET' }, tools: ['unknown.tool'] },
      { id: 'main', model: 'fast', feishuBot: { appId: 'cli_same', appSecretEnv: 'B_SECRET' }, tools: [] }
    ] });
    expect(validateConfig(loadConfig(file))).toEqual(expect.arrayContaining([
      'agent id 重复: main',
      'agent "main" 引用未知 model: missing',
      '飞书 appId 重复绑定: cli_same',
      'agent "main" 配置未知工具: unknown.tool',
    ]));
  });
});
```

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/config/loader.test.ts`

Expected: FAIL，报错包含 `Cannot find module '../../src/config/loader.js'`。

- [ ] **Step 3: 写配置实现**

`src/config/defaults.ts`:
```typescript
export const GANGDANN_HOME = '.gangdann';
export const CONFIG_FILE = 'config.json';
export const STATE_DB_FILE = 'state.db';
export const KNOWN_TOOLS = ['file.read', 'file.write', 'search', 'bash', 'memory.search', 'memory.write', 'memory.reindex', 'feishu.doc.search', 'feishu.doc.read', 'agent.run'] as const;
export const DEFAULT_LIMITS = { confirmationTimeoutMinutes: 10, turnTimeoutSeconds: 180, maxTurnIterations: 20, maxWorkerConcurrency: 4, maxChildAgentConcurrency: 2 } as const;
```

`src/config/schema.ts`:
```typescript
import { z } from 'zod';

export const ModelConfigSchema = z.object({ baseUrl: z.string().url(), apiKeyEnv: z.string().min(1), model: z.string().min(1) });
export type ModelConfig = z.infer<typeof ModelConfigSchema>;
export const FeishuBotConfigSchema = z.object({ appId: z.string().min(1), appSecretEnv: z.string().min(1) });
export type FeishuBotConfig = z.infer<typeof FeishuBotConfigSchema>;
export const AgentConfigSchema = z.object({ id: z.string().min(1), model: z.string().min(1).optional(), turnTimeoutSeconds: z.number().positive().optional(), maxTurnIterations: z.number().int().positive().optional(), maxChildAgentConcurrency: z.number().int().positive().optional(), workspaceRoot: z.string().min(1).optional(), feishuBot: FeishuBotConfigSchema.optional(), tools: z.array(z.string()).optional(), approverUserIds: z.array(z.string().min(1)).optional(), skills: z.array(z.string()).optional() });
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export const ConfigSchema = z.object({ models: z.record(ModelConfigSchema), defaultModel: z.string().min(1).optional(), agents: z.array(AgentConfigSchema), limits: z.object({ confirmationTimeoutMinutes: z.number().positive().optional(), turnTimeoutSeconds: z.number().positive().optional(), maxTurnIterations: z.number().int().positive().optional(), maxWorkerConcurrency: z.number().int().positive().optional(), maxChildAgentConcurrency: z.number().int().positive().optional() }).optional() });
export type Config = z.infer<typeof ConfigSchema>;
export type ResolvedAgentConfig = AgentConfig & { model: string; turnTimeoutSeconds: number; maxTurnIterations: number; maxChildAgentConcurrency: number; tools: string[]; approverUserIds: string[]; skills: string[] };
```

`src/config/loader.ts`:
```typescript
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_FILE, DEFAULT_LIMITS, GANGDANN_HOME, KNOWN_TOOLS } from './defaults.js';
import { ConfigSchema, type Config, type ResolvedAgentConfig } from './schema.js';

export function defaultConfigPath(): string { return join(homedir(), GANGDANN_HOME, CONFIG_FILE); }
export function loadConfig(filePath = defaultConfigPath()): Config { return ConfigSchema.parse(JSON.parse(readFileSync(filePath, 'utf-8'))); }
export function resolveAgentConfig(config: Config, agentId: string): ResolvedAgentConfig {
  const agent = config.agents.find((item) => item.id === agentId);
  if (!agent) throw new Error(`未配置 agent: ${agentId}`);
  const limits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
  const model = agent.model ?? config.defaultModel;
  if (!model) throw new Error(`agent "${agentId}" 未指定 model，且未配置 defaultModel`);
  return { ...agent, model, turnTimeoutSeconds: agent.turnTimeoutSeconds ?? limits.turnTimeoutSeconds, maxTurnIterations: agent.maxTurnIterations ?? limits.maxTurnIterations, maxChildAgentConcurrency: agent.maxChildAgentConcurrency ?? limits.maxChildAgentConcurrency, tools: agent.tools ?? [], approverUserIds: agent.approverUserIds ?? [], skills: agent.skills ?? [] };
}
export function validateConfig(config: Config): string[] {
  const errors: string[] = [];
  const agentIds = new Set<string>();
  const appIds = new Set<string>();
  const knownTools = new Set<string>(KNOWN_TOOLS);
  for (const agent of config.agents) {
    if (agentIds.has(agent.id)) errors.push(`agent id 重复: ${agent.id}`);
    agentIds.add(agent.id);
    const model = agent.model ?? config.defaultModel;
    if (!model) errors.push(`agent "${agent.id}" 未指定 model，且未配置 defaultModel`);
    if (model && !config.models[model]) errors.push(`agent "${agent.id}" 引用未知 model: ${model}`);
    if (agent.feishuBot) { if (appIds.has(agent.feishuBot.appId)) errors.push(`飞书 appId 重复绑定: ${agent.feishuBot.appId}`); appIds.add(agent.feishuBot.appId); }
    for (const tool of agent.tools ?? []) if (!knownTools.has(tool)) errors.push(`agent "${agent.id}" 配置未知工具: ${tool}`);
  }
  return errors;
}
```

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/config/loader.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/config tests/config
git commit -m "feat: add config schema and validation"
```

---
### Task 3: Workspace 初始化与路径沙箱

**Files:**
- Create: `src/workspace/init.ts`
- Create: `src/workspace/sandbox.ts`
- Create: `tests/workspace/init.test.ts`
- Create: `tests/workspace/sandbox.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/workspace/init.test.ts` 验证 `ensureWorkspace('main', root)` 创建 `agent.md`、`memory.md`、`sessions/`、`logs/`、`skills/`，且模板包含中文助手说明。

`tests/workspace/sandbox.test.ts` 验证 workspace 内路径允许、`../outside.txt` 拒绝、指向 workspace 外部的 symlink 拒绝。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/workspace`

Expected: FAIL，报错包含 workspace 模块不存在。

- [ ] **Step 3: 写实现**

`src/workspace/init.ts` 创建目录和默认文件；默认 `agent.md` 包含“你是 gangdann AI 助手”；默认 `memory.md` 包含 `# Memory`、`## 用户偏好`、`## 重要上下文`。

`src/workspace/sandbox.ts` 提供：

```typescript
export type SandboxResult = { ok: true; path: string } | { ok: false; reason: string };
export class PathSandbox { constructor(workspaceRoot: string); resolve(inputPath: string): SandboxResult; getRoot(): string; }
```

实现要求：构造时 `realpathSync(workspaceRoot)`；相对路径基于 root 解析；已存在路径必须 `realpathSync` 后再检查；不存在路径检查规范化绝对路径；越界返回 `{ ok: false, reason }`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/workspace`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/workspace tests/workspace
git commit -m "feat: add agent workspace and path sandbox"
```

---

### Task 4: SQLite 状态存储

**Files:**
- Create: `src/storage/migrations.ts`
- Create: `src/storage/db.ts`
- Create: `src/storage/repos/agents.ts`
- Create: `src/storage/repos/sessions.ts`
- Create: `src/storage/repos/messages.ts`
- Create: `src/storage/repos/confirmations.ts`
- Create: `src/storage/repos/memory-chunks.ts`
- Create: `tests/storage/storage.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/storage/storage.test.ts` 必须用 `new Database(':memory:')` 验证：
- `migrate(db)` 创建表。
- `upsertAgent()` 后可通过 `getAgentByFeishuAppId()` 查到 `agent_id`。
- `createOrGetSession()` 对同一 `agent_id + channel + external_id` 幂等。
- `appendMessage()` 和 `listMessages()` 能持久化消息。
- `createConfirmation()` 和 `resolveConfirmation()` 能保存 pending/resolved 状态。
- `replaceMemoryChunks()` 和 `searchMemory()` 按 `agent_id` 搜索，不跨 Agent 返回。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/storage/storage.test.ts`

Expected: FAIL，报错包含 storage 模块不存在。

- [ ] **Step 3: 写 migrations 和 repo**

`src/storage/migrations.ts` 必须创建：
- `agents(agent_id primary key, feishu_app_id unique nullable, model_id, created_at, updated_at)`
- `sessions(session_id primary key, agent_id, channel, external_id, status, created_at, updated_at, unique(agent_id, channel, external_id))`
- `messages(message_id primary key, agent_id, session_id, role, content, external_message_id nullable, created_at)`
- `confirmations(confirmation_id primary key, agent_id, session_id, tool_name, args_json, status, requested_by_user_id, resolved_by_user_id nullable, expires_at, created_at, resolved_at nullable)`
- `memory_chunks(rowid implicit, agent_id, source, heading, content, updated_at)`
- `memory_chunks_fts` 使用 FTS5，支持 BM25 排序。

禁止创建 `turns`、`workers`、`settings`、`tool_calls` 表。repo 文件只暴露测试需要的窄函数，保持 SQLite 为状态来源。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/storage/storage.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/storage tests/storage
git commit -m "feat: add sqlite state storage"
```

---

### Task 5: JSONL 审计日志

**Files:**
- Create: `src/audit/events.ts`
- Create: `src/audit/writer.ts`
- Create: `src/audit/reader.ts`
- Create: `tests/audit/audit.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/audit/audit.test.ts` 验证 `AuditWriter` 写入 conversation 和 trace 事件；`readConversationEvents(root, sessionId)` 只返回 `category === 'conversation'`；`readTraceEvents(root, sessionId)` 返回该 session 的完整 JSONL 事件。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/audit/audit.test.ts`

Expected: FAIL，报错包含 audit 模块不存在。

- [ ] **Step 3: 写 JSONL writer/reader**

`src/audit/events.ts` 定义：

```typescript
export type AuditCategory = 'conversation' | 'trace';
export interface AuditEvent { ts: string; category: AuditCategory; eventType: string; agentId: string; sessionId?: string; traceId?: string; parentTraceId?: string; summary: string; data?: Record<string, unknown>; }
```

`AuditWriter.write(event)` 写入 `<workspaceRoot>/logs/session-<sessionId>.jsonl`；无 `sessionId` 时写入 `<workspaceRoot>/logs/runtime.jsonl`。写入前创建 `logs/` 目录，每行一个 JSON 对象。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/audit/audit.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/audit tests/audit
git commit -m "feat: add jsonl audit logs"
```

---

### Task 6: Channel 抽象与本地 REPL

**Files:**
- Create: `src/channel/types.ts`
- Create: `src/channel/local-repl.ts`
- Create: `tests/channel/local-repl.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/channel/local-repl.test.ts` 验证：
- `LocalReplChannel('main').injectUserText('hello')` 触发 `onMessage()`，内容为 `hello`，`channel` 为 `local_repl`。
- `sendReply()` 把回复保存到 `sentReplies`，便于测试断言。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/channel/local-repl.test.ts`

Expected: FAIL，报错包含 channel 模块不存在。

- [ ] **Step 3: 写 Channel 接口与 LocalReplChannel**

`src/channel/types.ts` 定义：

```typescript
export type ChannelKind = 'local_repl' | 'feishu_dm' | 'feishu_group';
export interface InboundMessage { channel: ChannelKind; agentId: string; sessionExternalId: string; messageId: string; senderUserId?: string; content: string; raw?: unknown; }
export interface OutboundReply { agentId: string; sessionId: string; externalMessageId?: string; content: string; }
export interface Channel { start(): Promise<void>; stop(): Promise<void>; onMessage(handler: (message: InboundMessage) => Promise<void>): void; sendReply(reply: OutboundReply): Promise<void>; sendConfirmationPrompt?(reply: OutboundReply & { confirmationId: string }): Promise<void>; }
```

`LocalReplChannel` 只实现可测试的 channel 行为；真实 stdin/stdout loop 放到 CLI 任务。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/channel/local-repl.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/channel tests/channel
git commit -m "feat: add channel abstraction and local repl channel"
```

---

### Task 7: Runtime Inbox 与 WorkerManager

**Files:**
- Create: `src/runtime/inbox.ts`
- Create: `src/runtime/worker-manager.ts`
- Create: `tests/runtime/inbox.test.ts`
- Create: `tests/runtime/worker-manager.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/runtime/inbox.test.ts` 验证 `enqueue()` 两条 follow-up 后 `drain()` 一次取出全部，第二次为空。

`tests/runtime/worker-manager.test.ts` 验证同一 `agent_id + session_id` 同时只能 `acquire()` 一个 worker；`release()` 后可再次获取；不同 session 可并行。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/runtime/inbox.test.ts tests/runtime/worker-manager.test.ts`

Expected: FAIL，报错包含 runtime 模块不存在。

- [ ] **Step 3: 写 inbox 和 worker manager**

`SessionInbox` 暴露 `enqueue(message)`、`drain()`、`size()`。`WorkerManager.acquire(agentId, sessionId)` 返回 `{ ok: true, worker } | { ok: false, reason }`；`release(worker)` 释放 lock；不写 SQLite worker 表，只写 JSONL trace 的位置留给 Runtime。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/runtime`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/runtime tests/runtime
git commit -m "feat: add session inbox and worker manager"
```

---
### Task 8: Prompt Builder 与模型客户端

**Files:**
- Create: `src/agent/types.ts`
- Create: `src/agent/profile.ts`
- Create: `src/agent/prompt-builder.ts`
- Create: `src/agent/model-client.ts`
- Create: `tests/agent/prompt-builder.test.ts`
- Create: `tests/agent/model-client.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/agent/prompt-builder.test.ts` 验证 `buildPrompt()` 输出包含：内置安全规则、当前 Agent `agent.md`、session history、memory snippets。

`tests/agent/model-client.test.ts` 使用 fake OpenAI transport 或构造注入，验证请求 payload 包含配置中的 `baseUrl`、`apiKeyEnv`、`model`，并把工具 schema 传给 chat completion。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/prompt-builder.test.ts tests/agent/model-client.test.ts`

Expected: FAIL，报错包含 agent 模块不存在。

- [ ] **Step 3: 写 prompt builder 和 model client**

`src/agent/types.ts` 定义：

```typescript
export type AgentRole = 'system' | 'user' | 'assistant' | 'tool';
export interface AgentMessage { role: AgentRole; content: string; toolCallId?: string; name?: string; }
export interface ToolCallRequest { id: string; name: string; arguments: Record<string, unknown>; }
export type ModelResponse = { type: 'message'; content: string } | { type: 'tool_calls'; content?: string; toolCalls: ToolCallRequest[] };
export type SafetyDecision = { action: 'allow'; reason: string } | { action: 'deny'; reason: string } | { action: 'confirm'; reason: string; preview: string };
```

`profile.ts` 读取 `agent.md`；`prompt-builder.ts` 组合内置规则、profile、history、memory；`model-client.ts` 包装 OpenAI SDK，暴露 `complete(messages, tools)` 并返回规范化 `ModelResponse`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/prompt-builder.test.ts tests/agent/model-client.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/types.ts src/agent/profile.ts src/agent/prompt-builder.ts src/agent/model-client.ts tests/agent
git commit -m "feat: add prompt builder and model client"
```

---

### Task 9: Tool Registry 与 Safety Evaluator

**Files:**
- Create: `src/agent/tools/registry.ts`
- Create: `src/agent/tools/executor.ts`
- Create: `src/agent/tools/safety-evaluator.ts`
- Create: `tests/agent/tools/registry.test.ts`
- Create: `tests/agent/tools/safety-evaluator.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- allowlist 只暴露允许工具 schema。
- readonly 工具直接 `allow`。
- write/high_risk 工具有 approver 时返回 `confirm`。
- write/high_risk 无 approver 时返回 `deny`。
- 未在 Agent allowlist 中的工具返回 `deny`。
- `executeTool()` 在 `deny` 和 `confirm` 时不执行工具函数。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/tools/registry.test.ts tests/agent/tools/safety-evaluator.test.ts`

Expected: FAIL，报错包含 tools 模块不存在。

- [ ] **Step 3: 写 registry、executor、safety evaluator**

`ToolMeta` 必须包含 `name`、`description`、`parameters`、`risk: 'readonly' | 'write' | 'high_risk'`、`timeoutMs`、`execute(params, context)`。

`ToolContext` 必须包含 `agentId`、`sessionId`、`workspaceRoot`、`traceId`、`requestUserId?`。

`executeTool()` 必须先运行 `SafetyEvaluator.evaluate()`；`allow` 才执行工具；`deny` 返回拒绝消息；`confirm` 创建 pending confirmation 的接口由 Task 11 接入，当前先返回 `{ status: 'needs_confirmation' }` 风格结果并保证不执行工具。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/tools`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools tests/agent/tools
git commit -m "feat: add tool registry and safety evaluator"
```

---

### Task 10: 本地 Workspace 工具

**Files:**
- Create: `src/agent/tools/builtin/file-read.ts`
- Create: `src/agent/tools/builtin/file-write.ts`
- Create: `src/agent/tools/builtin/search.ts`
- Create: `src/agent/tools/builtin/bash.ts`
- Create: `tests/agent/tools/builtin/workspace-tools.test.ts`

- [ ] **Step 1: 写失败测试**

`tests/agent/tools/builtin/workspace-tools.test.ts` 验证：
- `file.read` risk 为 `readonly`，只能读取 workspace 内文件。
- `file.write` risk 为 `write`，只能写入 workspace 内文件。
- `search` risk 为 `readonly`，只能搜索 workspace 内文本。
- `bash` risk 为 `high_risk`，工作目录固定为 workspace；命令包含 `cd ..`、绝对越界路径、越界重定向时拒绝。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/tools/builtin/workspace-tools.test.ts`

Expected: FAIL，报错包含 builtin 工具不存在。

- [ ] **Step 3: 写四个本地工具**

所有路径参数必须通过 `PathSandbox.resolve()`。`bash` MVP 只执行非交互命令，默认超时 60 秒；执行前返回 preview 给 SafetyEvaluator；工具自身仍要做基础越界拒绝，不能只依赖确认流程。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/tools/builtin/workspace-tools.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/builtin/file-read.ts src/agent/tools/builtin/file-write.ts src/agent/tools/builtin/search.ts src/agent/tools/builtin/bash.ts tests/agent/tools/builtin
git commit -m "feat: add sandboxed workspace tools"
```

---

### Task 11: 确认流程

**Files:**
- Create: `src/agent/confirmations.ts`
- Create: `tests/agent/confirmations.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- 只有 `approverUserIds` 中的用户可以 approve/reject。
- 过期 confirmation 不能 approve。
- approve 后返回可执行信号，reject 后返回拒绝信号。
- 状态写入 SQLite confirmations，决定写入 JSONL trace。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/confirmations.test.ts`

Expected: FAIL，报错包含 confirmations 模块不存在。

- [ ] **Step 3: 写 confirmation service**

实现 `requestConfirmation()`、`resolveConfirmationDecision()`、`isApprover()`。确认权限基于 Agent 配置的审批用户 ID，不基于原请求发起人。`confirmationTimeoutMinutes` 来自配置 limits。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/confirmations.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/confirmations.ts tests/agent/confirmations.test.ts
git commit -m "feat: add confirmation workflow"
```

---

### Task 12: Memory 解析、索引与工具

**Files:**
- Create: `src/agent/memory/parser.ts`
- Create: `src/agent/memory/indexer.ts`
- Create: `src/agent/tools/builtin/memory-search.ts`
- Create: `src/agent/tools/builtin/memory-write.ts`
- Create: `src/agent/tools/builtin/memory-reindex.ts`
- Create: `tests/agent/memory/memory.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- Markdown heading 被切成 chunks。
- `memory.reindex` 将 `memory.md` 写入 `memory_chunks` FTS。
- `memory.search` 按 `agent_id` 过滤，不返回其他 Agent 记忆。
- `memory.write` 追加到 `memory.md` 并触发 reindex。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/memory/memory.test.ts`

Expected: FAIL，报错包含 memory 模块不存在。

- [ ] **Step 3: 写 memory parser/indexer/tools**

`parseMemoryMarkdown()` 输出 `{ heading, content }[]`；`reindexMemory(db, agentId, memoryFile)` 调用 `replaceMemoryChunks()`；三个工具都使用当前 `agentId` 和当前 workspace 的 `memory.md`，不能跨 Agent。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/memory/memory.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/memory src/agent/tools/builtin/memory-search.ts src/agent/tools/builtin/memory-write.ts src/agent/tools/builtin/memory-reindex.ts tests/agent/memory
git commit -m "feat: add markdown memory indexing and tools"
```

---

### Task 13: Agent Loop

**Files:**
- Create: `src/agent/loop.ts`
- Create: `tests/agent/loop.test.ts`

- [ ] **Step 1: 写失败测试**

使用 fake model client 和 fake tool，覆盖：
- 模型直接返回 message 时，loop 返回 final reply，并写 assistant message。
- 模型返回 tool call 时，loop 先跑 SafetyEvaluator，再执行工具，再把 tool result 喂回模型。
- 达到 `maxTurnIterations` 时返回失败并写 trace。
- 遇到 confirmation 时返回 `waiting_confirmation` 并不继续执行工具。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/loop.test.ts`

Expected: FAIL，报错包含 loop 模块不存在。

- [ ] **Step 3: 写 Agent Loop**

`runAgentLoop()` 输入必须包含 `agentId`、`sessionId`、`traceId`、`messages`、`prompt`、`modelClient`、`toolRegistry`、`safetyEvaluator`、`db`、`audit`、`limits`。输出类型：

```typescript
export type AgentLoopResult =
  | { status: 'completed'; finalMessage: string }
  | { status: 'waiting_confirmation'; confirmationId: string; prompt: string }
  | { status: 'failed'; reason: string };
```

assistant/tool-result 消息持久化到 SQLite messages；LLM request/response summary 写 JSONL trace，不写入 API key、app secret 或完整敏感 header。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/loop.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/loop.ts tests/agent/loop.test.ts
git commit -m "feat: add tool-calling agent loop"
```

---
### Task 14: Runtime 调度器

**Files:**
- Create: `src/runtime/runtime.ts`
- Create: `tests/runtime/runtime.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- inbound message 创建或复用 session。
- 同一 `agent_id + session_id` 有 active worker 时，新消息只进入 inbox。
- worker turn 开始时 drain 当前 inbox 批量处理。
- completed 时调用 channel `sendReply()`。
- waiting_confirmation 时调用 `sendConfirmationPrompt()`。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/runtime/runtime.test.ts`

Expected: FAIL，报错包含 runtime 调度器不存在。

- [ ] **Step 3: 写 AgentRuntime**

`AgentRuntime` 只做编排：Channel → SQLite session/messages → Inbox → WorkerManager → AgentLoop → Channel reply。飞书入口收到消息后应尽快入队并返回，模型和工具执行在 worker turn 内完成；worker/turn 生命周期写 JSONL trace，不写 SQLite worker/turn 表。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/runtime/runtime.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/runtime/runtime.ts tests/runtime/runtime.test.ts
git commit -m "feat: add agent runtime scheduler"
```

---

### Task 15: CLI 本地 REPL 集成

**Files:**
- Create: `src/cli/runtime-factory.ts`
- Create: `src/cli/commands.ts`
- Modify: `src/index.ts`
- Create: `tests/cli/commands.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- `createCli()` 注册 `chat --agent <agent_id>` 和 `daemon`。
- `chat --agent main` 通过 runtime factory 创建 `LocalReplChannel`。
- 配置错误时返回可测试错误，不直接吞掉异常。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/cli/commands.test.ts`

Expected: FAIL，报错包含 CLI 模块不存在。

- [ ] **Step 3: 写 CLI 和 runtime factory**

`runtime-factory.ts` 组装 config、db、workspace、audit、model client、tool registry、runtime deps。`commands.ts` 只处理参数、stdin/stdout 与启动/停止生命周期。`src/index.ts` 调用 `createCli().parseAsync(argv)`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/cli/commands.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/cli src/index.ts tests/cli
git commit -m "feat: add cli chat command"
```

---

### Task 16: Feishu 长连接 Channel

**Files:**
- Create: `src/channel/feishu/types.ts`
- Create: `src/channel/feishu/sdk.ts`
- Create: `src/channel/feishu/parser.ts`
- Create: `src/channel/feishu/sender.ts`
- Create: `src/channel/feishu/channel.ts`
- Create: `tests/channel/feishu/parser.test.ts`
- Create: `tests/channel/feishu/channel.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须使用 fake SDK adapter，不真实联网，覆盖：
- 私聊 `im.message.receive_v1` 转成 `channel: 'feishu_dm'`。
- 群聊只有 `@机器人` 或 mention 当前 bot 时转 inbound，否则忽略。
- `appId` 映射到正确 `agentId`。
- 重复 `message_id` 被去重。
- `sendReply()` 调用 SDK adapter 的 text message create。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/channel/feishu`

Expected: FAIL，报错包含 Feishu Channel 模块不存在。

- [ ] **Step 3: 写 SDK adapter 与 FeishuChannel**

`src/channel/feishu/sdk.ts` 定义：

```typescript
export interface FeishuSdkAdapter {
  start(handler: (event: unknown) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<void>;
}
```

生产 adapter 使用 `@larksuiteoapi/node-sdk` 的 `Client`、`WSClient`、`EventDispatcher`。`FeishuChannel` 构造参数包含 `agentId`、`appId`、`botOpenId`、adapter；不要让一个 channel 同时承载多个 agent，避免 app/agent 绑定混乱。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/channel/feishu`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/channel/feishu tests/channel/feishu
git commit -m "feat: add feishu websocket channel"
```

---

### Task 17: 飞书只读文档工具

**Files:**
- Create: `src/agent/tools/builtin/feishu-doc-search.ts`
- Create: `src/agent/tools/builtin/feishu-doc-read.ts`
- Create: `tests/agent/tools/builtin/feishu-doc-tools.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须使用 fake Feishu document client，不真实联网，覆盖：
- 当前 Agent 未绑定 `feishuBot` 时返回错误。
- `feishu.doc.search` risk 为 `readonly`，返回标题和 token。
- `feishu.doc.read` risk 为 `readonly`，支持 docx token；wiki node token 需要先解析为实际文档 token。
- 返回内容超过 30000 字符时截断并标记。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/tools/builtin/feishu-doc-tools.test.ts`

Expected: FAIL，报错包含飞书文档工具不存在。

- [ ] **Step 3: 写只读文档工具**

创建内部 `FeishuDocumentClient` 接口，生产实现基于官方 SDK 或 REST endpoint，测试注入 fake client。工具按当前 `agentId` 选择对应 `feishuBot`，不得跨 Agent 使用其他 app secret。OpenAPI URL 不分散在工具业务逻辑中。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/tools/builtin/feishu-doc-tools.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/builtin/feishu-doc-search.ts src/agent/tools/builtin/feishu-doc-read.ts tests/agent/tools/builtin/feishu-doc-tools.test.ts
git commit -m "feat: add readonly feishu document tools"
```

---

### Task 18: agent.run 同步子 Agent 工具

**Files:**
- Create: `src/agent/tools/builtin/agent-run.ts`
- Create: `tests/agent/tools/builtin/agent-run.test.ts`

- [ ] **Step 1: 写失败测试**

测试必须覆盖：
- `agent.run` risk 为 `high_risk`。
- researcher preset 只允许只读工具。
- general preset 继承父 Agent allowlist。
- child trace 包含 `parentTraceId`。
- child 最终结果作为 tool result 返回 parent，不直接调用 Channel reply。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/agent/tools/builtin/agent-run.test.ts`

Expected: FAIL，报错包含 agent-run 工具不存在。

- [ ] **Step 3: 写 agent.run**

实现同步 foreground child worker：创建 child traceId，复用当前 `agentId`、workspace、memory、model client；根据 preset 收窄 tool allowlist；调用 `runAgentLoop()`；将结果字符串返回给 parent tool call。MVP 不实现后台子 Agent 和 `agent.send_message`。

- [ ] **Step 4: 验证通过**

Run: `npx vitest run tests/agent/tools/builtin/agent-run.test.ts`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/builtin/agent-run.ts tests/agent/tools/builtin/agent-run.test.ts
git commit -m "feat: add synchronous agent run tool"
```

---

### Task 19: Daemon 集成与 MVP 验收测试

**Files:**
- Modify: `src/cli/runtime-factory.ts`
- Modify: `src/cli/commands.ts`
- Create: `tests/e2e/local-mvp.test.ts`
- Create: `tests/e2e/feishu-routing.test.ts`

- [ ] **Step 1: 写失败验收测试**

`tests/e2e/local-mvp.test.ts` 覆盖：
- 使用临时 `GANGDANN_HOME` 和 fake model client，通过 `LocalReplChannel` 完成一轮对话。
- `file.read` readonly 不需要确认。
- `file.write` 产生 pending confirmation。
- 两个 agent 的 workspace、memory、session 不互相可见。

`tests/e2e/feishu-routing.test.ts` 覆盖：
- fake Feishu SDK 同时启动两个 appId。
- appId A 路由到 agent A，appId B 路由到 agent B。
- 群聊非 mention 消息不触发 Agent。
- `daemon` 组装 FeishuChannel，但测试不真实联网。

- [ ] **Step 2: 验证测试失败**

Run: `npx vitest run tests/e2e`

Expected: FAIL，暴露尚未完成的 CLI/daemon 组装缺口。

- [ ] **Step 3: 完成 runtime factory 注册**

`runtime-factory.ts` 注册全部工具：workspace tools、memory tools、feishu doc tools、agent.run。`commands.ts` 的 `daemon` 为每个配置了 `feishuBot` 的 Agent 创建独立 Feishu SDK adapter 与 AgentRuntime；`chat` 使用 LocalReplChannel。

- [ ] **Step 4: 全量验证**

Run: `npx vitest run`

Expected: PASS。

Run: `npm run build`

Expected: PASS。

Run: `node dist/index.js --version`

Expected: 输出 `0.1.0`。

- [ ] **Step 5: 提交**

```bash
git add src/cli tests/e2e
git commit -m "feat: wire daemon and mvp acceptance tests"
```

---

## 自审清单

**Spec 覆盖：**

| Spec 需求 | 对应任务 |
| --- | --- |
| TypeScript/Node.js CLI daemon | Task 1, 15, 19 |
| `gangdann chat --agent` 本地 REPL | Task 6, 14, 15, 19 |
| 飞书长连接事件订阅 | Task 16, 19 |
| 私聊与群聊 @ 处理 | Task 16, 19 |
| 多 Agent 隔离 | Task 2, 3, 4, 12, 19 |
| OpenAI-compatible 模型 API | Task 8 |
| 自研 Agent loop tool-calling | Task 13 |
| 飞书只读文档搜索/读取 | Task 17 |
| 本地 workspace 工具 | Task 10 |
| Tool Safety Evaluator | Task 9 |
| 写操作/高风险确认 | Task 11, 13, 19 |
| SQLite 产品状态 | Task 4 |
| JSONL conversation/trace | Task 5, 13, 14 |
| `agent.md` profile | Task 3, 8 |
| `memory.md` + SQLite FTS/BM25 | Task 4, 12 |
| `agent.run` 子 Agent | Task 18 |

**占位符扫描：** 未发现禁用占位表达。每个任务都有文件、失败测试、实现边界、通过命令和提交命令。

**类型一致性：**
- Channel 全程使用 `InboundMessage`、`OutboundReply`、`Channel`。
- Agent loop 全程使用 `AgentMessage`、`ModelResponse`、`SafetyDecision`、`AgentLoopResult`。
- 工具全程使用 `ToolMeta`、`ToolContext`、`SafetyEvaluator`。
- 存储全程以 `agent_id`、`session_id` 为隔离主键，不引入 spec 排除的 `turns`、`workers`、`settings`、`tool_calls` 表。

## 执行交接

计划已完成并保存到 `docs/superpowers/plans/2026-06-24-gangdann-mvp-executable-zh.md`。两种执行方式：

1. **Subagent-Driven（推荐）** - 每个任务派发一个新子 Agent，任务间审查，快速迭代。
2. **Inline Execution** - 在当前会话使用 executing-plans 执行，按批次设置检查点。

请选择执行方式。


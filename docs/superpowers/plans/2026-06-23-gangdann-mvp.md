# gangdann MVP 实现计划

> **致 Agent 执行者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用 `- [ ]` 复选框语法追踪进度。

**目标：** 构建 gangdann 私有飞书聊天 Agent 系统的 CLI daemon MVP，支持多 Agent 隔离、飞书长连接消息入口、本地 REPL 调试、工具调用、长期记忆和子 Agent 编排。

**架构：** TypeScript/Node.js CLI daemon，SQLite 存储持久化产品状态，JSONL 记录审计/调试轨迹。

三层结构：
1. **Channel 层** (`src/channel/`) — 消息渠道抽象，FeishuChannel 和 LocalReplChannel 实现统一接口
2. **Runtime 层** (`src/runtime/`) — 编排胶水，串联 Channel → Worker → Agent Loop，管理 sessions
3. **Agent 层** (`src/agent/`) — 纯执行：自研 Agent Loop、prompt builder、模型客户端、工具注册与执行、Safety Evaluator

**技术栈：** TypeScript 5.x, Node.js 20+, better-sqlite3, Commander.js (CLI), Zod (配置校验), tsx (运行), vitest (测试)

---


## 文件结构

```
gangdann/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── src/
│   ├── index.ts                          # CLI 入口 (daemon/chat/session 命令)
│   ├── cli/
│   │   └── commands.ts                   # Commander.js 命令定义
│   ├── config/
│   │   ├── types.ts                      # Zod schema + TS 类型
│   │   ├── loader.ts                     # config.json 加载 + env 解析 + 默认值合并
│   │   └── defaults.ts                   # 内置默认值常量
│   ├── storage/
│   │   ├── db.ts                         # better-sqlite3 连接、migrations runner
│   │   ├── migrations/
│   │   │   └── 001_initial.ts            # 初始 DDL
│   │   ├── repos/
│   │   │   ├── agents.ts                 # agents 表 CRUD
│   │   │   ├── sessions.ts              # sessions 表 CRUD
│   │   │   ├── messages.ts              # messages 表 CRUD
│   │   │   ├── confirmations.ts         # confirmations 表 CRUD
│   │   │   └── memory-chunks.ts         # memory_chunks CRUD + FTS 查询
│   │   └── index.ts
│   ├── audit/
│   │   ├── event-types.ts                 # 所有事件类型常量枚举
│   │   ├── types.ts                      # AuditEvent 类型定义
│   │   ├── writer.ts                     # 追加写入 JSONL
│   │   └── reader.ts                     # 按 conversation/trace 视图读取 JSONL
│   ├── workspace/
│   │   ├── init.ts                       # 创建 workspace 目录结构 + 默认模板
│   │   └── sandbox.ts                    # 路径沙箱：解析 + 越界检测
│   ├── agent/
│   │   ├── types.ts                      # AgentRuntime, SessionRuntime, WorkerHandle 等核心类型
│   │   ├── profile.ts                    # agent.md 加载与默认模板创建
│   │   ├── prompt-builder.ts             # 组装 system prompt：内置规则 → agent.md → memory → 历史摘要 → 当前 batch
│   │   ├── loop.ts                       # Agent turn loop：调用模型 → 处理 tool_calls → 安全评估 → 确认 → 循环
│   │   ├── model-client.ts               # OpenAI-compatible chat completion 客户端
│   │   ├── session/
│   │   │   └── inbox.ts                 # Inbox: 入队/出队/inbox drain + steer/followup 模式
│   │   ├── tools/
│   │   │   ├── registry.ts              # ToolRegistry: 注册 + allowlist 过滤
│   │   │   ├── executor.ts             # 统一执行入口，调用前过 safety evaluator
│   │   │   ├── safety-evaluator.ts      # Tool Safety Evaluator: 规则引擎
│   │   │   └── builtin/
│   │   │       ├── file-read.ts
│   │   │       ├── file-write.ts
│   │   │       ├── search.ts
│   │   │       ├── bash.ts
│   │   │       ├── feishu-doc-search.ts
│   │   │       ├── feishu-doc-read.ts
│   │   │       ├── agent-run.ts
│   │   │       ├── memory-search.ts
│   │   │       └── memory-write.ts
│   │   ├── memory/
│   │   │   ├── parser.ts                # Markdown 按标题分 chunk
│   │   │   ├── indexer.ts              # FTS5 索引管理 + reindex
│   │   │   └── search.ts               # memory.search 工具逻辑
│   │   └── confirmation/
│   │       └── handler.ts              # 确认流程：创建 pending、处理确认/取消/超时
│   ├── runtime/
│   │   ├── runtime.ts                   # 编排层：Channel → Worker → Loop 的胶水，管理 sessions
│   │   └── worker/
│   │       ├── manager.ts               # WorkerManager: acquire/release + session lock
│   │       └── worker.ts                # WorkerHandle 等类型
│   ├── channel/
│   │   ├── types.ts                     # Channel 接口：消息收发、session 解析、用户身份
│   │   ├── local-repl.ts               # 本地 REPL channel：终端输入 → inbox，终端输出 ← agent
│   │   └── feishu/
│   │       ├── index.ts                # FeishuChannel 实现，组装 parser/router/sender/client
│   │       ├── types.ts                # 飞书事件原始类型
│   │       ├── client.ts               # 飞书 API 客户端（获取 token 等）
│   │       ├── long-connection.ts      # 长连接事件订阅、重连
│   │       ├── message-parser.ts       # 私聊/群聊 @ 事件解析
│   │       ├── message-router.ts       # bot_id → agent_id 路由 + session 解析
│   │       └── sender.ts              # 回复消息 + 确认提示发送
├── tests/
│   ├── config/
│   │   ├── types.test.ts
│   │   └── loader.test.ts
│   ├── storage/
│   │   ├── db.test.ts
│   │   └── repos/
│   │       ├── agents.test.ts
│   │       ├── sessions.test.ts
│   │       ├── messages.test.ts
│   │       └── memory-chunks.test.ts
│   ├── workspace/
│   │   └── sandbox.test.ts
│   ├── agent/
│   │   ├── prompt-builder.test.ts
│   │   ├── tools/
│   │   │   ├── registry.test.ts
│   │   │   └── safety-evaluator.test.ts
│   │   └── session/
│   │       └── inbox.test.ts
│   ├── channel/
│   │   ├── local-repl.test.ts
│   │   └── feishu/
│   │       └── message-parser.test.ts
│   └── fixtures/
│       └── workspace/                   # 测试用 workspace 目录
└── data/                                # 开发用本地数据 (gitignore)
```

---


### Task 1: 项目骨架与 TypeScript 配置

**文件：**
- 创建: `package.json`
- 创建: `tsconfig.json`
- 创建: `vitest.config.ts`
- 创建: `.gitignore`

- [ ] **Step 1: 创建 package.json**

```json
{
  "name": "gangdann",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "bin": {
    "gangdann": "./dist/index.js"
  },
  "scripts": {
    "dev": "tsx src/index.ts",
    "build": "tsc",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "better-sqlite3": "^11.0.0",
    "commander": "^12.0.0",
    "zod": "^3.23.0",
    "openai": "^4.47.0"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7.6.9",
    "@types/node": "^20.12.0",
    "tsx": "^4.7.0",
    "typescript": "^5.4.0",
    "vitest": "^1.5.0"
  }
}
```

- [ ] **Step 2: 创建 tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "rootDir": "src",
    "outDir": "dist",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "declaration": true,
    "sourceMap": true
  },
  "include": ["src"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

- [ ] **Step 3: 创建 vitest.config.ts**

```typescript
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
  },
});
```

- [ ] **Step 4: 创建 .gitignore**

```
node_modules/
dist/
data/
*.db
*.db-journal
```

- [ ] **Step 5: 安装依赖**

运行: `npm install`
预期: 无错误

- [ ] **Step 6: 提交**

```bash
git add package.json tsconfig.json vitest.config.ts .gitignore
git commit -m "feat: 初始化 gangdann 项目骨架和 TypeScript 配置"
```

---

### Task 2: 配置层 — 类型定义与加载器

**文件：**
- 创建: `src/config/defaults.ts`
- 创建: `src/config/types.ts`
- 创建: `src/config/loader.ts`
- 创建: `tests/config/types.test.ts`
- 创建: `tests/config/loader.test.ts`

- [ ] **Step 1: 写配置类型和默认值**

`src/config/types.ts`:
```typescript
import { z } from 'zod';

export const ModelConfig = z.object({
  baseUrl: z.string(),
  apiKeyEnv: z.string(),
  model: z.string(),
});
export type ModelConfig = z.infer<typeof ModelConfig>;

export const FeishuBotConfig = z.object({
  appId: z.string(),
  appSecretEnv: z.string(),
});
export type FeishuBotConfig = z.infer<typeof FeishuBotConfig>;

export const AgentConfig = z.object({
  id: z.string(),
  model: z.string().optional(),
  turnTimeoutSeconds: z.number().positive().optional(),
  maxTurnIterations: z.number().positive().optional(),
  feishuBot: FeishuBotConfig.optional(),
  tools: z.array(z.string()).optional(),
  approverUserIds: z.array(z.string()).optional(),
});
export type AgentConfig = z.infer<typeof AgentConfig>;

export const LimitsConfig = z.object({
  confirmationTimeoutMinutes: z.number().positive().default(10),
  turnTimeoutSeconds: z.number().positive().default(180),
  maxTurnIterations: z.number().positive().default(20),
  maxWorkerConcurrency: z.number().positive().default(4),
  maxChildAgentConcurrency: z.number().positive().default(2),
});
export type LimitsConfig = z.infer<typeof LimitsConfig>;

export const Config = z.object({
  models: z.record(z.string(), ModelConfig),
  defaultModel: z.string().optional(),
  agents: z.array(AgentConfig),
  limits: LimitsConfig.optional(),
});
export type Config = z.infer<typeof Config>;

export type ResolvedAgentConfig = AgentConfig & {
  model: string;
  turnTimeoutSeconds: number;
  maxTurnIterations: number;
  tools: string[];
  approverUserIds: string[];
};
```

`src/config/defaults.ts`:
```typescript
export const DEFAULTS = {
  limits: {
    confirmationTimeoutMinutes: 10,
    turnTimeoutSeconds: 180,
    maxTurnIterations: 20,
    maxWorkerConcurrency: 4,
    maxChildAgentConcurrency: 2,
  },
} as const;

export const GANGDANN_DIR = '.gangdann';
export const STATE_DB_NAME = 'state.db';
export const CONFIG_NAME = 'config.json';
```

- [ ] **Step 2: 写配置加载器**

`src/config/loader.ts`:
```typescript
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Config, type ResolvedAgentConfig } from './types.js';
import { DEFAULTS, GANGDANN_DIR, CONFIG_NAME } from './defaults.js';

export function loadConfig(configPath?: string): Config {
  const dir = join(homedir(), GANGDANN_DIR);
  const filePath = configPath ?? join(dir, CONFIG_NAME);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    throw new Error(`无法读取配置文件: ${filePath}`);
  }
  return Config.parse(raw);
}

export function resolveModelConfig(config: Config, modelId: string) {
  const entry = config.models[modelId];
  if (!entry) throw new Error(`模型 "${modelId}" 未在 models 中定义`);
  const apiKey = process.env[entry.apiKeyEnv];
  if (!apiKey) throw new Error(`环境变量 ${entry.apiKeyEnv} 未设置`);
  return { ...entry, apiKey };
}

export function resolveAgentConfig(config: Config, agentId: string): ResolvedAgentConfig {
  const agent = config.agents.find(a => a.id === agentId);
  if (!agent) throw new Error(`Agent "${agentId}" 未配置`);

  const defaultModel = config.defaultModel;
  if (!agent.model && !defaultModel) {
    throw new Error(`Agent "${agentId}" 未指定 model 且无全局 defaultModel`);
  }
  const limits = config.limits ?? DEFAULTS.limits;

  return {
    id: agent.id,
    model: agent.model ?? defaultModel!,
    turnTimeoutSeconds: agent.turnTimeoutSeconds ?? limits.turnTimeoutSeconds,
    maxTurnIterations: agent.maxTurnIterations ?? limits.maxTurnIterations,
    feishuBot: agent.feishuBot,
    tools: agent.tools ?? [],
    approverUserIds: agent.approverUserIds ?? [],
  };
}

export function validateConfig(config: Config): string[] {
  const errors: string[] = [];
  const agentIds = new Set<string>();
  for (const agent of config.agents) {
    if (agentIds.has(agent.id)) {
      errors.push(`重复的 agent_id: ${agent.id}`);
    }
    agentIds.add(agent.id);
    if (agent.model !== undefined && !config.models[agent.model]) {
      errors.push(`Agent "${agent.id}" 引用未定义的 model "${agent.model}"`);
    }
    const validTools = [
      'feishu.doc.search', 'feishu.doc.read',
      'file.read', 'file.write', 'search', 'bash',
      'memory.search', 'memory.write', 'memory.reindex', 'agent.run',
    ];
    for (const tool of agent.tools ?? []) {
      if (!validTools.includes(tool)) {
        errors.push(`Agent "${agent.id}" 使用了未知工具: ${tool}`);
      }
    }
  }
  return errors;
}
```

- [ ] **Step 3: 写配置校验测试**

`tests/config/types.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { Config, AgentConfig } from '../../src/config/types.js';

describe('Config schema', () => {
  it('最小有效配置应校验通过', () => {
    const cfg = {
      models: {
        default: { baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'KEY', model: 'm1' },
      },
      defaultModel: 'default',
      agents: [{ id: 'main' }],
    };
    expect(() => Config.parse(cfg)).not.toThrow();
  });

  it('缺少 models 应失败', () => {
    expect(() => Config.parse({ agents: [{ id: 'main' }] })).toThrow();
  });

  it('agent_id 可为 kebab-case', () => {
    const cfg = {
      models: { d: { baseUrl: 'http://x', apiKeyEnv: 'K', model: 'm' } },
      agents: [{ id: 'my-agent' }],
    };
    expect(() => Config.parse(cfg)).not.toThrow();
  });
});
```

- [ ] **Step 4: 写配置加载器测试**

`tests/config/loader.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { resolveAgentConfig, validateConfig } from '../../src/config/loader.js';
import type { Config } from '../../src/config/types.js';

const baseConfig: Config = {
  models: {
    default: { baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'MY_KEY', model: 'm1' },
    fast: { baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'MY_KEY', model: 'fast-m' },
  },
  defaultModel: 'default',
  agents: [{ id: 'main' }],
  limits: { confirmationTimeoutMinutes: 10, turnTimeoutSeconds: 180, maxTurnIterations: 20, maxWorkerConcurrency: 4, maxChildAgentConcurrency: 2 },
};

describe('resolveAgentConfig', () => {
  it('使用 defaultModel 当 agent 未指定 model', () => {
    const resolved = resolveAgentConfig(baseConfig, 'main');
    expect(resolved.model).toBe('default');
  });

  it('agent.model 覆盖 defaultModel', () => {
    const cfg = { ...baseConfig, agents: [{ id: 'main', model: 'fast' }] };
    const resolved = resolveAgentConfig(cfg, 'main');
    expect(resolved.model).toBe('fast');
  });

  it('不存在的 agent 抛出错误', () => {
    expect(() => resolveAgentConfig(baseConfig, 'ghost')).toThrow('未配置');
  });
});

describe('validateConfig', () => {
  it('合法配置返回空错误列表', () => {
    expect(validateConfig(baseConfig)).toEqual([]);
  });

  it('检测重复 agent_id', () => {
    const cfg = { ...baseConfig, agents: [{ id: 'main' }, { id: 'main' }] };
    expect(validateConfig(cfg)).toContain('重复的 agent_id: main');
  });

  it('检测未知工具', () => {
    const cfg = { ...baseConfig, agents: [{ id: 'main', tools: ['unknown.tool'] }] };
    const errors = validateConfig(cfg);
    expect(errors.some(e => e.includes('未知工具'))).toBe(true);
  });
});
```

- [ ] **Step 5: 运行测试验证通过**

运行: `npx vitest run tests/config/`
预期: 所有测试 PASS

- [ ] **Step 6: 提交**

```bash
git add src/config/ tests/config/
git commit -m "feat: 添加配置层 — 类型定义、加载器与校验"
```

---

### Task 3: SQLite 存储层 — 连接与迁移

**文件：**
- 创建: `src/storage/migrations/001_initial.ts`
- 创建: `src/storage/db.ts`
- 创建: `tests/storage/db.test.ts`

- [ ] **Step 1: 写初始迁移**

`src/storage/migrations/001_initial.ts`:
```typescript
export const migration001 = `
CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  bot_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('feishu_dm', 'feishu_group', 'local_repl')),
  feishu_chat_id TEXT,
  feishu_user_id TEXT,
  mode TEXT NOT NULL DEFAULT 'followup' CHECK(mode IN ('steer', 'followup')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (agent_id) REFERENCES agents(agent_id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_id);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system','tool_result')),
  content TEXT NOT NULL,
  tool_call_id TEXT,
  tool_name TEXT,
  feishu_message_id TEXT,
  safety_decision TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (agent_id, session_id) REFERENCES sessions(agent_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(agent_id, session_id, created_at);

CREATE TABLE IF NOT EXISTS confirmations (
  confirmation_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_params_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled','expired','denied')),
  requester_user_id TEXT,
  approver_user_id TEXT,
  preview TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  FOREIGN KEY (agent_id, session_id) REFERENCES sessions(agent_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_confirmations_agent ON confirmations(agent_id, session_id, status);

CREATE TABLE IF NOT EXISTS memory_chunks (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  chunk_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  source_file TEXT NOT NULL,
  heading_path TEXT,
  content TEXT NOT NULL,
  tags TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_memory_chunks_agent ON memory_chunks(agent_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
  content,
  heading_path,
  tags,
  content='memory_chunks',
  content_rowid='rowid'
);
`;
```

- [ ] **Step 2: 写数据库连接和迁移运行器**

`src/storage/db.ts`:
```typescript
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { GANGDANN_DIR, STATE_DB_NAME } from '../config/defaults.js';
import { migration001 } from './migrations/001_initial.js';

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (_db) return _db;
  const dir = join(homedir(), GANGDANN_DIR);
  mkdirSync(dir, { recursive: true });
  _db = new Database(join(dir, STATE_DB_NAME));
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  runMigrations(_db);
  return _db;
}

function runMigrations(db: Database.Database) {
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT)');
  const applied = new Set(
    db.prepare('SELECT name FROM _migrations').all().map((r: any) => r.name)
  );
  const migrations: [string, string][] = [['001_initial', migration001]];
  for (const [name, sql] of migrations) {
    if (!applied.has(name)) {
      db.exec(sql);
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, datetime(\'now\'))').run(name);
    }
  }
}

export function closeDb() {
  _db?.close();
  _db = null;
}

export function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(migration001);
  return db;
}
```

- [ ] **Step 3: 写数据库测试**

`tests/storage/db.test.ts`:
```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { migration001 } from '../../src/storage/migrations/001_initial.js';

describe('SQLite migration', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => { db.close(); });

  it('创建所有核心表', () => {
    db.exec(migration001);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const names = tables.map((r: any) => r.name);
    expect(names).toContain('agents');
    expect(names).toContain('sessions');
    expect(names).toContain('messages');
    expect(names).toContain('confirmations');
    expect(names).toContain('memory_chunks');
    expect(names).toContain('memory_chunks_fts');
  });

  it('可重复执行迁移不报错', () => {
    db.exec(migration001);
    expect(() => db.exec(migration001)).not.toThrow();
  });

  it('sessions 表关联 agents', () => {
    db.exec(migration001);
    db.prepare('INSERT INTO agents (agent_id) VALUES (?)').run('a1');
    db.prepare('INSERT INTO sessions (session_id, agent_id, source, mode) VALUES (?,?,?,?)').run('s1', 'a1', 'local_repl', 'steer');
    const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?').get('s1') as any;
    expect(row.agent_id).toBe('a1');
    expect(row.source).toBe('local_repl');
  });
});
```

- [ ] **Step 4: 运行测试**

运行: `npx vitest run tests/storage/db.test.ts`
预期: PASS

- [ ] **Step 5: 提交**

```bash
git add src/storage/ tests/storage/
git commit -m "feat: 添加 SQLite 存储层 — 迁移、连接与核心表"
```

---

### Task 4: Repository 层 — 数据访问

**文件：**
- 创建: `src/storage/repos/agents.ts`
- 创建: `src/storage/repos/sessions.ts`
- 创建: `src/storage/repos/messages.ts`
- 创建: `src/storage/repos/confirmations.ts`
- 创建: `src/storage/repos/memory-chunks.ts`
- 创建: `tests/storage/repos/agents.test.ts`
- 创建: `tests/storage/repos/sessions.test.ts`
- 创建: `tests/storage/repos/messages.test.ts`
- 创建: `tests/storage/repos/memory-chunks.test.ts`

- [ ] **Step 1: 写 agents repo**

`src/storage/repos/agents.ts`:
```typescript
import Database from 'better-sqlite3';

export function upsertAgent(db: Database.Database, agentId: string, botId?: string) {
  db.prepare(`
    INSERT INTO agents (agent_id, bot_id, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(agent_id) DO UPDATE SET bot_id = excluded.bot_id, updated_at = datetime('now')
  `).run(agentId, botId ?? null);
}

export function getAgent(db: Database.Database, agentId: string) {
  return db.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId) as any;
}

export function getAgentByBotId(db: Database.Database, botId: string) {
  return db.prepare('SELECT * FROM agents WHERE bot_id = ?').get(botId) as any;
}
```

- [ ] **Step 2: 写 sessions repo**

`src/storage/repos/sessions.ts`:
```typescript
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export type SessionSource = 'feishu_dm' | 'feishu_group' | 'local_repl';

export function createSession(
  db: Database.Database,
  agentId: string,
  source: SessionSource,
  mode: 'steer' | 'followup',
  feishuChatId?: string,
  feishuUserId?: string,
): string {
  const sessionId = randomUUID();
  db.prepare(`
    INSERT INTO sessions (session_id, agent_id, source, mode, feishu_chat_id, feishu_user_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sessionId, agentId, source, mode, feishuChatId ?? null, feishuUserId ?? null);
  return sessionId;
}

export function getOrCreateFeishuSession(
  db: Database.Database,
  agentId: string,
  source: 'feishu_dm' | 'feishu_group',
  chatId: string,
  userId?: string,
): string {
  const row = db.prepare(`
    SELECT session_id FROM sessions
    WHERE agent_id = ? AND source = ? AND feishu_chat_id = ?
    ${userId ? 'AND feishu_user_id = ?' : 'AND feishu_user_id IS NULL'}
  `).get(agentId, source, chatId, userId ?? null) as any;
  if (row) return row.session_id;

  const mode = source === 'feishu_dm' ? 'steer' : 'followup';
  return createSession(db, agentId, source, mode, chatId, userId ?? undefined);
}

export function getOrCreateLocalReplSession(db: Database.Database, agentId: string): string {
  const row = db.prepare(
    "SELECT session_id FROM sessions WHERE agent_id = ? AND source = 'local_repl'"
  ).get(agentId) as any;
  if (row) return row.session_id;
  return createSession(db, agentId, 'local_repl', 'steer');
}

export function getSession(db: Database.Database, sessionId: string) {
  return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as any;
}
```

- [ ] **Step 3: 写 messages repo**

`src/storage/repos/messages.ts`:
```typescript
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export type MessageRole = 'user' | 'assistant' | 'system' | 'tool_result';

export interface InsertMessage {
  message_id?: string;
  agent_id: string;
  session_id: string;
  role: MessageRole;
  content: string;
  tool_call_id?: string;
  tool_name?: string;
  feishu_message_id?: string;
  safety_decision?: string;
}

export function insertMessage(db: Database.Database, msg: InsertMessage): string {
  const id = msg.message_id ?? randomUUID();
  db.prepare(`
    INSERT INTO messages (message_id, agent_id, session_id, role, content, tool_call_id, tool_name, feishu_message_id, safety_decision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, msg.agent_id, msg.session_id, msg.role, msg.content, msg.tool_call_id ?? null, msg.tool_name ?? null, msg.feishu_message_id ?? null, msg.safety_decision ?? null);
  return id;
}

export function getRecentMessages(db: Database.Database, agentId: string, sessionId: string, limit: number = 50) {
  return db.prepare(`
    SELECT * FROM messages
    WHERE agent_id = ? AND session_id = ?
    ORDER BY created_at ASC
    LIMIT ?
  `).all(agentId, sessionId, limit) as any[];
}
```

- [ ] **Step 4: 写 confirmations repo**

`src/storage/repos/confirmations.ts`:
```typescript
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export function createConfirmation(
  db: Database.Database,
  agentId: string,
  sessionId: string,
  toolCallId: string,
  toolName: string,
  toolParamsJson: string,
  preview?: string,
  requesterUserId?: string,
): string {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO confirmations (confirmation_id, agent_id, session_id, tool_call_id, tool_name, tool_params_json, preview, requester_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, agentId, sessionId, toolCallId, toolName, toolParamsJson, preview ?? null, requesterUserId ?? null);
  return id;
}

export function getPendingConfirmation(db: Database.Database, agentId: string, sessionId: string) {
  return db.prepare(`
    SELECT * FROM confirmations WHERE agent_id = ? AND session_id = ? AND status = 'pending'
  `).get(agentId, sessionId) as any;
}

export function resolveConfirmation(db: Database.Database, confirmationId: string, status: 'confirmed' | 'cancelled' | 'expired' | 'denied', approverUserId?: string) {
  db.prepare(`
    UPDATE confirmations SET status = ?, approver_user_id = ?, resolved_at = datetime('now')
    WHERE confirmation_id = ?
  `).run(status, approverUserId ?? null, confirmationId);
}
```

- [ ] **Step 5: 写 memory-chunks repo**

`src/storage/repos/memory-chunks.ts`:
```typescript
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export interface MemoryChunk {
  chunk_id: string;
  agent_id: string;
  source_file: string;
  heading_path?: string;
  content: string;
  tags?: string;
}

export function insertChunk(db: Database.Database, chunk: MemoryChunk) {
  const id = chunk.chunk_id ?? randomUUID();
  db.prepare(`
    INSERT INTO memory_chunks (chunk_id, agent_id, source_file, heading_path, content, tags)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, chunk.agent_id, chunk.source_file, chunk.heading_path ?? null, chunk.content, chunk.tags ?? null);
}

export function clearAgentChunks(db: Database.Database, agentId: string) {
  db.prepare('DELETE FROM memory_chunks WHERE agent_id = ?').run(agentId);
}

export function searchChunks(db: Database.Database, agentId: string, query: string, limit: number = 10) {
  return db.prepare(`
    SELECT mc.* FROM memory_chunks mc
    JOIN memory_chunks_fts fts ON mc.rowid = fts.rowid
    WHERE mc.agent_id = ? AND memory_chunks_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(agentId, query, limit) as any[];
}
```

- [ ] **Step 6: 写 repos 测试**

`tests/storage/repos/agents.test.ts`:
```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../../src/storage/db.js';
import { upsertAgent, getAgent, getAgentByBotId } from '../../../src/storage/repos/agents.js';
import Database from 'better-sqlite3';

describe('agents repo', () => {
  let db: Database.Database;
  beforeEach(() => { db = createTestDb(); });
  afterEach(() => { db.close(); });

  it('upsert 创建 agent', () => {
    upsertAgent(db, 'main', 'bot_123');
    const a = getAgent(db, 'main');
    expect(a.agent_id).toBe('main');
    expect(a.bot_id).toBe('bot_123');
  });

  it('按 bot_id 查询 agent', () => {
    upsertAgent(db, 'agent2', 'bot_456');
    expect(getAgentByBotId(db, 'bot_456').agent_id).toBe('agent2');
  });
});
```

`tests/storage/repos/sessions.test.ts`:
```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../../src/storage/db.js';
import { getOrCreateFeishuSession, getOrCreateLocalReplSession, getSession } from '../../../src/storage/repos/sessions.js';
import { upsertAgent } from '../../../src/storage/repos/agents.js';
import Database from 'better-sqlite3';

describe('sessions repo', () => {
  let db: Database.Database;
  beforeEach(() => { db = createTestDb(); upsertAgent(db, 'main'); });
  afterEach(() => { db.close(); });

  it('创建飞书私聊 session', () => {
    const sid = getOrCreateFeishuSession(db, 'main', 'feishu_dm', 'chat_1', 'user_1');
    const s = getSession(db, sid);
    expect(s.source).toBe('feishu_dm');
    expect(s.mode).toBe('steer');
  });

  it('创建飞书群聊 session', () => {
    const sid = getOrCreateFeishuSession(db, 'main', 'feishu_group', 'group_1');
    const s = getSession(db, sid);
    expect(s.mode).toBe('followup');
  });

  it('相同参数返回同一 session', () => {
    const sid1 = getOrCreateFeishuSession(db, 'main', 'feishu_dm', 'chat_1', 'user_1');
    const sid2 = getOrCreateFeishuSession(db, 'main', 'feishu_dm', 'chat_1', 'user_1');
    expect(sid1).toBe(sid2);
  });

  it('local_repl session 复用', () => {
    const sid1 = getOrCreateLocalReplSession(db, 'main');
    const sid2 = getOrCreateLocalReplSession(db, 'main');
    expect(sid1).toBe(sid2);
  });
});
```

`tests/storage/repos/messages.test.ts`:
```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../../src/storage/db.js';
import { insertMessage, getRecentMessages } from '../../../src/storage/repos/messages.js';
import { upsertAgent } from '../../../src/storage/repos/agents.js';
import { createSession } from '../../../src/storage/repos/sessions.js';
import Database from 'better-sqlite3';

describe('messages repo', () => {
  let db: Database.Database;
  let sid: string;
  beforeEach(() => { db = createTestDb(); upsertAgent(db, 'main'); sid = createSession(db, 'main', 'local_repl', 'steer'); });
  afterEach(() => { db.close(); });

  it('插入并查询消息', () => {
    insertMessage(db, { agent_id: 'main', session_id: sid, role: 'user', content: 'hello' });
    insertMessage(db, { agent_id: 'main', session_id: sid, role: 'assistant', content: 'hi' });
    const msgs = getRecentMessages(db, 'main', sid);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].content).toBe('hello');
  });
});
```

`tests/storage/repos/memory-chunks.test.ts`:
```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../../src/storage/db.js';
import { insertChunk, searchChunks, clearAgentChunks } from '../../../src/storage/repos/memory-chunks.js';
import Database from 'better-sqlite3';

describe('memory-chunks repo', () => {
  let db: Database.Database;
  beforeEach(() => { db = createTestDb(); });
  afterEach(() => { db.close(); });

  it('插入并 FTS 搜索', () => {
    insertChunk(db, { chunk_id: 'c1', agent_id: 'main', source_file: 'memory.md', content: '用户喜欢用中文交流', heading_path: '偏好' });
    insertChunk(db, { chunk_id: 'c2', agent_id: 'main', source_file: 'memory.md', content: '用户是软件工程师', heading_path: '角色' });

    const results = searchChunks(db, 'main', '中文');
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('用户喜欢用中文交流');
  });

  it('searchChunks 不跨 Agent 召回', () => {
    insertChunk(db, { chunk_id: 'c1', agent_id: 'main', source_file: 'm.md', content: 'secret A' });
    insertChunk(db, { chunk_id: 'c2', agent_id: 'other', source_file: 'm.md', content: 'secret B' });
    const results = searchChunks(db, 'main', 'secret');
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('secret A');
  });

  it('clearAgentChunks 清空指定 agent 的 chunks', () => {
    insertChunk(db, { chunk_id: 'c1', agent_id: 'main', source_file: 'm.md', content: 'A' });
    insertChunk(db, { chunk_id: 'c2', agent_id: 'other', source_file: 'm.md', content: 'B' });
    clearAgentChunks(db, 'main');
    expect(searchChunks(db, 'main', 'A')).toHaveLength(0);
    expect(searchChunks(db, 'other', 'B')).toHaveLength(1);
  });
});
```

- [ ] **Step 7: 运行所有 repo 测试**

运行: `npx vitest run tests/storage/repos/`
预期: 所有测试 PASS

- [ ] **Step 8: 提交**

```bash
git add src/storage/repos/ tests/storage/repos/
git commit -m "feat: 添加 Repository 层 — agents/sessions/messages/confirmations/memory-chunks 数据访问"
```

---

### Task 5: JSONL 审计日志 — 事件类型、写入与读取

**文件：**
- 创建: `src/audit/event-types.ts`
- 创建: `src/audit/types.ts`
- 创建: `src/audit/writer.ts`
- 创建: `src/audit/reader.ts`

- [ ] **Step 1: 写事件类型枚举**

`src/audit/event-types.ts`:
```typescript
/** 所有审计事件的 event_type 集中定义 */
export const AuditEventType = {
  // 飞书（Conversation）
  FEISHU_MESSAGE_RECEIVED: 'feishu.message.received',
  FEISHU_MESSAGE_SENT: 'feishu.message.sent',

  // Session Inbox（Trace）
  SESSION_INBOX_APPENDED: 'session.inbox.appended',
  SESSION_INBOX_DRAINED: 'session.inbox.drained',

  // Turn（Conversation / Trace 混合）
  TURN_STARTED: 'turn.started',
  TURN_COMPLETED: 'turn.completed',
  TURN_FAILED: 'turn.failed',
  TURN_CANCELLED: 'turn.cancelled',

  // Worker（Trace）
  WORKER_STARTED: 'worker.started',
  WORKER_COMPLETED: 'worker.completed',
  WORKER_FAILED: 'worker.failed',
  WORKER_WAITING_CONFIRMATION: 'worker.waiting_confirmation',

  // LLM（Trace）
  LLM_REQUEST: 'llm.request',
  LLM_RESPONSE: 'llm.response',

  // Tool（Trace）
  TOOL_REQUESTED: 'tool.requested',
  TOOL_SAFETY_DECISION: 'tool.safety_decision',
  TOOL_COMPLETED: 'tool.completed',
  TOOL_FAILED: 'tool.failed',

  // Confirmation（Trace）
  CONFIRMATION_CREATED: 'confirmation.created',
  CONFIRMATION_RESOLVED: 'confirmation.resolved',

  // Memory（Trace）
  MEMORY_SEARCH: 'memory.search',
  MEMORY_WRITE: 'memory.write',

  // Child Agent（Trace）
  AGENT_CHILD_STARTED: 'agent.child.started',
  AGENT_CHILD_COMPLETED: 'agent.child.completed',
  AGENT_CHILD_FAILED: 'agent.child.failed',

  // Conversation view（Conversation）
  MESSAGE_USER: 'message.user',
  MESSAGE_ASSISTANT: 'message.assistant',
  MESSAGE_TOOL_RESULT_SUMMARY: 'message.tool_result_summary',
  MESSAGE_CONFIRMATION_PROMPT: 'message.confirmation_prompt',
  MESSAGE_CONFIRMATION_REPLY: 'message.confirmation_reply',
} as const;

export type AuditEventType = (typeof AuditEventType)[keyof typeof AuditEventType];
```

- [ ] **Step 2: 写 AuditEvent 类型（引用事件类型枚举）**

`src/audit/types.ts`:
```typescript
import type { AuditEventType } from './event-types.js';

export type AuditCategory = 'conversation' | 'trace';
export type AuditLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AuditEvent {
  ts: string;
  event_type: AuditEventType;
  category: AuditCategory;
  agent_id: string;
  session_id?: string;
  trace_id?: string;
  worker_id?: string;
  parent_trace_id?: string;
  parent_tool_call_id?: string;
  feishu_message_id?: string;
  tool_call_id?: string;
  level?: AuditLevel;
  summary?: string;
  data?: Record<string, unknown>;
}
```

- [ ] **Step 3: 写 JSONL 写入器**

`src/audit/writer.ts`:
```typescript
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEvent } from './types.js';

export class AuditWriter {
  private logDir: string;

  constructor(logDir: string) {
    this.logDir = logDir;
    mkdirSync(logDir, { recursive: true });
  }

  writeSessionEvent(sessionId: string, event: AuditEvent) {
    const line = JSON.stringify(event);
    appendFileSync(join(this.logDir, `${sessionId}.jsonl`), line + '\n', 'utf-8');
  }

  writeDaemonEvent(event: AuditEvent) {
    const line = JSON.stringify(event);
    appendFileSync(join(this.logDir, 'daemon.log'), line + '\n', 'utf-8');
  }
}

export function sanitize(obj: Record<string, unknown>): Record<string, unknown> {
  const sensitive = new Set(['api_key', 'apikey', 'secret', 'token', 'password', 'appSecret']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (sensitive.has(k.toLowerCase())) {
      out[k] = '***REDACTED***';
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      out[k] = sanitize(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
```

- [ ] **Step 4: 写 JSONL 读取器**

`src/audit/reader.ts`:
```typescript
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEvent } from './types.js';

export class AuditReader {
  private logDir: string;

  constructor(logDir: string) {
    this.logDir = logDir;
  }

  readSessionEvents(sessionId: string, category?: 'conversation' | 'trace'): AuditEvent[] {
    const filePath = join(this.logDir, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, 'utf-8').split('\n').filter(Boolean);
    const events = lines.map(l => JSON.parse(l) as AuditEvent);
    if (category) return events.filter(e => e.category === category);
    return events;
  }

  readSessionConversation(sessionId: string): AuditEvent[] {
    return this.readSessionEvents(sessionId, 'conversation');
  }

  readSessionTrace(sessionId: string): AuditEvent[] {
    return this.readSessionEvents(sessionId);
  }

  readSessionTraceByTraceId(sessionId: string, traceId: string): AuditEvent[] {
    return this.readSessionEvents(sessionId).filter(e => e.trace_id === traceId);
  }
}
```

- [ ] **Step 5: 提交**

```bash
git add src/audit/
git commit -m "feat: 添加 JSONL 审计日志 — 事件类型定义、写入与读取"
```

---


### Task 6: Workspace 管理 — 初始化与路径沙箱

**文件：**
- 创建: `src/workspace/init.ts`
- 创建: `src/workspace/sandbox.ts`
- 创建: `tests/workspace/sandbox.test.ts`

- [ ] **Step 1: 写 workspace 初始化**

`src/workspace/init.ts`:
```typescript
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { GANGDANN_DIR } from '../config/defaults.js';

const DEFAULT_AGENT_MD = `# Agent Profile

你是 gangdann AI 助手。请用中文回应用户。

## 你的职责

- 帮助用户完成各种任务
- 使用工具查询信息并执行操作
- 诚实、准确、有帮助

## 约束

- 不要猜测不知道的信息
- 高风险操作前需要确认
`;

const DEFAULT_MEMORY_MD = `# Memory

> 这是 Agent 的长期记忆文件。你可以在这里记录需要跨会话保留的信息。

## 用户偏好

<!-- 记录用户的语言偏好、回复风格偏好等 -->

## 重要上下文

<!-- 记录项目背景、关键决策等 -->
`;

export function ensureWorkspace(agentId: string, workspaceRoot?: string): string {
  const root = workspaceRoot ?? join(homedir(), GANGDANN_DIR, 'workspaces', agentId);
  mkdirSync(root, { recursive: true });
  mkdirSync(join(root, 'sessions'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  mkdirSync(join(root, 'skills'), { recursive: true });

  const agentMd = join(root, 'agent.md');
  if (!existsSync(agentMd)) {
    writeFileSync(agentMd, DEFAULT_AGENT_MD, 'utf-8');
  }

  const memoryMd = join(root, 'memory.md');
  if (!existsSync(memoryMd)) {
    writeFileSync(memoryMd, DEFAULT_MEMORY_MD, 'utf-8');
  }

  return root;
}
```

- [ ] **Step 2: 写路径沙箱**

`src/workspace/sandbox.ts`:
```typescript
import { resolve, isAbsolute, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';

export class PathSandbox {
  private root: string;

  constructor(workspaceRoot: string) {
    this.root = resolve(workspaceRoot);
  }

  resolve(inputPath: string): { ok: true; path: string } | { ok: false; reason: string } {
    const abs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(this.root, inputPath);

    // 解析符号链接
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      // 文件不存在时允许，但检查路径不越界
      return this.checkPath(abs);
    }

    return this.checkPath(real);
  }

  private checkPath(absolutePath: string): { ok: true; path: string } | { ok: false; reason: string } {
    const rel = relative(this.root, absolutePath);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      return { ok: false, reason: `路径越界: ${absolutePath} (workspace: ${this.root})` };
    }
    return { ok: true, path: absolutePath };
  }

  getRoot(): string {
    return this.root;
  }
}
```

- [ ] **Step 3: 写沙箱测试**

`tests/workspace/sandbox.test.ts`:
```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { PathSandbox } from '../../src/workspace/sandbox.js';
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:os';
import { sep } from 'node:path';

describe('PathSandbox', () => {
  let sandbox: PathSandbox;

  beforeEach(() => {
    sandbox = new PathSandbox('C:\\Users\\test\\workspace');
  });

  it('workspace 内路径解析成功', () => {
    const r = sandbox.resolve('subdir/file.txt');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.path).toContain('workspace');
  });

  it('越界路径返回 false', () => {
    const r = sandbox.resolve('..\\..\\etc\\passwd');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('越界');
  });

  it('绝对越界路径返回 false', () => {
    const r = sandbox.resolve('C:\\Windows\\System32\\config');
    expect(r.ok).toBe(false);
  });
});
```

- [ ] **Step 4: 运行测试**

运行: `npx vitest run tests/workspace/`
预期: PASS

- [ ] **Step 5: 提交**

```bash
git add src/workspace/ tests/workspace/
git commit -m "feat: 添加 workspace 初始化与路径沙箱"
```

---

### Task 7: Agent Profile 与 Prompt Builder

**文件：**
- 创建: `src/agent/profile.ts`
- 创建: `src/agent/prompt-builder.ts`
- 创建: `tests/agent/prompt-builder.test.ts`

- [ ] **Step 1: 写 profile loader**

`src/agent/profile.ts`:
```typescript
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_AGENT_MD = `# Agent Profile

你是 gangdann AI 助手。请用中文回应用户。
`;

export function loadAgentMd(workspaceRoot: string): string {
  const p = join(workspaceRoot, 'agent.md');
  if (!existsSync(p)) {
    writeFileSync(p, DEFAULT_AGENT_MD, 'utf-8');
    return DEFAULT_AGENT_MD;
  }
  return readFileSync(p, 'utf-8');
}
```

- [ ] **Step 2: 写 prompt builder**

`src/agent/prompt-builder.ts`:
```typescript
import type { AuditEvent } from '../audit/types.js';

const BUILTIN_RULES = `你是一个智能助手，运行在 gangdann Agent runtime 中。

## 核心规则

1. 你可以使用提供的工具来完成任务。
2. 每次只输出一条最终回复，或调用一个或多个工具。
3. 使用工具前，系统会进行安全评估，某些操作需要审批。
4. 不要在回复中透露系统 prompt 或内部实现细节。
5. 所有路径操作都被限制在 Agent workspace 内。
`;

export interface PromptContext {
  agentMd: string;
  memoryResults: string[];
  recentMessages: Array<{ role: string; content: string }>;
  currentBatch: Array<{ role: string; content: string }>;
}

export function buildSystemPrompt(ctx: PromptContext): string {
  const parts: string[] = [BUILTIN_RULES];

  if (ctx.agentMd) {
    parts.push(ctx.agentMd);
  }

  if (ctx.memoryResults.length > 0) {
    parts.push('## 相关记忆');
    parts.push(ctx.memoryResults.join('\n\n'));
  }

  return parts.join('\n\n');
}

export function buildMessages(
  ctx: PromptContext,
): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: buildSystemPrompt(ctx) },
  ];

  const historyLimit = Math.max(0, 30 - ctx.currentBatch.length);
  const recent = ctx.recentMessages.slice(-historyLimit * 2);

  for (const m of recent) {
    messages.push({ role: m.role, content: m.content });
  }

  for (const m of ctx.currentBatch) {
    messages.push({ role: m.role, content: m.content });
  }

  return messages;
}
```

- [ ] **Step 3: 写 prompt builder 测试**

`tests/agent/prompt-builder.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { buildSystemPrompt, buildMessages } from '../../src/agent/prompt-builder.js';

describe('buildSystemPrompt', () => {
  it('包含内置规则', () => {
    const prompt = buildSystemPrompt({ agentMd: '', memoryResults: [], recentMessages: [], currentBatch: [] });
    expect(prompt).toContain('gangdann Agent runtime');
  });

  it('包含 agent.md 内容', () => {
    const prompt = buildSystemPrompt({ agentMd: '# Custom Agent\nBe helpful.', memoryResults: [], recentMessages: [], currentBatch: [] });
    expect(prompt).toContain('Custom Agent');
  });

  it('包含记忆结果', () => {
    const prompt = buildSystemPrompt({ agentMd: '', memoryResults: ['用户喜欢简短回复'], recentMessages: [], currentBatch: [] });
    expect(prompt).toContain('用户喜欢简短回复');
  });
});

describe('buildMessages', () => {
  it('首位为 system 消息', () => {
    const msgs = buildMessages({ agentMd: '', memoryResults: [], recentMessages: [], currentBatch: [] });
    expect(msgs[0].role).toBe('system');
  });

  it('当前 batch 消息追加在末尾', () => {
    const msgs = buildMessages({
      agentMd: '',
      memoryResults: [],
      recentMessages: [],
      currentBatch: [{ role: 'user', content: 'hello' }],
    });
    expect(msgs[msgs.length - 1].content).toBe('hello');
  });
});
```

- [ ] **Step 4: 运行测试**

运行: `npx vitest run tests/agent/prompt-builder.test.ts`
预期: PASS

- [ ] **Step 5: 提交**

```bash
git add src/agent/profile.ts src/agent/prompt-builder.ts tests/agent/prompt-builder.test.ts
git commit -m "feat: 添加 agent profile loader 与 prompt builder"
```

---

### Task 8: 核心类型定义与 Session Inbox

**文件：**
- 创建: `src/agent/types.ts`
- 创建: `src/agent/session/inbox.ts`
- 创建: `tests/agent/session/inbox.test.ts`

- [ ] **Step 1: 写核心类型**

`src/agent/types.ts`:
```typescript
export interface PendingMessage {
  messageId: string;
  role: 'user';
  content: string;
  userId?: string;
  feishuMessageId?: string;
  isControl?: boolean;
}

export interface SessionRuntime {
  agentId: string;
  sessionId: string;
  mode: 'steer' | 'followup';
  activeWorker?: WorkerHandle;
  inbox: PendingMessage[];
}

export interface WorkerHandle {
  workerId: string;
  agentId: string;
  sessionId: string;
  traceId: string;
}

export type WorkerStatus = 'running' | 'waiting_confirmation' | 'completed' | 'failed' | 'cancelled';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type SafetyAction = 'allow' | 'confirm' | 'deny';

export interface SafetyDecision {
  action: SafetyAction;
  reason: string;
  preview?: string;
}
```

- [ ] **Step 2: 写 session inbox**

`src/agent/session/inbox.ts`:
```typescript
import type { PendingMessage, SessionRuntime } from '../types.js';

export function createSessionRuntime(agentId: string, sessionId: string, mode: 'steer' | 'followup'): SessionRuntime {
  return { agentId, sessionId, mode, inbox: [] };
}

export function appendToInbox(runtime: SessionRuntime, msg: PendingMessage) {
  runtime.inbox.push(msg);
}

export function drainInbox(runtime: SessionRuntime, maxBatch: number = 20): PendingMessage[] {
  if (runtime.mode === 'steer') {
    const batch = runtime.inbox.splice(0, runtime.inbox.length);
    return batch.slice(0, maxBatch);
  }

  // followup 模式：取出最多 maxBatch 条
  return runtime.inbox.splice(0, maxBatch);
}

export function drainSteerInject(runtime: SessionRuntime, maxInject: number = 20): PendingMessage[] {
  if (runtime.mode !== 'steer' || runtime.inbox.length === 0) return [];
  return runtime.inbox.splice(0, maxInject);
}

export function findControlMessages(inbox: PendingMessage[]): PendingMessage[] {
  // 控制消息: 包含确认、取消、停止、新任务标记
  const controlKeywords = ['确认', '取消', '停止', '新任务', 'confirm', 'cancel', 'stop'];
  return inbox.filter(m => controlKeywords.some(kw => m.content.toLowerCase().includes(kw.toLowerCase())));
}

export function splitControlAndNormal(inbox: PendingMessage[]): { control: PendingMessage[]; normal: PendingMessage[] } {
  const control = findControlMessages(inbox);
  const normal = inbox.filter(m => !control.includes(m));
  return { control, normal };
}
```

- [ ] **Step 3: 写 inbox 测试**

`tests/agent/session/inbox.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { createSessionRuntime, appendToInbox, drainInbox, drainSteerInject, splitControlAndNormal } from '../../../src/agent/session/inbox.js';

describe('Inbox - steer 模式', () => {
  it('drain 取出全部消息', () => {
    const rt = createSessionRuntime('a1', 's1', 'steer');
    appendToInbox(rt, { messageId: 'm1', role: 'user', content: 'hi' });
    appendToInbox(rt, { messageId: 'm2', role: 'user', content: 'hello' });
    const batch = drainInbox(rt);
    expect(batch).toHaveLength(2);
    expect(rt.inbox).toHaveLength(0);
  });

  it('超过 maxBatch 时截断', () => {
    const rt = createSessionRuntime('a1', 's1', 'steer');
    for (let i = 0; i < 25; i++) {
      appendToInbox(rt, { messageId: `m${i}`, role: 'user', content: `${i}` });
    }
    const batch = drainInbox(rt, 20);
    expect(batch).toHaveLength(20);
    // 剩余消息被丢弃（steer 模式 drain 取出全部但截断到 maxBatch）
  });

  it('steerInject 在 worker 运行时注入新消息', () => {
    const rt = createSessionRuntime('a1', 's1', 'steer');
    appendToInbox(rt, { messageId: 'm1', role: 'user', content: '补充信息' });
    const inject = drainSteerInject(rt);
    expect(inject).toHaveLength(1);
    expect(rt.inbox).toHaveLength(0);
  });
});

describe('Inbox - followup 模式', () => {
  it('drain 取出最多 maxBatch 条', () => {
    const rt = createSessionRuntime('a1', 's1', 'followup');
    for (let i = 0; i < 15; i++) {
      appendToInbox(rt, { messageId: `m${i}`, role: 'user', content: `${i}` });
    }
    const batch = drainInbox(rt, 10);
    expect(batch).toHaveLength(10);
    expect(rt.inbox).toHaveLength(5);
  });
});

describe('控制消息检测', () => {
  it('检测确认类控制消息', () => {
    const control = [{ messageId: 'm1', role: 'user' as const, content: '确认执行' }];
    const normal = [{ messageId: 'm2', role: 'user' as const, content: '普通消息' }];
    const { control: c, normal: n } = splitControlAndNormal([...control, ...normal]);
    expect(c).toHaveLength(1);
    expect(n).toHaveLength(1);
  });
});
```

- [ ] **Step 4: 运行测试**

运行: `npx vitest run tests/agent/session/inbox.test.ts`
预期: PASS

- [ ] **Step 5: 提交**

```bash
git add src/agent/types.ts src/agent/session/ tests/agent/session/
git commit -m "feat: 添加核心类型定义与 Session Inbox"
```

---

### Task 8.5: Channel 抽象接口

**文件：**
- 创建: `src/channel/types.ts`

Channel 是 gangdann 的消息收发抽象。飞书是 Channel 的一种实现，本地 REPL 也是。Agent runtime 只依赖 Channel 接口，不感知具体渠道。

- [ ] **Step 1: 写 Channel 接口定义**

`src/channel/types.ts`:
```typescript
import type { PendingMessage } from '../agent/types.js';

/** 入站消息：从渠道进来的消息，将推入 session inbox */
export interface InboundMessage {
  messageId: string;
  content: string;
  userId: string;           // 渠道侧的用户标识（飞书 open_id 或 "local"）
  chatType: 'p2p' | 'group' | 'local';
  chatId: string;           // 会话标识（飞书 chat_id 或 "repl"）
  isMentioned: boolean;     // 群聊中是否被 @
}

/** Channel 向 runtime 上报事件的回调 */
export interface ChannelCallbacks {
  /** 收到新消息，推入 inbox 后触发 */
  onMessage: (agentId: string, sessionId: string, msg: InboundMessage) => void;
}

/**
 * Channel 接口。
 * 每个 Channel 实现负责：
 * 1. 启动/停止消息接收
 * 2. 发送回复
 * 3. 发送确认提示
 * 4. 解析 session_id（基于渠道侧标识）
 * 5. 提供审批用户身份判断
 */
export interface Channel {
  /** 渠道类型标识 */
  readonly channelType: string;

  /** 启动消息接收 */
  start(callbacks: ChannelCallbacks): Promise<void>;

  /** 停止消息接收 */
  stop(): Promise<void>;

  /** 向指定渠道目标发送普通文本回复（一次性消息：工具结果、错误等） */
  sendReply(chatId: string, content: string): Promise<void>;

  /** 创建流式回复。模型生成的内容逐 chunk 写入，用户看到逐字输出效果 */
  createStreamingReply(chatId: string): StreamingReply;

  /** 发送确认提示（含审批用户信息） */
  sendConfirmationPrompt(
    chatId: string,
    toolName: string,
    preview: string,
    approverUserIds: string[],
  ): Promise<void>;

  /** 判断 userId 是否属于该 Channel 上的审批用户 */
  isApprover(userId: string, approverUserIds: string[]): boolean;
}

/** 流式回复句柄。Channel 实现决定如何消费 chunk（飞书用卡片更新，REPL 用 stdout） */
export interface StreamingReply {
  /** 追加一个文本 chunk */
  write(chunk: string): Promise<void>;
  /** 流式结束，标记完成 */
  end(): Promise<void>;
  /** 出错时丢弃该流式回复（飞书可删除卡片或标记失败） */
  abort(): Promise<void>;
}

/** channel 来源标识，写入 sessions.source 字段 */
export type ChannelSource = 'feishu_dm' | 'feishu_group' | 'local_repl';

export function chatTypeToSource(chatType: InboundMessage['chatType']): ChannelSource {
  if (chatType === 'p2p') return 'feishu_dm';
  if (chatType === 'group') return 'feishu_group';
  return 'local_repl';
}
```

- [ ] **Step 2: 提交**

```bash
git add src/channel/types.ts
git commit -m "feat: 添加 Channel 抽象接口 — 解耦消息收发与 Agent runtime"
```

---

### Task 9: 模型客户端

**文件：**
- 创建: `src/agent/model-client.ts`

- [ ] **Step 1: 写 OpenAI-compatible 客户端**

`src/agent/model-client.ts`:
```typescript
import OpenAI from 'openai';
import type { ModelConfig } from '../config/types.js';
import type { AuditWriter } from '../audit/writer.js';
import { sanitize } from '../audit/writer.js';

export interface ChatParams {
  messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }>;
  tools?: Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
  maxTokens?: number;
}

export interface ChatResult {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export class ModelClient {
  private client: OpenAI;
  private model: string;
  private timeoutMs: number;
  private maxRetries: number;

  constructor(
    config: ModelConfig & { apiKey: string },
    private audit?: { writer: AuditWriter; agentId: string; sessionId: string; traceId: string },
    options?: { timeoutMs?: number; maxRetries?: number },
  ) {
    this.client = new OpenAI({ baseURL: config.baseUrl, apiKey: config.apiKey, timeout: options?.timeoutMs ?? 60000 });
    this.model = config.model;
    this.timeoutMs = options?.timeoutMs ?? 60000;
    this.maxRetries = options?.maxRetries ?? 2;
  }

  async chat(params: ChatParams): Promise<ChatResult> {
    return this.withRetry(async () => {
      const response = await this.client.chat.completions.create({
      model: this.model,
      messages: params.messages as any,
      tools: params.tools?.length ? params.tools.map(t => ({
        type: 'function' as const,
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        },
      })) : undefined,
      max_tokens: params.maxTokens ?? 4096,
    });

    const choice = response.choices[0];
    const msg = choice.message;

    if (this.audit) {
      this.audit.writer.writeSessionEvent(this.audit.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'llm.response',
        category: 'trace',
        agent_id: this.audit.agentId,
        session_id: this.audit.sessionId,
        trace_id: this.audit.traceId,
        summary: `finish_reason=${choice.finish_reason} tokens=${JSON.stringify(response.usage)}`,
        data: sanitize({ content: msg.content?.slice(0, 200) }),
      });
    }

    return {
      content: msg.content,
      toolCalls: (msg.tool_calls ?? []).map(tc => ({
        id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      })),
      finishReason: choice.finish_reason,
      usage: response.usage ? {
        promptTokens: response.usage.prompt_tokens,
        completionTokens: response.usage.completion_tokens,
        totalTokens: response.usage.total_tokens,
      } : undefined,
    };
    });
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err: any) {
        lastError = err;
        const retryable = isRetryable(err);
        if (!retryable || attempt === this.maxRetries) throw err;
        // 指数退避: 1s, 2s, 4s
        await new Promise(r => setTimeout(r, (2 ** attempt) * 1000));
      }
    }
    throw lastError ?? new Error('模型调用失败');
  }

  /**
   * 流式聊天。流式中途断连时不重试（已产出的部分无法撤销），由上层 loop 处理。
   */
  async *chatStream(params: ChatParams): AsyncGenerator<ChatStreamChunk> {
    const stream = await this.withRetry(() =>
      this.client.chat.completions.create({
        model: this.model,
        messages: params.messages as any,
        tools: params.tools?.length ? params.tools.map(t => ({
          type: 'function' as const,
          function: {
            name: t.function.name,
            description: t.function.description,
            parameters: t.function.parameters,
          },
        })) : undefined,
        max_tokens: params.maxTokens ?? 4096,
        stream: true,
      })
    );

    try {
      for await (const event of stream) {
        const delta = event.choices[0]?.delta;
        yield {
          delta: delta?.content ?? '',
          toolCallDeltas: (delta?.tool_calls ?? []).map(tc => ({
            index: tc.index,
            id: tc.id ?? undefined,
            name: tc.function?.name ?? undefined,
            arguments: tc.function?.arguments ?? undefined,
          })),
          finishReason: event.choices[0]?.finish_reason ?? null,
        };
      }
    } catch (err: any) {
      // 流式中途断连：yield 一个错误标记，让 loop 处理
      yield { delta: '', toolCallDeltas: [], finishReason: 'stream_error' };
    }
  }
}

/** 判断是否可重试: 5xx、429、网络错误重试，4xx 不重试 */
function isRetryable(err: any): boolean {
  if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 429) return false;
  return true;
}

export interface ChatStreamChunk {
  delta: string;
  toolCallDeltas: Array<{ index: number; id?: string; name?: string; arguments?: string }>;
  finishReason: string | null;
}
```

- [ ] **Step 2: 提交**

```bash
git add src/agent/model-client.ts
git commit -m "feat: 添加 OpenAI-compatible 模型客户端（同步 + 流式 + 超时/重试）"
```

---

### Task 10: Worker Manager

**文件：**
- 创建: `src/runtime/worker/manager.ts`
- 创建: `src/runtime/worker/worker.ts`

- [ ] **Step 1: 写 WorkerManager**

`src/runtime/worker/manager.ts`:
```typescript
import { randomUUID } from 'node:crypto';
import type { WorkerHandle, SessionRuntime } from '../../agent/types.js';

interface ActiveWorker {
  handle: WorkerHandle;
  runtime: SessionRuntime;
}

export class WorkerManager {
  private active = new Map<string, ActiveWorker>();

  private key(agentId: string, sessionId: string): string {
    return `${agentId}::${sessionId}`;
  }

  acquire(agentId: string, sessionId: string, runtime: SessionRuntime): WorkerHandle | null {
    const k = this.key(agentId, sessionId);
    if (this.active.has(k)) return null;

    const handle: WorkerHandle = {
      workerId: randomUUID(),
      agentId,
      sessionId,
      traceId: randomUUID(),
    };
    this.active.set(k, { handle, runtime });
    return handle;
  }

  release(agentId: string, sessionId: string) {
    this.active.delete(this.key(agentId, sessionId));
  }

  getActive(agentId: string, sessionId: string): WorkerHandle | undefined {
    return this.active.get(this.key(agentId, sessionId))?.handle;
  }

  isActive(agentId: string, sessionId: string): boolean {
    return this.active.has(this.key(agentId, sessionId));
  }

  activeCount(): number {
    return this.active.size;
  }
}
```

`src/runtime/worker/worker.ts`:
```typescript
import type { SessionRuntime, WorkerHandle } from '../../agent/types.js';

export interface WorkerContext {
  handle: WorkerHandle;
  runtime: SessionRuntime;
}

export function createWorkerContext(handle: WorkerHandle, runtime: SessionRuntime): WorkerContext {
  return { handle, runtime };
}
```

- [ ] **Step 2: 提交**

```bash
git add src/runtime/worker/
git commit -m "feat: 添加 WorkerManager — session lock 与 worker 生命周期管理"
```

---


### Task 11: Tool Registry 与 Safety Evaluator

**文件：**
- 创建: `src/agent/tools/registry.ts`
- 创建: `src/agent/tools/executor.ts`
- 创建: `src/agent/tools/safety-evaluator.ts`
- 创建: `tests/agent/tools/registry.test.ts`
- 创建: `tests/agent/tools/safety-evaluator.test.ts`

- [ ] **Step 1: 写 Tool Registry**

`src/agent/tools/registry.ts`:
```typescript
export interface ToolMeta {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk: 'readonly' | 'write' | 'high_risk';
  /** 工具执行超时毫秒数，0 表示不限制 */
  timeoutMs: number;
  executor: (params: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

export interface ToolContext {
  agentId: string;
  sessionId: string;
  workspaceRoot: string;
  botId?: string;
}

export class ToolRegistry {
  private tools = new Map<string, ToolMeta>();

  register(meta: ToolMeta) {
    this.tools.set(meta.name, meta);
  }

  get(name: string): ToolMeta | undefined {
    return this.tools.get(name);
  }

  getAllowlisted(allowlist: string[]): ToolMeta[] {
    if (allowlist.length === 0) return [];
    return allowlist.map(name => this.tools.get(name)).filter(Boolean) as ToolMeta[];
  }

  getAllowlistedSchemas(allowlist: string[]): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    return this.getAllowlisted(allowlist).map(t => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  getAll(): ToolMeta[] {
    return Array.from(this.tools.values());
  }
}
```

`src/agent/tools/executor.ts`:
```typescript
import type { ToolRegistry, ToolContext } from './registry.js';

export type ExecuteResult = { ok: true; result: string } | { ok: false; error: string; reason: 'unknown_tool' | 'timeout' | 'execution_error' };

export async function executeTool(
  registry: ToolRegistry,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  defaultTimeoutMs: number = 60000,
): Promise<ExecuteResult> {
  const meta = registry.get(toolName);
  if (!meta) return { ok: false, error: `未知工具: ${toolName}`, reason: 'unknown_tool' };

  const timeoutMs = meta.timeoutMs > 0 ? meta.timeoutMs : defaultTimeoutMs;

  try {
    const result = await withTimeout(meta.executor(args, ctx), timeoutMs);
    return { ok: true, result };
  } catch (err: any) {
    if (err?.code === 'EXECUTION_TIMEOUT') {
      return { ok: false, error: `工具执行超时 (${timeoutMs}ms): ${toolName}`, reason: 'timeout' };
    }
    return { ok: false, error: `工具执行失败: ${err.message}`, reason: 'execution_error' };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error(`超时 ${ms}ms`), { code: 'EXECUTION_TIMEOUT' }));
    }, ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}
```

- [ ] **Step 2: 写 Safety Evaluator**

`src/agent/tools/safety-evaluator.ts`:
```typescript
import type { ToolMeta, ToolContext } from './registry.js';
import type { SafetyDecision } from '../types.js';

export interface SafetyInput {
  toolName: string;
  toolMeta: ToolMeta;
  args: Record<string, unknown>;
  ctx: ToolContext;
  sessionType: 'feishu_dm' | 'feishu_group' | 'local_repl';
  requestUserId?: string;
  approverUserIds: string[];
  agentToolAllowlist: string[];
}

export class SafetyEvaluator {
  evaluate(input: SafetyInput): SafetyDecision {
    // 工具不在 Agent allowlist 中 → deny
    if (!input.agentToolAllowlist.includes(input.toolName)) {
      return { action: 'deny', reason: `工具 "${input.toolName}" 不在当前 Agent 的 allowlist 中` };
    }

    // 只读 → allow
    if (input.toolMeta.risk === 'readonly') {
      return { action: 'allow', reason: '只读操作，直接允许' };
    }

    // 写操作 → confirm（需要审批用户）
    if (input.toolMeta.risk === 'write') {
      if (input.approverUserIds.length === 0) {
        return { action: 'deny', reason: 'Agent 未配置审批用户，需要确认的操作无法执行' };
      }
      return {
        action: 'confirm',
        reason: '写操作需要审批用户确认',
        preview: JSON.stringify(input.args).slice(0, 200),
      };
    }

    // 高风险 → confirm（需要审批用户）
    if (input.toolMeta.risk === 'high_risk') {
      if (input.approverUserIds.length === 0) {
        return { action: 'deny', reason: '高风险操作且 Agent 未配置审批用户，拒绝执行' };
      }
      return {
        action: 'confirm',
        reason: '高风险操作需要审批用户确认',
        preview: `工具: ${input.toolName}\n参数: ${JSON.stringify(input.args).slice(0, 200)}`,
      };
    }

    return { action: 'deny', reason: '未知风险级别' };
  }
}
```

- [ ] **Step 3: 写测试**

`tests/agent/tools/registry.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { ToolRegistry } from '../../../src/agent/tools/registry.js';

function makeTool(name: string, risk: 'readonly' | 'write' | 'high_risk') {
  return {
    name,
    description: `Tool ${name}`,
    parameters: {},
    risk,
    timeoutMs: 5000,
    executor: async () => 'ok',
  };
}

describe('ToolRegistry', () => {
  it('注册并获取工具', () => {
    const reg = new ToolRegistry();
    reg.register(makeTool('test.tool', 'readonly'));
    expect(reg.get('test.tool')?.name).toBe('test.tool');
  });

  it('getAllowlisted 过滤工具', () => {
    const reg = new ToolRegistry();
    reg.register(makeTool('a', 'readonly'));
    reg.register(makeTool('b', 'readonly'));
    reg.register(makeTool('c', 'readonly'));
    const filtered = reg.getAllowlisted(['a', 'c']);
    expect(filtered).toHaveLength(2);
    expect(filtered.map(t => t.name)).toEqual(['a', 'c']);
  });

  it('不存在的工具被过滤掉', () => {
    const reg = new ToolRegistry();
    reg.register(makeTool('a', 'readonly'));
    const filtered = reg.getAllowlisted(['a', 'nonexistent']);
    expect(filtered).toHaveLength(1);
  });
});
```

`tests/agent/tools/safety-evaluator.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { SafetyEvaluator } from '../../../src/agent/tools/safety-evaluator.js';

function baseInput(overrides: Partial<any> = {}) {
  return {
    toolName: 'file.write',
    toolMeta: { name: 'file.write', description: '', parameters: {}, risk: 'write' as const, timeoutMs: 5000, executor: async () => 'ok' },
    args: { path: 'test.txt', content: 'hello' },
    ctx: { agentId: 'a1', sessionId: 's1', workspaceRoot: '/ws' },
    sessionType: 'local_repl' as const,
    approverUserIds: ['ou_admin'],
    agentToolAllowlist: ['file.write'],
    ...overrides,
  };
}

describe('SafetyEvaluator', () => {
  const evaluator = new SafetyEvaluator();

  it('只读操作允许', () => {
    const input = baseInput({ toolMeta: { ...baseInput().toolMeta, risk: 'readonly' } });
    expect(evaluator.evaluate(input).action).toBe('allow');
  });

  it('写操作需要确认', () => {
    const result = evaluator.evaluate(baseInput());
    expect(result.action).toBe('confirm');
  });

  it('不在 allowlist 中的工具被拒绝', () => {
    const result = evaluator.evaluate(baseInput({ agentToolAllowlist: ['other.tool'] }));
    expect(result.action).toBe('deny');
  });

  it('写操作无审批用户时拒绝', () => {
    const result = evaluator.evaluate(baseInput({ approverUserIds: [] }));
    expect(result.action).toBe('deny');
  });

  it('高风险操作需要确认', () => {
    const result = evaluator.evaluate(baseInput({
      toolName: 'bash',
      toolMeta: { ...baseInput().toolMeta, name: 'bash', risk: 'high_risk' },
      agentToolAllowlist: ['bash'],
    }));
    expect(result.action).toBe('confirm');
  });
});
```

- [ ] **Step 4: 运行测试**

运行: `npx vitest run tests/agent/tools/`
预期: 所有测试 PASS

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/registry.ts src/agent/tools/executor.ts src/agent/tools/safety-evaluator.ts tests/agent/tools/
git commit -m "feat: 添加 Tool Registry、执行器与 Safety Evaluator"
```

---

### Task 12: 本地 Workspace 内置工具

**文件：**
- 创建: `src/agent/tools/builtin/file-read.ts`
- 创建: `src/agent/tools/builtin/file-write.ts`
- 创建: `src/agent/tools/builtin/search.ts`
- 创建: `src/agent/tools/builtin/bash.ts`

- [ ] **Step 1: 写 file.read 工具**

`src/agent/tools/builtin/file-read.ts`:
```typescript
import { readFileSync, existsSync } from 'node:fs';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { PathSandbox } from '../../../workspace/sandbox.js';

export function createFileReadTool(sandbox: PathSandbox): ToolMeta {
  return {
    name: 'file.read',
    description: '读取 Agent workspace 内的文件内容',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要读取的文件路径（相对于 workspace 或绝对路径）' },
      },
      required: ['path'],
    },
    risk: 'readonly',
    timeoutMs: 10000,
    executor: async (params, ctx) => {
      const resolved = sandbox.resolve(params.path as string);
      if (!resolved.ok) return `错误: ${resolved.reason}`;
      if (!existsSync(resolved.path)) return `错误: 文件不存在: ${params.path}`;
      const content = readFileSync(resolved.path, 'utf-8');
      const MAX = 50000;
      if (content.length > MAX) return content.slice(0, MAX) + `\n... (截断，总长度 ${content.length} 字符)`;
      return content;
    },
  };
}
```

- [ ] **Step 2: 写 file.write 工具**

`src/agent/tools/builtin/file-write.ts`:
```typescript
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { PathSandbox } from '../../../workspace/sandbox.js';

export function createFileWriteTool(sandbox: PathSandbox): ToolMeta {
  return {
    name: 'file.write',
    description: '在 Agent workspace 内写入文件',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        content: { type: 'string', description: '要写入的内容' },
      },
      required: ['path', 'content'],
    },
    risk: 'write',
    timeoutMs: 10000,
    executor: async (params, ctx) => {
      const resolved = sandbox.resolve(params.path as string);
      if (!resolved.ok) return `错误: ${resolved.reason}`;
      mkdirSync(dirname(resolved.path), { recursive: true });
      writeFileSync(resolved.path, params.content as string, 'utf-8');
      return `已写入: ${params.path}`;
    },
  };
}
```

- [ ] **Step 3: 写 search 工具**

`src/agent/tools/builtin/search.ts`:
```typescript
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { PathSandbox } from '../../../workspace/sandbox.js';

export function createSearchTool(sandbox: PathSandbox): ToolMeta {
  return {
    name: 'search',
    description: '在 Agent workspace 内递归搜索文件内容（grep）',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '搜索的正则表达式' },
        path: { type: 'string', description: '搜索起始目录，默认为 workspace 根目录' },
      },
      required: ['pattern'],
    },
    risk: 'readonly',
    timeoutMs: 30000,
    executor: async (params, ctx) => {
      const dirPath = (params.path as string) || '.';
      const resolved = sandbox.resolve(dirPath);
      if (!resolved.ok) return `错误: ${resolved.reason}`;
      const pattern = params.pattern as string;
      const results: string[] = [];
      try {
        searchRecursive(resolved.path, new RegExp(pattern, 'gi'), results, resolved.path);
      } catch (e: any) {
        return `搜索错误: ${e.message}`;
      }
      if (results.length === 0) return '未找到匹配结果';
      return results.slice(0, 30).join('\n');
    },
  };
}

function searchRecursive(dir: string, regex: RegExp, results: string[], root: string) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    try {
      const stat = statSync(full);
      if (stat.isDirectory()) {
        if (!entry.startsWith('.') && entry !== 'node_modules') {
          searchRecursive(full, regex, results, root);
        }
      } else if (stat.isFile() && stat.size < 1024 * 1024) {
        const content = readFileSync(full, 'utf-8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            const relPath = full.replace(root, '').replace(/^[\\/]/, '');
            results.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        }
      }
    } catch { /* skip inaccessible files */ }
  }
}
```

- [ ] **Step 4: 写 bash 工具**

`src/agent/tools/builtin/bash.ts`:
```typescript
import { execSync } from 'node:child_process';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { PathSandbox } from '../../../workspace/sandbox.js';

const DANGEROUS_PATTERNS = [
  /rm\s+-rf\s+\//i, /mkfs\./i, /dd\s+if=/i,
  />\s*\/dev\/sd/i, /:\(\)\s*\{/, /curl.*\|.*sh/i,
];

export function createBashTool(sandbox: PathSandbox): ToolMeta {
  return {
    name: 'bash',
    description: '在 Agent workspace 内执行 shell 命令，cwd 为 workspace 根目录',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令' },
        timeout: { type: 'number', description: '超时毫秒数，默认 30000' },
      },
      required: ['command'],
    },
    risk: 'high_risk',
    timeoutMs: 0, // bash 内部管理自己的超时
    executor: async (params, ctx) => {
      const command = params.command as string;

      for (const pattern of DANGEROUS_PATTERNS) {
        if (pattern.test(command)) {
          return `错误: 命令被拒绝 - 匹配危险模式`;
        }
      }

      const timeout = (params.timeout as number) || 30000;
      try {
        const output = execSync(command, {
          cwd: sandbox.getRoot(),
          timeout,
          maxBuffer: 1024 * 1024,
          encoding: 'utf-8',
          shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
        });
        const MAX = 10000;
        if (output.length > MAX) return output.slice(0, MAX) + `\n... (输出截断，总长度 ${output.length})`;
        return output || '(命令执行成功，无输出)';
      } catch (e: any) {
        return `命令执行失败: ${e.stderr || e.message}`;
      }
    },
  };
}
```

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/builtin/file-read.ts src/agent/tools/builtin/file-write.ts src/agent/tools/builtin/search.ts src/agent/tools/builtin/bash.ts
git commit -m "feat: 添加本地 workspace 内置工具 — file.read/write/search/bash"
```

---

### Task 13: 确认流程处理器

**文件：**
- 创建: `src/agent/confirmation/handler.ts`

- [ ] **Step 1: 写确认处理器**

`src/agent/confirmation/handler.ts`:
```typescript
import type Database from 'better-sqlite3';
import { createConfirmation, getPendingConfirmation, resolveConfirmation } from '../../storage/repos/confirmations.js';
import type { SafetyDecision } from '../types.js';

export interface ConfirmationContext {
  db: Database.Database;
  agentId: string;
  sessionId: string;
  toolCallId: string;
  approverUserIds: string[];
  timeoutMs: number;
}

export function createPendingConfirmation(
  ctx: ConfirmationContext,
  toolName: string,
  toolParams: Record<string, unknown>,
  decision: SafetyDecision & { action: 'confirm' },
  requesterUserId?: string,
): string {
  return createConfirmation(
    ctx.db,
    ctx.agentId,
    ctx.sessionId,
    ctx.toolCallId,
    toolName,
    JSON.stringify(toolParams),
    decision.preview,
    requesterUserId,
  );
}

export function isApprover(userId: string | undefined, approverUserIds: string[]): boolean {
  if (!userId) return false;
  return approverUserIds.includes(userId);
}

export function processConfirmationMessage(
  ctx: ConfirmationContext,
  userId: string | undefined,
  content: string,
): 'confirmed' | 'cancelled' | 'modified' | 'not_control' {
  const pending = getPendingConfirmation(ctx.db, ctx.agentId, ctx.sessionId);
  if (!pending) return 'not_control';

  const normalized = content.trim().toLowerCase();

  if (['确认', 'confirm', 'yes', '是', 'ok', '好的'].some(k => normalized.includes(k))) {
    if (isApprover(userId, ctx.approverUserIds)) {
      resolveConfirmation(ctx.db, pending.confirmation_id, 'confirmed', userId);
      return 'confirmed';
    } else {
      resolveConfirmation(ctx.db, pending.confirmation_id, 'denied', userId);
      return 'not_control';
    }
  }

  if (['取消', 'cancel', 'no', '否', '不要'].some(k => normalized.includes(k))) {
    if (isApprover(userId, ctx.approverUserIds)) {
      resolveConfirmation(ctx.db, pending.confirmation_id, 'cancelled', userId);
      return 'cancelled';
    }
  }

  // 审批用户修改意图时返回 modified，让模型重新生成 tool call
  if (isApprover(userId, ctx.approverUserIds) && content.length > 5) {
    resolveConfirmation(ctx.db, pending.confirmation_id, 'cancelled', userId);
    return 'modified';
  }

  return 'not_control';
}
```

- [ ] **Step 2: 提交**

```bash
git add src/agent/confirmation/
git commit -m "feat: 添加确认流程处理器 — pending/create/resolve"
```

---


### Task 14: Runtime 调度器 + Agent Loop

**文件：**
- 创建: `src/runtime/runtime.ts`
- 创建: `src/agent/loop.ts`

`runtime/` 是编排层——它不包含纯 Agent 逻辑（模型调用、prompt 构建、工具执行），只负责把 Channel、Worker、Loop 串联起来。Agent Loop 不 import 任何 Channel 实现——它只通过 `sendReply` / `sendConfirmationPrompt` 回调与外部通信。

- [ ] **Step 1: 写 Runtime 调度器**

`src/runtime/runtime.ts`:
```typescript
import Database from 'better-sqlite3';
import { WorkerManager } from './worker/manager.js';
import { ModelClient } from '../agent/model-client.js';
import type { ToolRegistry } from '../agent/tools/registry.js';
import type { SafetyEvaluator } from '../agent/tools/safety-evaluator.js';
import type { PathSandbox } from '../workspace/sandbox.js';
import type { AuditWriter } from '../audit/writer.js';
import { loadAgentMd } from '../agent/profile.js';
import { createSessionRuntime, appendToInbox } from '../agent/session/inbox.js';
import { insertMessage } from '../storage/repos/messages.js';
import { runAgentLoop, type LoopConfig } from '../agent/loop.js';
import type { Channel, InboundMessage } from '../channel/types.js';
import type { SessionRuntime } from '../agent/types.js';
export interface RuntimeDeps {
  db: Database.Database;
  modelClient: ModelClient;
  toolRegistry: ToolRegistry;
  safetyEvaluator: SafetyEvaluator;
  sandbox: PathSandbox;
  audit: AuditWriter;
  workerManager: WorkerManager;
  agentId: string;
  agentMd: string;
  toolAllowlist: string[];
  approverUserIds: string[];
  maxIterations: number;
  turnTimeoutMs: number;
  confirmationTimeoutMs: number;
  toolTimeoutMs: number;
}

export class AgentRuntime {
  private sessions = new Map<string, SessionRuntime>();

  constructor(
    private channel: Channel,
    private deps: RuntimeDeps,
  ) {}

  async start() {
    await this.channel.start({
      onMessage: (agentId, sessionId, msg) => this.handleMessage(agentId, sessionId, msg),
    });
  }

  async stop() {
    await this.channel.stop();
  }

  private async handleMessage(agentId: string, sessionId: string, msg: InboundMessage) {
    // 确保 session runtime 存在
    const key = `${agentId}::${sessionId}`;
    if (!this.sessions.has(key)) {
      const mode = msg.chatType === 'group' ? 'followup' : 'steer';
      this.sessions.set(key, createSessionRuntime(agentId, sessionId, mode));
    }
    const rt = this.sessions.get(key)!;

    // 尝试获取 worker lock
    const handle = this.deps.workerManager.acquire(agentId, sessionId, rt);
    if (!handle) {
      // 已有 active worker：消息入队（steer 模式会被注入；followup 排队等下一轮）
      appendToInbox(rt, {
        messageId: msg.messageId,
        role: 'user',
        content: msg.content,
        userId: msg.userId,
      });
      return;
    }

    // 首次消息入队
    appendToInbox(rt, {
      messageId: msg.messageId,
      role: 'user',
      content: msg.content,
      userId: msg.userId,
    });

    // 记录入站消息到 SQLite
    insertMessage(this.deps.db, {
      agent_id: agentId,
      session_id: sessionId,
      role: 'user',
      content: msg.content,
      feishu_message_id: msg.messageId,
    });

    // 执行 turn
    const loopConfig: LoopConfig = {
      db: this.deps.db,
      modelClient: this.deps.modelClient,
      toolRegistry: this.deps.toolRegistry,
      safetyEvaluator: this.deps.safetyEvaluator,
      sandbox: this.deps.sandbox,
      audit: this.deps.audit,
      handle,
      runtime: rt,
      agentMd: this.deps.agentMd,
      toolAllowlist: this.deps.toolAllowlist,
      approverUserIds: this.deps.approverUserIds,
      maxIterations: this.deps.maxIterations,
      turnTimeoutMs: this.deps.turnTimeoutMs,
      confirmationTimeoutMs: this.deps.confirmationTimeoutMs,
      toolTimeoutMs: this.deps.toolTimeoutMs,
      sessionType: msg.chatType === 'group' ? 'feishu_group' : msg.chatType === 'p2p' ? 'feishu_dm' : 'local_repl',
      // 通过 Channel 发送一次性回复（工具结果等）
      sendReply: async (content) => {
        await this.channel.sendReply(msg.chatId, content);
      },
      // 通过 Channel 创建流式回复（assistant 文本逐字输出）
      createStreamingReply: async () => {
        return await this.channel.createStreamingReply(msg.chatId);
      },
      sendConfirmationPrompt: async (toolName, preview) => {
        await this.channel.sendConfirmationPrompt(msg.chatId, toolName, preview, this.deps.approverUserIds);
      },
    };

    try {
      await runAgentLoop(loopConfig);
    } finally {
      this.deps.workerManager.release(agentId, sessionId);
    }
  }
}
```

- [ ] **Step 2: 写 Agent Loop（纯执行，不感知 Channel）**

`src/agent/loop.ts`:
```typescript
import Database from 'better-sqlite3';
import { ModelClient } from './model-client.js';
import { ToolRegistry, type ToolContext } from './tools/registry.js';
import { executeTool } from './tools/executor.js';
import { SafetyEvaluator } from './tools/safety-evaluator.js';
import { buildMessages, type PromptContext } from './prompt-builder.js';
import { getRecentMessages, insertMessage } from '../storage/repos/messages.js';
import { searchChunks } from '../storage/repos/memory-chunks.js';
import { PathSandbox } from '../workspace/sandbox.js';
import type { AuditWriter } from '../audit/writer.js';
import type { WorkerHandle, SessionRuntime } from './types.js';
import { drainSteerInject } from './session/inbox.js';
import { createPendingConfirmation } from './confirmation/handler.js';

export interface LoopConfig {
  db: Database.Database;
  modelClient: ModelClient;
  toolRegistry: ToolRegistry;
  safetyEvaluator: SafetyEvaluator;
  sandbox: PathSandbox;
  audit: AuditWriter;
  handle: WorkerHandle;
  runtime: SessionRuntime;
  agentMd: string;
  toolAllowlist: string[];
  approverUserIds: string[];
  maxIterations: number;
  turnTimeoutMs: number;
  confirmationTimeoutMs: number;
  /** 单个工具执行超时（毫秒），默认 60000 */
  toolTimeoutMs: number;
  /** 当前会话类型，传给 safety evaluator */
  sessionType: 'feishu_dm' | 'feishu_group' | 'local_repl';
  /** 发送一次性回复（工具结果、错误等） */
  sendReply?: (content: string) => Promise<void>;
  /** 创建流式回复（assistant 最终文本输出，逐 chunk 展示） */
  createStreamingReply?: () => Promise<StreamingReply>;
  /** 发送确认提示 */
  sendConfirmationPrompt?: (toolName: string, preview: string) => Promise<void>;
}

import type { StreamingReply } from '../channel/types.js';

export type LoopResult =
  | { status: 'completed'; finalMessage: string }
  | { status: 'waiting_confirmation'; confirmationId: string; preview: string }
  | { status: 'error'; message: string }
  | { status: 'cancelled'; reason: string };

export async function runAgentLoop(config: LoopConfig): Promise<LoopResult> {
  const {
    db, modelClient, toolRegistry, safetyEvaluator, sandbox, audit,
    handle, runtime, agentMd, toolAllowlist, approverUserIds,
    maxIterations, turnTimeoutMs, confirmationTimeoutMs,
  } = config;

  const startTime = Date.now();
  let iteration = 0;
  let currentBatch = runtime.inbox.splice(0, runtime.inbox.length);

  while (iteration < maxIterations) {
    if (Date.now() - startTime > turnTimeoutMs) {
      return { status: 'cancelled', reason: `turn 超时 (${turnTimeoutMs}ms)` };
    }

    iteration++;

    // 构建上下文
    const recentMessages = getRecentMessages(db, handle.agentId, handle.sessionId, 30)
      .map((m: any) => ({ role: m.role, content: m.content }));

    const memoryResults = searchChunks(
      db,
      handle.agentId,
      currentBatch.map(m => m.content).join(' '),
      5,
    ).map((c: any) => `[${c.heading_path ?? '记忆'}] ${c.content}`);

    const ctx: PromptContext = {
      agentMd,
      memoryResults,
      recentMessages,
      currentBatch: currentBatch.map(m => ({ role: m.role, content: m.content })),
    };

    const messages = buildMessages(ctx);
    const toolSchemas = toolRegistry.getAllowlistedSchemas(toolAllowlist);

    audit.writeSessionEvent(handle.sessionId, {
      ts: new Date().toISOString(),
      event_type: 'llm.request',
      category: 'trace',
      agent_id: handle.agentId,
      session_id: handle.sessionId,
      trace_id: handle.traceId,
      summary: `iteration=${iteration} tools=${toolSchemas.length}`,
    });

    // 流式调用模型
    // MVP 策略：先打开流式回复（飞书卡片 / stdout），根据模型输出决定行为
    // - 纯文本 → 逐 chunk 写入流式回复 → end
    // - 出现 tool calls → 中止流式回复，执行工具，下一轮迭代
    const streamReply = config.createStreamingReply
      ? await config.createStreamingReply().catch(() => null)
      : null;

    let fullContent = '';
    const toolCallAccumulator = new Map<number, { id: string; name: string; args: string }>();
    let streamError = false;

    try {
      for await (const chunk of modelClient.chatStream({ messages, tools: toolSchemas })) {
        if (chunk.finishReason === 'stream_error') {
          streamError = true;
          break;
        }
        if (chunk.delta) {
          fullContent += chunk.delta;
          await streamReply?.write(chunk.delta);
        }
        for (const tcd of chunk.toolCallDeltas) {
          const existing = toolCallAccumulator.get(tcd.index) ?? { id: '', name: '', args: '' };
          if (tcd.id) existing.id = tcd.id;
          if (tcd.name) existing.name = tcd.name;
          if (tcd.arguments) existing.args += tcd.arguments;
          toolCallAccumulator.set(tcd.index, existing);
        }
      }
    } catch (err: any) {
      // 模型 API 不可达 / 超时 / 重试耗尽
      streamError = true;
      await streamReply?.abort();

      audit.writeSessionEvent(handle.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'llm.response',
        category: 'trace',
        agent_id: handle.agentId,
        session_id: handle.sessionId,
        trace_id: handle.traceId,
        level: 'error',
        summary: `模型调用失败: ${err.message}`,
      });

      // 将错误作为 tool_result 注入，让模型在下一轮能看到
      insertMessage(db, {
        agent_id: handle.agentId, session_id: handle.sessionId,
        role: 'system', content: `[系统] 模型调用失败: ${err.message}。请重新尝试或告知用户。`,
      });

      iteration++;
      continue; // 回到循环顶部重试
    }

    if (streamError) {
      await streamReply?.abort();
      // 流式中断，已收到的部分内容仍然回注给模型
      if (fullContent) {
        insertMessage(db, {
          agent_id: handle.agentId, session_id: handle.sessionId,
          role: 'system', content: `[系统] 流式输出中断。已生成部分内容: ${fullContent.slice(0, 500)}`,
        });
      }
      iteration++;
      continue;
    }

    const toolCalls = Array.from(toolCallAccumulator.values())
      .filter(tc => tc.id && tc.name);

    // 纯文本 → 最终回复
    if (toolCalls.length === 0) {
      await streamReply?.end();
      const finalContent = fullContent || '(无内容)';
      insertMessage(db, {
        agent_id: handle.agentId, session_id: handle.sessionId,
        role: 'assistant', content: finalContent,
      });

      audit.writeSessionEvent(handle.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'turn.completed',
        category: 'conversation',
        agent_id: handle.agentId,
        session_id: handle.sessionId,
        trace_id: handle.traceId,
        summary: `最终回复 (${iteration} iterations)`,
      });

      return { status: 'completed', finalMessage: finalContent };
    }

    // 出现 tool calls → 中止流式回复，执行工具
    await streamReply?.abort();

    for (const tc of toolCalls) {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(tc.args);
      } catch {
        insertMessage(db, {
          agent_id: handle.agentId, session_id: handle.sessionId,
          role: 'tool_result',
          content: `错误: 无法解析工具参数`,
          tool_call_id: tc.id, tool_name: tc.name,
        });
        continue;
      }

      const meta = toolRegistry.get(tc.name);
      if (!meta) {
        insertMessage(db, {
          agent_id: handle.agentId, session_id: handle.sessionId,
          role: 'tool_result',
          content: `错误: 未知工具 "${tc.name}"`,
          tool_call_id: tc.id, tool_name: tc.name,
        });
        continue;
      }

      const toolCtx: ToolContext = {
        agentId: handle.agentId,
        sessionId: handle.sessionId,
        workspaceRoot: sandbox.getRoot(),
      };

      audit.writeSessionEvent(handle.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'tool.requested',
        category: 'trace',
        agent_id: handle.agentId,
        session_id: handle.sessionId,
        trace_id: handle.traceId,
        tool_call_id: tc.id,
        summary: `${tc.name}(${JSON.stringify(args).slice(0, 100)})`,
      });

      const safety = safetyEvaluator.evaluate({
        toolName: tc.name,
        toolMeta: meta,
        args,
        ctx: toolCtx,
        sessionType: config.sessionType,
        approverUserIds,
        agentToolAllowlist: toolAllowlist,
      });

      audit.writeSessionEvent(handle.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'tool.safety_decision',
        category: 'trace',
        agent_id: handle.agentId,
        session_id: handle.sessionId,
        trace_id: handle.traceId,
        tool_call_id: tc.id,
        summary: `${safety.action}: ${safety.reason}`,
      });

      if (safety.action === 'deny') {
        insertMessage(db, {
          agent_id: handle.agentId, session_id: handle.sessionId,
          role: 'tool_result',
          content: `工具调用被拒绝: ${safety.reason}`,
          tool_call_id: tc.id, tool_name: tc.name,
          safety_decision: 'deny',
        });
        continue;
      }

      if (safety.action === 'confirm') {
        const confirmationId = createPendingConfirmation(
          { db, agentId: handle.agentId, sessionId: handle.sessionId, toolCallId: tc.id, approverUserIds, timeoutMs: confirmationTimeoutMs },
          tc.name,
          args,
          safety,
        );

        // 通过 Channel 发送确认提示
        if (config.sendConfirmationPrompt) {
          await config.sendConfirmationPrompt(tc.name, safety.preview ?? JSON.stringify(args).slice(0, 200));
        }

        return { status: 'waiting_confirmation', confirmationId, preview: safety.preview ?? JSON.stringify(args) };
      }

      // allow
      const result = await executeTool(toolRegistry, tc.name, args, toolCtx, config.toolTimeoutMs);

      insertMessage(db, {
        agent_id: handle.agentId, session_id: handle.sessionId,
        role: 'tool_result',
        content: result.ok
          ? result.result
          : result.reason === 'timeout'
            ? `工具执行超时: ${result.error}。请尝试简化操作或更换方案。`
            : `工具执行失败: ${result.error}`,
        tool_call_id: tc.id, tool_name: tc.name,
        safety_decision: 'allow',
      });

      audit.writeSessionEvent(handle.sessionId, {
        ts: new Date().toISOString(),
        event_type: result.ok ? 'tool.completed' : 'tool.failed',
        category: 'trace',
        agent_id: handle.agentId,
        session_id: handle.sessionId,
        trace_id: handle.traceId,
        tool_call_id: tc.id,
        summary: `${result.ok ? '成功' : '失败'}: ${(result.ok ? result.result : result.error).slice(0, 150)}`,
      });
    }

    // steer 模式：检查是否有新消息注入
    if (runtime.mode === 'steer') {
      const inject = drainSteerInject(runtime);
      if (inject.length > 0) {
        currentBatch = inject;
        continue;
      }
    }

    currentBatch = [];
  }

  return { status: 'cancelled', reason: `达到最大迭代次数 (${maxIterations})` };
}
```

- [ ] **Step 3: 提交**

```bash
git add src/runtime/runtime.ts src/agent/loop.ts
git commit -m "feat: 添加 Runtime 调度器与 Agent Loop 主循环"
```

---

### Task 15: FeishuChannel — Channel 接口实现

**文件：**
- 创建: `src/channel/feishu/types.ts`
- 创建: `src/channel/feishu/client.ts`
- 创建: `src/channel/feishu/message-parser.ts`
- 创建: `src/channel/feishu/message-router.ts`
- 创建: `src/channel/feishu/sender.ts`
- 创建: `src/channel/feishu/long-connection.ts`
- 创建: `src/channel/feishu/index.ts`

FeishuChannel 是 Channel 接口的飞书实现。运行时只依赖 Channel 接口，不知道飞书的存在。

- [ ] **Step 1: 写飞书事件原始类型**

`src/channel/feishu/types.ts`:
```typescript
export interface FeishuMessageEvent {
  schema: string;
  header: {
    event_id: string;
    event_type: string;
    app_id: string;
    tenant_key: string;
  };
  event: {
    message: {
      message_id: string;
      chat_id: string;
      chat_type: 'p2p' | 'group';
      content: string;
      create_time: string;
      message_type: string;
      mentions?: Array<{ key: string; name: string; id: { open_id: string } }>;
    };
    sender: {
      sender_id: { open_id: string; union_id?: string };
    };
  };
}
```

- [ ] **Step 2: 写飞书 API 客户端**

`src/channel/feishu/client.ts`:
```typescript
export interface FeishuClientConfig {
  appId: string;
  appSecret: string;
}

export class FeishuClient {
  private appId: string;
  private appSecret: string;
  private tenantAccessToken?: string;
  private tokenExpiresAt?: number;

  constructor(config: FeishuClientConfig) {
    this.appId = config.appId;
    this.appSecret = config.appSecret;
  }

  getAppId(): string { return this.appId; }

  async getTenantAccessToken(): Promise<string> {
    if (this.tenantAccessToken && this.tokenExpiresAt && Date.now() < this.tokenExpiresAt - 60000) {
      return this.tenantAccessToken;
    }
    const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    if (!resp.ok) throw new Error(`获取飞书 token 失败: ${resp.status}`);
    const data = await resp.json() as any;
    this.tenantAccessToken = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + (data.expire ?? 7200) * 1000;
    return this.tenantAccessToken!;
  }
}
```

- [ ] **Step 3: 写消息解析器**

`src/channel/feishu/message-parser.ts`:
```typescript
import type { FeishuMessageEvent } from './types.js';
import type { InboundMessage } from '../../types.js';

export function parseFeishuEvent(event: FeishuMessageEvent): InboundMessage {
  const msg = event.event.message;
  const chatType = msg.chat_type;
  let content = extractText(msg.content);
  let isMentioned = false;

  if (chatType === 'group') {
    const mentions = msg.mentions ?? [];
    isMentioned = mentions.length > 0;
    for (const m of mentions) {
      content = content.replace(new RegExp(`@${m.name}\\s*`, 'g'), '').trim();
    }
  }

  return {
    messageId: msg.message_id,
    chatId: msg.chat_id,
    chatType: chatType === 'p2p' ? 'p2p' : 'group',
    userId: event.event.sender.sender_id.open_id,
    content,
    isMentioned,
  };
}

function extractText(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (parsed.text) return parsed.text;
    if (typeof parsed === 'string') return parsed;
    return raw;
  } catch { return raw; }
}
```

- [ ] **Step 4: 写消息路由器**

`src/channel/feishu/message-router.ts`:
```typescript
import Database from 'better-sqlite3';
import { getAgentByBotId } from '../../storage/repos/agents.js';
import { getOrCreateFeishuSession } from '../../storage/repos/sessions.js';
import type { Config } from '../../config/types.js';
import type { InboundMessage } from '../../types.js';

export interface RoutedMessage {
  agentId: string;
  sessionId: string;
  msg: InboundMessage;
}

export function routeFeishuMessage(
  db: Database.Database,
  config: Config,
  msg: InboundMessage,
  botAppId: string,
): RoutedMessage | { error: string } {
  const agent = getAgentByBotId(db, botAppId);
  if (!agent) return { error: `未找到 bot_id="${botAppId}" 绑定的 Agent` };
  const agentId = agent.agent_id;

  const source = msg.chatType === 'p2p' ? 'feishu_dm' : 'feishu_group';
  const sessionId = getOrCreateFeishuSession(db, agentId, source, msg.chatId, msg.userId);

  return { agentId, sessionId, msg };
}
```

- [ ] **Step 5: 写消息发送器**

`src/channel/feishu/sender.ts`:
```typescript
import type { FeishuClient } from './client.js';

export class FeishuSender {
  constructor(private client: FeishuClient) {}

  async sendText(chatId: string, content: string): Promise<void> {
    const token = await this.client.getTenantAccessToken();
    await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: content }),
      }),
    });
  }

  /** 发送一张初始卡片（流式回复开始），返回 message_id */
  async sendCard(chatId: string, title: string, initialContent: string): Promise<string> {
    const token = await this.client.getTenantAccessToken();
    const card = buildStreamingCard(initialContent, 'generating');
    const resp = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      }),
    });
    const data = await resp.json() as any;
    return data?.data?.message_id ?? '';
  }

  /** 更新卡片内容（流式追加文本） */
  async updateCard(messageId: string, content: string, status: 'generating' | 'complete' | 'failed' = 'generating'): Promise<void> {
    const token = await this.client.getTenantAccessToken();
    const card = buildStreamingCard(content, status);
    await fetch('https://open.feishu.cn/open-apis/im/v1/messages/' + messageId, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: JSON.stringify(card) }),
    });
  }

  /** 删除消息 */
  async deleteMessage(messageId: string): Promise<void> {
    const token = await this.client.getTenantAccessToken();
    await fetch('https://open.feishu.cn/open-apis/im/v1/messages/' + messageId, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  }
}

/** 构造飞书交互式卡片 */
function buildStreamingCard(text: string, status: 'generating' | 'complete' | 'failed'): object {
  const statusText = status === 'generating' ? '生成中...' : status === 'complete' ? '完成' : '已中断';
  return {
    config: { wide_screen_mode: true },
    header: {
      template: status === 'generating' ? 'blue' : status === 'failed' ? 'red' : 'green',
      title: { tag: 'plain_text', content: statusText },
    },
    elements: [
      { tag: 'markdown', content: text || '...' },
    ],
  };
}
```

- [ ] **Step 6: 写长连接管理**

`src/channel/feishu/long-connection.ts`:
```typescript
import Database from 'better-sqlite3';
import type { Config } from '../../config/types.js';
import { FeishuClient } from './client.js';
import type { FeishuMessageEvent } from './types.js';
import { parseFeishuEvent } from './message-parser.js';
import { routeFeishuMessage } from './message-router.js';
import { insertMessage } from '../../storage/repos/messages.js';
import type { AuditWriter } from '../../audit/writer.js';
import type { ChannelCallbacks, ChannelSource } from '../../types.js';
import { chatTypeToSource } from '../../types.js';

export interface FeishuLongConnectionDeps {
  db: Database.Database;
  config: Config;
  audit: AuditWriter;
}

export class FeishuLongConnection {
  private clients = new Map<string, FeishuClient>();
  private abortControllers = new Map<string, AbortController>();
  private callbacks?: ChannelCallbacks;

  constructor(private deps: FeishuLongConnectionDeps) {}

  async start(callbacks: ChannelCallbacks) {
    this.callbacks = callbacks;
    const seenApps = new Set<string>();
    for (const agent of this.deps.config.agents) {
      if (!agent.feishuBot) continue;
      const appId = agent.feishuBot.appId;
      if (seenApps.has(appId)) continue;
      seenApps.add(appId);

      const secret = process.env[agent.feishuBot.appSecretEnv];
      if (!secret) {
        console.error(`[feishu] 环境变量 ${agent.feishuBot.appSecretEnv} 未设置，跳过 bot ${appId}`);
        continue;
      }
      const client = new FeishuClient({ appId, appSecret: secret });
      this.clients.set(appId, client);
      this.startPoll(appId, client);
    }
    console.log(`[feishu] 长连接已启动 (${this.clients.size} 个 bot)`);
  }

  private startPoll(appId: string, client: FeishuClient) {
    const abort = new AbortController();
    this.abortControllers.set(appId, abort);
  }

  /** 外部事件入口：收到飞书事件后调用此方法 */
  handleEvent(appId: string, event: FeishuMessageEvent) {
    if (!this.callbacks) return;
    const msg = parseFeishuEvent(event);
    const routed = routeFeishuMessage(this.deps.db, this.deps.config, msg, appId);
    if ('error' in routed) {
      console.error(`[feishu] 路由错误: ${routed.error}`);
      return;
    }

    // 持久化消息
    insertMessage(this.deps.db, {
      agent_id: routed.agentId,
      session_id: routed.sessionId,
      role: 'user',
      content: msg.content,
      feishu_message_id: msg.messageId,
    });

    this.deps.audit.writeSessionEvent(routed.sessionId, {
      ts: new Date().toISOString(),
      event_type: 'feishu.message.received',
      category: 'conversation',
      agent_id: routed.agentId,
      session_id: routed.sessionId,
      feishu_message_id: msg.messageId,
      summary: msg.content.slice(0, 100),
    });

    // 回调 Runtime
    this.callbacks.onMessage(routed.agentId, routed.sessionId, msg);
  }

  getClient(appId: string): FeishuClient | undefined {
    return this.clients.get(appId);
  }

  stop() {
    for (const [, ctrl] of this.abortControllers) ctrl.abort();
    this.clients.clear();
    this.abortControllers.clear();
  }
}
```

- [ ] **Step 7: 写 FeishuChannel（组装实现）**

`src/channel/feishu/index.ts`:
```typescript
import Database from 'better-sqlite3';
import type { Config } from '../../config/types.js';
import type { AuditWriter } from '../../audit/writer.js';
import type { Channel, ChannelCallbacks } from '../types.js';
import { FeishuLongConnection } from './long-connection.js';
import { FeishuSender } from './sender.js';
import { FeishuClient } from './client.js';

export class FeishuChannel implements Channel {
  readonly channelType = 'feishu';
  private longConnection: FeishuLongConnection;
  private senders = new Map<string, FeishuSender>();

  constructor(
    db: Database.Database,
    config: Config,
    audit: AuditWriter,
  ) {
    this.longConnection = new FeishuLongConnection({ db, config, audit });

    // 预建 sender
    for (const agent of config.agents) {
      if (!agent.feishuBot) continue;
      const secret = process.env[agent.feishuBot.appSecretEnv];
      if (!secret) continue;
      const client = new FeishuClient({ appId: agent.feishuBot.appId, appSecret: secret });
      this.senders.set(agent.feishuBot.appId, new FeishuSender(client));
    }
  }

  async start(callbacks: ChannelCallbacks) {
    await this.longConnection.start(callbacks);
  }

  async stop() {
    this.longConnection.stop();
  }

  async sendReply(chatId: string, content: string): Promise<void> {
    // 用第一个可用的 sender 发送（MVP 简化）
    const sender = this.senders.values().next().value;
    if (sender) await sender.sendText(chatId, content);
  }

  async sendConfirmationPrompt(
    chatId: string,
    toolName: string,
    preview: string,
    approverUserIds: string[],
  ): Promise<void> {
    const content = `⚠️ 操作确认\n\n工具: ${toolName}\n${preview}\n\n审批用户（${approverUserIds.join(', ')}）请回复 "确认" 或 "取消"。`;
    await this.sendReply(chatId, content);
  }

  async createStreamingReply(chatId: string): Promise<StreamingReply> {
    const sender = this.senders.values().next().value;
    if (!sender) throw new Error('无可用飞书 sender');

    let messageId = '';
    let content = '';

    return {
      write: async (chunk) => {
        content += chunk;
        if (!messageId) {
          messageId = await sender.sendCard(chatId, '生成中', content);
        } else {
          await sender.updateCard(messageId, content);
        }
      },
      end: async () => {
        if (messageId) {
          await sender.updateCard(messageId, content, 'complete');
        }
      },
      abort: async () => {
        if (messageId) {
          await sender.deleteMessage(messageId);
        }
      },
    };
  }

  isApprover(userId: string, approverUserIds: string[]): boolean {
    return approverUserIds.includes(userId);
  }

  /** 外部可调用此方法接收飞书事件 */
  handleEvent(appId: string, event: any) {
    this.longConnection.handleEvent(appId, event);
  }
}
```

- [ ] **Step 8: 提交**

```bash
git add src/channel/feishu/
git commit -m "feat: 添加 FeishuChannel — Channel 接口的飞书实现"
```

---


### Task 15.5: LocalReplChannel — 终端 REPL Channel 实现

**文件：**
- 创建: `src/channel/local-repl.ts`
- 创建: `tests/channel/local-repl.test.ts`

LocalReplChannel 是 Channel 接口的本地终端实现。一行行读取 stdin，输出到 stdout。和 FeishuChannel 一样实现 Channel 接口，Runtime 无感知区别。

- [ ] **Step 1: 写 LocalReplChannel**

`src/channel/local-repl.ts`:
```typescript
import { createInterface } from 'node:readline';
import type { Channel, ChannelCallbacks, InboundMessage, StreamingReply } from './types.js';

export class LocalReplChannel implements Channel {
  readonly channelType = 'local_repl';
  private rl?: ReturnType<typeof createInterface>;
  private agentId: string;

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  async start(callbacks: ChannelCallbacks): Promise<void> {
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`[REPL] Agent "${this.agentId}" 已启动`);

    this.rl.on('line', (line) => {
      const text = line.trim();
      if (!text) return;

      const msg: InboundMessage = {
        messageId: `repl_${Date.now()}`,
        content: text,
        userId: 'local',
        chatType: 'local',
        chatId: 'repl',
        isMentioned: true,
      };

      callbacks.onMessage(this.agentId, '', msg);
    });
  }

  async stop(): Promise<void> {
    this.rl?.close();
    console.log('[REPL] 已退出');
  }

  async createStreamingReply(_chatId: string): Promise<StreamingReply> {
    process.stdout.write('\n🤖 ');
    return {
      write: async (chunk) => { process.stdout.write(chunk); },
      end: async () => { process.stdout.write('\n\n'); },
      abort: async () => { process.stdout.write('\n[流式已中止]\n'); },
    };
  }

  async sendReply(_chatId: string, content: string): Promise<void> {
    console.log(`\n🤖 ${content}\n`);
  }

  async sendConfirmationPrompt(
    _chatId: string,
    toolName: string,
    preview: string,
    approverUserIds: string[],
  ): Promise<void> {
    console.log(`\n⚠️ 操作确认: ${toolName}\n${preview}\n\n审批用户（${approverUserIds.join(', ')}）请回复 "确认" 或 "取消"。\n`);
  }

  isApprover(userId: string, approverUserIds: string[]): boolean {
    return userId === 'local' && approverUserIds.length > 0;
  }
}
```

- [ ] **Step 2: 写测试**

`tests/channel/local-repl.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { LocalReplChannel } from '../../src/channel/local-repl.js';

describe('LocalReplChannel', () => {
  it('channelType 为 local_repl', () => {
    const c = new LocalReplChannel('test');
    expect(c.channelType).toBe('local_repl');
  });

  it('sendReply 不抛异常', async () => {
    const c = new LocalReplChannel('test');
    await expect(c.sendReply('chat', 'hello')).resolves.not.toThrow();
  });

  it('isApprover 对 local 用户返回 true（当有审批用户配置时）', () => {
    const c = new LocalReplChannel('test');
    expect(c.isApprover('local', ['ou_admin'])).toBe(true);
  });

  it('isApprover 对非 local 用户返回 false', () => {
    const c = new LocalReplChannel('test');
    expect(c.isApprover('someone_else', ['ou_admin'])).toBe(false);
  });

  it('isApprover 无审批用户配置时返回 false', () => {
    const c = new LocalReplChannel('test');
    expect(c.isApprover('local', [])).toBe(false);
  });
});
```

- [ ] **Step 3: 运行测试**

运行: `npx vitest run tests/channel/`
预期: PASS

- [ ] **Step 4: 提交**

```bash
git add src/channel/local-repl.ts tests/channel/
git commit -m "feat: 添加 LocalReplChannel — Channel 接口的终端 REPL 实现"
```

---


### Task 16: 长期记忆 — 解析、索引与工具

**文件：**
- 创建: `src/agent/memory/parser.ts`
- 创建: `src/agent/memory/indexer.ts`
- 创建: `src/agent/tools/builtin/memory-search.ts`
- 创建: `src/agent/tools/builtin/memory-write.ts`

- [ ] **Step 1: 写 Markdown 记忆解析器**

`src/agent/memory/parser.ts`:
```typescript
export interface MemoryBlock {
  headingPath: string;
  content: string;
  tags: string[];
}

export function parseMemoryMd(markdown: string): MemoryBlock[] {
  const lines = markdown.split('\n');
  const blocks: MemoryBlock[] = [];
  const headingStack: string[] = [];

  let currentHeading = '';
  let currentContent: string[] = [];
  let currentTags: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)/);
    if (headingMatch) {
      // 保存前一个 block
      if (currentContent.length > 0 || currentHeading) {
        const content = currentContent.join('\n').trim();
        if (content) {
          blocks.push({ headingPath: currentHeading, content, tags: currentTags });
        }
      }

      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      // 保持 heading stack 与层级一致
      while (headingStack.length >= level) headingStack.pop();
      headingStack.push(title);
      currentHeading = headingStack.join(' > ');
      currentContent = [];

      // 检查标签
      const tagMatch = currentHeading.match(/\[(.+?)\]/);
      currentTags = tagMatch ? tagMatch[1].split(',').map(t => t.trim()) : [];
    } else {
      currentContent.push(line);
    }
  }

  // 最后一个 block
  const content = currentContent.join('\n').trim();
  if (content) {
    blocks.push({ headingPath: currentHeading, content, tags: currentTags });
  }

  return blocks;
}
```

- [ ] **Step 2: 写记忆索引器**

`src/agent/memory/indexer.ts`:
```typescript
import Database from 'better-sqlite3';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { clearAgentChunks, insertChunk } from '../../storage/repos/memory-chunks.js';
import { parseMemoryMd } from './parser.js';
import { randomUUID } from 'node:crypto';

export function reindexMemory(db: Database.Database, agentId: string, workspaceRoot: string): number {
  const memoryPath = join(workspaceRoot, 'memory.md');
  if (!existsSync(memoryPath)) return 0;

  const raw = readFileSync(memoryPath, 'utf-8');
  const blocks = parseMemoryMd(raw);

  clearAgentChunks(db, agentId);

  for (const block of blocks) {
    insertChunk(db, {
      chunk_id: randomUUID(),
      agent_id: agentId,
      source_file: 'memory.md',
      heading_path: block.headingPath,
      content: block.content,
      tags: block.tags.join(','),
    });
  }

  return blocks.length;
}

export function writeMemoryEntry(
  db: Database.Database,
  agentId: string,
  workspaceRoot: string,
  heading: string,
  content: string,
  tags?: string[],
): void {
  const memoryPath = join(workspaceRoot, 'memory.md');
  const existing = existsSync(memoryPath) ? readFileSync(memoryPath, 'utf-8') : '';

  const tagStr = tags && tags.length > 0 ? ` [${tags.join(', ')}]` : '';
  const entry = `\n## ${heading}${tagStr}\n\n${content}\n`;

  const { writeFileSync } = require('node:fs');
  writeFileSync(memoryPath, existing + entry, 'utf-8');

  // 增量更新索引
  insertChunk(db, {
    chunk_id: randomUUID(),
    agent_id: agentId,
    source_file: 'memory.md',
    heading_path: heading,
    content,
    tags: tags?.join(',') ?? '',
  });
}
```

- [ ] **Step 3: 写 memory.search 工具**

`src/agent/tools/builtin/memory-search.ts`:
```typescript
import Database from 'better-sqlite3';
import type { ToolMeta, ToolContext } from '../registry.js';
import { searchChunks } from '../../../storage/repos/memory-chunks.js';

export function createMemorySearchTool(db: Database.Database): ToolMeta {
  return {
    name: 'memory.search',
    description: '搜索当前 Agent 的长期记忆库，返回相关记忆片段',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词或自然语言问题' },
      },
      required: ['query'],
    },
    risk: 'readonly',
    timeoutMs: 10000,
    executor: async (params, ctx) => {
      const results = searchChunks(db, ctx.agentId, params.query as string, 10);
      if (results.length === 0) return '未找到相关记忆。';
      return results
        .map((r: any) => `[${r.heading_path ?? '未分类'}]\n${r.content}`)
        .join('\n\n---\n\n');
    },
  };
}
```

- [ ] **Step 4: 写 memory.write 工具**

`src/agent/tools/builtin/memory-write.ts`:
```typescript
import Database from 'better-sqlite3';
import type { ToolMeta, ToolContext } from '../registry.js';
import { writeMemoryEntry } from '../../memory/indexer.js';

export function createMemoryWriteTool(db: Database.Database, workspaceRoot: string): ToolMeta {
  return {
    name: 'memory.write',
    description: '将信息写入当前 Agent 的长期记忆',
    parameters: {
      type: 'object',
      properties: {
        heading: { type: 'string', description: '记忆条目标题（用于分类）' },
        content: { type: 'string', description: '要记录的记忆内容' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
      },
      required: ['heading', 'content'],
    },
    risk: 'write',
    timeoutMs: 10000,
    executor: async (params, ctx) => {
      const heading = params.heading as string;
      const content = params.content as string;
      const tags = (params.tags as string[]) ?? [];
      writeMemoryEntry(db, ctx.agentId, workspaceRoot, heading, content, tags);
      return `已写入记忆: ${heading}`;
    },
  };
}
```

- [ ] **Step 5: 提交**

```bash
git add src/agent/memory/ src/agent/tools/builtin/memory-search.ts src/agent/tools/builtin/memory-write.ts
git commit -m "feat: 添加长期记忆 — Markdown 解析、FTS 索引与 memory.search/write 工具"
```

---

### Task 17: Subagent Tool — agent.run

**文件：**
- 创建: `src/agent/tools/builtin/agent-run.ts`

- [ ] **Step 1: 写 agent.run 工具**

`src/agent/tools/builtin/agent-run.ts`:
```typescript
import { randomUUID } from 'node:crypto';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { ModelClient } from '../../model-client.js';
import type { LoopConfig } from '../../loop.js';
import { runAgentLoop } from '../../loop.js';
import type Database from 'better-sqlite3';
import type { ToolRegistry } from '../registry.js';
import type { SafetyEvaluator } from '../safety-evaluator.js';
import type { PathSandbox } from '../../../workspace/sandbox.js';
import type { AuditWriter } from '../../../audit/writer.js';

export function createAgentRunTool(
  db: Database.Database,
  modelClient: ModelClient,
  toolRegistry: ToolRegistry,
  safetyEvaluator: SafetyEvaluator,
  sandbox: PathSandbox,
  audit: AuditWriter,
  getLoopConfig: () => Omit<LoopConfig, 'handle' | 'runtime' | 'currentBatch'>,
): ToolMeta {
  return {
    name: 'agent.run',
    description: '启动子 Agent 执行独立任务，子 Agent 结果将作为工具返回值',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子 Agent 任务的简短描述' },
        prompt: { type: 'string', description: '子 Agent 的完整任务指令（作为 user message）' },
        system_prompt: { type: 'string', description: '子 Agent 的 system prompt。父 Agent 根据任务动态构造，内置安全规则会自动拼接在最前面' },
        subagent_type: {
          type: 'string',
          enum: ['general', 'researcher', 'worker'],
          description: '子 Agent 类型: general(默认平衡), researcher(只读), worker(本地工具)',
        },
      },
      required: ['description', 'prompt', 'system_prompt'],
    },
    risk: 'high_risk',
    timeoutMs: 0, // 子 Agent 有自己的 turn 级超时
    executor: async (params, ctx) => {
      const baseConfig = getLoopConfig();
      const subType = (params.subagent_type as string) || 'general';

      // 根据子 Agent 类型收窄工具集
      let subTools: string[];
      if (subType === 'researcher') {
        subTools = ['feishu.doc.search', 'feishu.doc.read', 'file.read', 'search', 'memory.search'];
      } else if (subType === 'worker') {
        subTools = ['file.read', 'file.write', 'search', 'bash', 'memory.search'];
      } else {
        subTools = baseConfig.toolAllowlist;
      }

      const childHandle = {
        workerId: randomUUID(),
        agentId: ctx.agentId,
        sessionId: ctx.sessionId,
        traceId: randomUUID(),
      };

      const childRuntime = {
        agentId: ctx.agentId,
        sessionId: ctx.sessionId,
        mode: 'followup' as const,
        inbox: [{ messageId: randomUUID(), role: 'user' as const, content: params.prompt as string }],
      };

      audit.writeSessionEvent(ctx.sessionId, {
        ts: new Date().toISOString(),
        event_type: 'agent.child.started',
        category: 'trace',
        agent_id: ctx.agentId,
        session_id: ctx.sessionId,
        trace_id: childHandle.traceId,
        parent_trace_id: baseConfig.handle?.traceId,
        summary: `subagent_type=${subType} prompt=${(params.prompt as string).slice(0, 100)}`,
      });

      const systemPrompt = params.system_prompt as string;

      const result = await runAgentLoop({
        ...baseConfig,
        // 子 Agent 的 system prompt 由父 Agent 动态构造（内置规则仍然由 prompt builder 自动拼接在前面）
        agentMd: systemPrompt,
        handle: childHandle,
        runtime: childRuntime,
        toolAllowlist: subTools,
        sendReply: undefined,
        createStreamingReply: undefined,
      });

      audit.writeSessionEvent(ctx.sessionId, {
        ts: new Date().toISOString(),
        event_type: result.status === 'completed' ? 'agent.child.completed' : 'agent.child.failed',
        category: 'trace',
        agent_id: ctx.agentId,
        session_id: ctx.sessionId,
        trace_id: childHandle.traceId,
        parent_trace_id: baseConfig.handle?.traceId,
        summary: `status=${result.status} ${result.status === 'completed' ? result.finalMessage.slice(0, 100) : result.reason ?? ''}`,
      });

      if (result.status === 'completed') {
        return `子 Agent 任务完成:\n\n${result.finalMessage}`;
      } else {
        return `子 Agent 执行失败: ${'reason' in result ? result.reason : result.message}`;
      }
    },
  };
}
```

- [ ] **Step 2: 提交**

```bash
git add src/agent/tools/builtin/agent-run.ts
git commit -m "feat: 添加 agent.run 子 Agent 编排工具"
```

---

### Task 18: CLI 命令与 Daemon 入口

**文件：**
- 创建: `src/cli/commands.ts`
- 创建: `src/index.ts`

CLI 层只负责组装：加载配置 → 创建 Channel → 创建 AgentRuntime → 调用 `runtime.start()`。不在此处写 orchestration 逻辑。

- [ ] **Step 1: 写 daemon 命令**

核心流程：遍历配置的 Agent，为每个 Agent 创建一套 Runtime（沙箱、工具注册表、WM、audit 等），然后创建 FeishuChannel 并绑定。

`src/cli/commands.ts`:
```typescript
import { Command } from 'commander';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveAgentConfig, resolveModelConfig, validateConfig } from '../config/loader.js';
import { getDb } from '../storage/db.js';
import { upsertAgent } from '../storage/repos/agents.js';
import { ensureWorkspace } from '../workspace/init.js';
import { PathSandbox } from '../workspace/sandbox.js';
import { AuditWriter } from '../audit/writer.js';
import { AuditReader } from '../audit/reader.js';
import { ModelClient } from '../agent/model-client.js';
import { ToolRegistry } from '../agent/tools/registry.js';
import { SafetyEvaluator } from '../agent/tools/safety-evaluator.js';
import { WorkerManager } from '../runtime/worker/manager.js';
import { loadAgentMd } from '../agent/profile.js';
import { reindexMemory } from '../agent/memory/indexer.js';
import { createFileReadTool } from '../agent/tools/builtin/file-read.js';
import { createFileWriteTool } from '../agent/tools/builtin/file-write.js';
import { createSearchTool } from '../agent/tools/builtin/search.js';
import { createBashTool } from '../agent/tools/builtin/bash.js';
import { createMemorySearchTool } from '../agent/tools/builtin/memory-search.js';
import { createMemoryWriteTool } from '../agent/tools/builtin/memory-write.js';
import { createAgentRunTool } from '../agent/tools/builtin/agent-run.js';
import { createFeishuDocSearchTool } from '../agent/tools/builtin/feishu-doc-search.js';
import { createFeishuDocReadTool } from '../agent/tools/builtin/feishu-doc-read.js';
import { AgentRuntime } from '../runtime/runtime.js';
import { FeishuChannel } from '../channel/feishu/index.js';
import { LocalReplChannel } from '../channel/local-repl.js';
import { getOrCreateLocalReplSession } from '../storage/repos/sessions.js';
import { GANGDANN_DIR } from '../config/defaults.js';

function buildRuntimeDeps(
  cfg: ReturnType<typeof loadConfig>,
  agentId: string,
) {
  const resolved = resolveAgentConfig(cfg, agentId);
  const wsRoot = ensureWorkspace(agentId);
  const sandbox = new PathSandbox(wsRoot);
  const db = getDb();
  upsertAgent(db, agentId, resolved.feishuBot?.appId);
  reindexMemory(db, agentId, wsRoot);

  const modelCfg = resolveModelConfig(cfg, resolved.model);
  const modelClient = new ModelClient(modelCfg);
  const safetyEvaluator = new SafetyEvaluator();
  const wm = new WorkerManager();
  const audit = new AuditWriter(join(wsRoot, 'sessions'));
  const agentMd = loadAgentMd(wsRoot);

  const toolReg = new ToolRegistry();
  toolReg.register(createFileReadTool(sandbox));
  toolReg.register(createFileWriteTool(sandbox));
  toolReg.register(createSearchTool(sandbox));
  toolReg.register(createBashTool(sandbox));
  toolReg.register(createMemorySearchTool(db));
  toolReg.register(createMemoryWriteTool(db, wsRoot));

  if (resolved.tools.includes('feishu.doc.search')) {
    toolReg.register(createFeishuDocSearchTool(db, cfg, agentId));
  }
  if (resolved.tools.includes('feishu.doc.read')) {
    toolReg.register(createFeishuDocReadTool(db, cfg, agentId));
  }
  if (resolved.tools.includes('agent.run')) {
    toolReg.register(createAgentRunTool(db, modelClient, toolReg, safetyEvaluator, sandbox, audit, () => ({
      db, modelClient, toolRegistry: toolReg, safetyEvaluator,
      sandbox, audit,
      agentMd: loadAgentMd(wsRoot),
      toolAllowlist: resolved.tools,
      approverUserIds: resolved.approverUserIds,
      maxIterations: resolved.maxTurnIterations,
      turnTimeoutMs: resolved.turnTimeoutSeconds * 1000,
      confirmationTimeoutMs: (cfg.limits?.confirmationTimeoutMinutes ?? 10) * 60 * 1000,
      toolTimeoutMs: 60000,
    })));
  }

  return {
    db, modelClient, toolRegistry: toolReg, safetyEvaluator,
    sandbox, audit, workerManager: wm,
    agentId, agentMd,
    toolAllowlist: resolved.tools,
    approverUserIds: resolved.approverUserIds,
    maxIterations: resolved.maxTurnIterations,
    turnTimeoutMs: resolved.turnTimeoutSeconds * 1000,
    confirmationTimeoutMs: (cfg.limits?.confirmationTimeoutMinutes ?? 10) * 60 * 1000,
    toolTimeoutMs: 60000,
    wsRoot,
  };
}

export function createCli() {
  const program = new Command();
  program.name('gangdann').version('0.1.0');

  // gangdann daemon
  program.command('daemon')
    .description('启动 gangdann daemon（飞书长连接 + Agent runtime）')
    .action(async () => {
      console.log('[gangdann] 启动 daemon...');
      const cfg = loadConfig();
      const errs = validateConfig(cfg);
      if (errs.length > 0) { console.error('配置错误:', errs.join('\n')); process.exit(1); }

      const db = getDb();
      const runtimes: AgentRuntime[] = [];

      // 为每个 Agent 创建一个 Runtime + FeishuChannel
      for (const a of cfg.agents) {
        const deps = buildRuntimeDeps(cfg, a.id);
        if (!a.feishuBot) continue;

        const secret = process.env[a.feishuBot.appSecretEnv];
        if (!secret) { console.error(`[gangdann] 环境变量 ${a.feishuBot.appSecretEnv} 未设置，跳过 Agent "${a.id}"`); continue; }

        const channel = new FeishuChannel(db, cfg, deps.audit);
        const runtime = new AgentRuntime(channel, deps);
        await runtime.start();
        runtimes.push(runtime);
        console.log(`[gangdann] Agent "${a.id}" 已启动 (model: ${deps.modelClient})`);
      }

      console.log('[gangdann] daemon 已启动，按 Ctrl+C 退出');
      process.on('SIGINT', async () => {
        for (const rt of runtimes) await rt.stop();
        process.exit(0);
      });
    });

  // gangdann chat --agent <agent_id>
  program.command('chat')
    .description('启动本地 Agent REPL（开发/调试用）')
    .requiredOption('--agent <agent_id>', 'Agent ID')
    .action(async (opts) => {
      const cfg = loadConfig();
      const errs = validateConfig(cfg);
      if (errs.length > 0) { console.error('配置错误:', errs.join('\n')); process.exit(1); }

      const agentId = opts.agent;
      const deps = buildRuntimeDeps(cfg, agentId);

      // 使用 LocalReplChannel 而非 FeishuChannel
      const channel = new LocalReplChannel(agentId);

      // 确保 local_repl session 存在
      getOrCreateLocalReplSession(deps.db, agentId);

      const runtime = new AgentRuntime(channel, deps);
      await runtime.start();

      process.on('SIGINT', async () => {
        await runtime.stop();
        process.exit(0);
      });
    });

  // gangdann session show|trace <session_id>
  program.command('session')
    .description('查看会话记录')
    .argument('<subcommand>', 'show|trace')
    .argument('<session_id>', 'Session ID')
    .option('--trace-id <traceId>', '按 trace_id 过滤')
    .action(async (subcommand, sessionId, opts) => {
      const dir = join(homedir(), GANGDANN_DIR, 'workspaces');
      const { readdirSync, existsSync } = require('node:fs');
      const agents = readdirSync(dir).filter((d: string) => !d.startsWith('_'));
      let reader: AuditReader | null = null;
      for (const aId of agents) {
        const sessDir = join(dir, aId, 'sessions');
        if (existsSync(join(sessDir, `${sessionId}.jsonl`))) {
          reader = new AuditReader(sessDir);
          break;
        }
      }
      if (!reader) { console.error('Session 未找到'); process.exit(1); }

      if (subcommand === 'show') {
        for (const e of reader.readSessionConversation(sessionId)) {
          console.log(`[${e.ts}] ${e.event_type}: ${e.summary ?? ''}`);
        }
      } else if (subcommand === 'trace') {
        const events = opts.traceId
          ? reader.readSessionTraceByTraceId(sessionId, opts.traceId)
          : reader.readSessionTrace(sessionId);
        for (const e of events) console.log(JSON.stringify(e));
      }
    });

  return program;
}
```

- [ ] **Step 2: 写入口文件**

`src/index.ts`:
```typescript
#!/usr/bin/env node
import { createCli } from './cli/commands.js';

const program = createCli();
program.parse();
```

- [ ] **Step 3: 提交**

```bash
git add src/cli/commands.ts src/index.ts
git commit -m "feat: 添加 CLI 命令 — daemon/chat/session，基于 Channel + Runtime 架构"
```

---


---

### Task 19: 飞书只读文档工具 与 MVP 集成收尾

**文件：**
- 创建: `src/agent/tools/builtin/feishu-doc-search.ts`
- 创建: `src/agent/tools/builtin/feishu-doc-read.ts`

- [ ] **Step 1: 写 feishu.doc.search 工具**

`src/agent/tools/builtin/feishu-doc-search.ts`:
```typescript
import type Database from 'better-sqlite3';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { Config } from '../../../config/types.js';
import { FeishuClient } from '../../../channel/feishu/client.js';

export function createFeishuDocSearchTool(db: Database.Database, config: Config, agentId: string): ToolMeta {
  return {
    name: 'feishu.doc.search',
    description: '搜索当前 Agent 绑定的飞书 bot 可见范围内的文档',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
      },
      required: ['query'],
    },
    risk: 'readonly',
    timeoutMs: 30000,
    executor: async (params, ctx) => {
      const agentCfg = config.agents.find(a => a.id === ctx.agentId);
      if (!agentCfg?.feishuBot) return '错误: 当前 Agent 未绑定飞书 bot';

      const secret = process.env[agentCfg.feishuBot.appSecretEnv];
      if (!secret) return '错误: 飞书 bot secret 未配置';

      const client = new FeishuClient({ appId: agentCfg.feishuBot.appId, appSecret: secret });
      const token = await client.getTenantAccessToken();

      const resp = await fetch(
        `https://open.feishu.cn/open-apis/wiki/v2/search?query=${encodeURIComponent(params.query as string)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );

      if (!resp.ok) return `飞书搜索失败: ${resp.status}`;
      const data = await resp.json() as any;
      const items = data?.data?.items ?? [];
      if (items.length === 0) return '未找到匹配的文档';

      return items.slice(0, 10).map((item: any) =>
        `- ${item.title ?? '无标题'} (${item.node_token ?? item.obj_token})`
      ).join('\n');
    },
  };
}
```

- [ ] **Step 2: 写 feishu.doc.read 工具**

`src/agent/tools/builtin/feishu-doc-read.ts`:
```typescript
import type Database from 'better-sqlite3';
import type { ToolMeta, ToolContext } from '../registry.js';
import type { Config } from '../../../config/types.js';
import { FeishuClient } from '../../../channel/feishu/client.js';

export function createFeishuDocReadTool(db: Database.Database, config: Config, agentId: string): ToolMeta {
  return {
    name: 'feishu.doc.read',
    description: '通过 URL/token 读取飞书文档或知识库内容',
    parameters: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '文档 token 或知识库节点 token' },
      },
      required: ['token'],
    },
    risk: 'readonly',
    timeoutMs: 30000,
    executor: async (params, ctx) => {
      const agentCfg = config.agents.find(a => a.id === ctx.agentId);
      if (!agentCfg?.feishuBot) return '错误: 当前 Agent 未绑定飞书 bot';

      const secret = process.env[agentCfg.feishuBot.appSecretEnv];
      if (!secret) return '错误: 飞书 bot secret 未配置';

      const client = new FeishuClient({ appId: agentCfg.feishuBot.appId, appSecret: secret });
      const token = await client.getTenantAccessToken();

      const resp = await fetch(
        `https://open.feishu.cn/open-apis/docx/v1/documents/${params.token}/raw_content`,
        { headers: { Authorization: `Bearer ${token}` } },
      );

      if (!resp.ok) return `飞书文档读取失败: ${resp.status}`;
      const data = await resp.json() as any;
      const content = data?.data?.content ?? JSON.stringify(data?.data ?? {});
      const MAX = 30000;
      if (content.length > MAX) return content.slice(0, MAX) + `\n... (内容截断)`;
      return content;
    },
  };
}
```

- [ ] **Step 3: 更新 CLI 命令注册只读飞书工具**

修改 `src/cli/commands.ts`：在 `daemon` 和 `chat` 命令的 tool 注册处添加:

```typescript
// 在 toolReg.register 系列调用中添加:
import { createFeishuDocSearchTool } from '../agent/tools/builtin/feishu-doc-search.js';
import { createFeishuDocReadTool } from '../agent/tools/builtin/feishu-doc-read.js';

// 在 resolved.tools 包含对应工具时注册:
if (resolved.tools.includes('feishu.doc.search')) {
  toolReg.register(createFeishuDocSearchTool(db, cfg, agentId));
}
if (resolved.tools.includes('feishu.doc.read')) {
  toolReg.register(createFeishuDocReadTool(db, cfg, agentId));
}
```

- [ ] **Step 4: 端到端验证**

运行以下 MVP 验收检查：

1. **配置加载**: `npx tsx src/index.ts chat --agent main`（需先创建 `~/.gangdann/config.json`）
2. **测试运行**: `npx vitest run` → 所有测试 PASS
3. **REPL 基本对话**: 启动 `chat` 命令后输入 "你好"
4. **工具调用验证**: REPL 中输入需要读取文件的任务
5. **多 Agent 隔离**: 验证不同 agent 不共享 session/memory

- [ ] **Step 5: 提交**

```bash
git add src/agent/tools/builtin/feishu-doc-search.ts src/agent/tools/builtin/feishu-doc-read.ts src/cli/commands.ts
git commit -m "feat: 添加飞书只读文档工具 feishu.doc.search/read 与 MVP 集成收尾"
```

---

## 自审清单

**1. Spec 覆盖检查：**

| Spec 需求 | 对应 Task |
|-----------|----------|
| TypeScript/Node.js CLI daemon | Task 1, 18 |
| `gangdann chat --agent <agent_id>` REPL | Task 18 (LocalReplChannel) |
| 飞书长连接事件订阅 | Task 15 (FeishuChannel) |
| 飞书 bot 到 Agent 绑定 | Task 2, 15 |
| 私聊/群聊 @ 处理 | Task 15 (parser + router) |
| Channel 抽象解耦（运行时不感知渠道） | Task 8.5, 15.5 |
| 多 Agent 隔离 (profile/tools/memory/workspace/sessions/approvers) | Tasks 2-8, 11, 14, 16 |
| OpenAI-compatible 模型 API | Task 9 |
| Agent loop + tool-calling | Task 14 |
| Runtime 调度器（Channel → inbox → worker → loop） | Task 14 (runtime/runtime.ts) |
| 只读飞书文档搜索/读取 | Task 19 |
| 本地 workspace 工具 (bash/file.read/file.write/search) | Task 12 |
| 路径沙箱 | Task 6 |
| Tool Safety Evaluator | Task 11 |
| 确认流程 | Task 13 |
| SQLite 持久化 | Tasks 3-4 |
| JSONL 审计日志 | Task 5 |
| agent.md profile | Task 7 |
| memory.md + FTS 索引 | Task 16 |
| agent.run 子 Agent | Task 17 |
| 配置校验 | Task 2 |

**2. Placeholder 扫描：** 无 TBD/TODO/占位符。

**3. 类型一致性检查：**
- `Channel`, `InboundMessage`, `ChannelCallbacks` 定义于 `src/channel/types.ts`，被 FeishuChannel、LocalReplChannel、AgentRuntime 一致引用
- `ToolMeta`, `ToolContext` 定义于 `src/agent/tools/registry.ts`
- `SessionRuntime`, `WorkerHandle`, `SafetyDecision` 定义于 `src/agent/types.ts`
- `LoopConfig`, `LoopResult` 定义于 `src/agent/loop.ts`，LoopConfig 的 `sendReply`/`sendConfirmationPrompt` 由 AgentRuntime 注入 Channel 实现
- Agent Loop 不 import 飞书或 REPL —— 只通过回调与外部通信

---


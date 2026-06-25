# gangdann MVP 设计说明

日期：2026-06-23
状态：已确认草案

## 目标

`gangdann` 是一个私有飞书聊天 Agent 系统，以 CLI daemon 的方式运行。正式外部入口是飞书：用户通过飞书私聊一个或多个已配置机器人，或者在群聊中 `@机器人` 来交互。为了降低开发和验收成本，CLI 还提供一个本地 Agent Loop REPL，用于在不接入飞书时直接测试同一套 Agent runtime。

这里“多个机器人”的本质不是简单的多个飞书入口，而是多个不同的 Agent 智能体。每个 Agent 可以有不同的 system prompt、工具集、skills、memory、workspace 和审批配置。飞书机器人只是某个 Agent 的聊天入口。

MVP 聚焦于：

- 飞书长连接机器人入口。
- 本地 Agent Loop REPL，用于开发、调试和验收测试。
- 多 Agent 隔离。
- 每个 Agent 独立的 system prompt / tools / skills 预留 / memory。
- 多轮聊天。
- 只读飞书文档搜索、读取和总结。
- 本地 workspace 工具。
- 长期记忆。
- 工具安全评估和确认流程。
- Claude Code 风格的 `agent.run` 子 Agent 编排。

MVP 不包含 Web UI、桌面 UI、任务/日程/多维表格集成、飞书文档写入、飞书以外的正式外部消息 channel、通用 MCP 安装系统或完整 skills 安装系统。架构上会为后续 MCP 和 skills 预留扩展空间。

## 核心概念

### Agent

Agent 是 `gangdann` 的核心隔离单元。不同 Agent 代表不同智能体，而不仅仅是不同飞书机器人。

每个 Agent 可以拥有独立的：

- `agent_id`
- system prompt / profile：`agent.md`
- tool allowlist / tool policy
- skills 配置预留
- MCP 配置预留
- memory：`memory.md`
- workspace
- session 历史
- 审批用户 ID 列表
- 模型配置覆盖项

### Feishu Bot Binding

飞书机器人是 Agent 的入口绑定。MVP 中可以先约束为：

- 一个飞书 bot 绑定一个 Agent。
- 一个 Agent 可以先只绑定一个飞书 bot。
- 后续可扩展为一个 Agent 绑定多个入口，或者一个入口按规则路由到不同 Agent。

消息事件处理顺序：

1. 根据飞书 app/bot 信息解析 `bot_id`。
2. 通过配置找到对应 `agent_id`。
3. 在 `agent_id` 作用域内解析 `session_id`。
4. 使用该 Agent 的 prompt、tools、memory、workspace 和审批策略执行 turn。

### Local Agent Loop REPL

本地 Agent Loop REPL 是 CLI 提供的开发与测试入口，不是飞书以外的正式外部 channel。

约束：

- 命令形态为 `gangdann chat --agent <agent_id>`。
- REPL 每次读取终端输入的一行文本，并作为该 Agent 的一条 user message 进入 runtime。
- REPL 绕过飞书长连接、bot binding、群聊 `@` 解析、飞书消息去重和飞书用户身份解析。
- REPL 不绕过 Agent runtime、session、worker、prompt builder、memory、tools、Tool Safety Evaluator、确认流程或审计日志。
- REPL 创建的 session source 标记为 `local_repl`，用于和飞书 session 区分。
- REPL 只用于本地开发、调试和验收，不作为生产入口承诺。

## 产品范围

### MVP 包含

- 基于 Node.js/TypeScript 的 CLI daemon。
- CLI 本地 Agent Loop REPL：`gangdann chat --agent <agent_id>`，用于开发、调试和验收测试。
- 一个或多个飞书机器人/应用的长连接事件订阅。
- 飞书 bot 到 Agent 的绑定配置。
- 私聊消息和群聊 `@机器人` 消息处理。
- 按 Agent 隔离的 profile、tools、skills 预留、memory、workspace、sessions、审批人配置。
- OpenAI-compatible 模型 API。
- 自研 Agent loop，支持 tool-calling。
- 只读飞书文档搜索、读取、总结。
- 本地工具：`bash`、`file.read`、`file.write`、`search`。
- 本地工具统一限制在对应 Agent 的 workspace 沙箱内。
- 所有工具调用前经过 Tool Safety Evaluator。
- 写操作和高风险命令的确认流程。
- SQLite 保存持久化产品状态。
- JSONL 会话与运行时审计日志，用于记录 turn、worker、tool call 和人工排查。
- 每个 Agent 一个 `agent.md`，用于扩展 system prompt。
- 每个 Agent 一个 `memory.md`，并使用 SQLite FTS/BM25 做索引。
- Claude Code 风格的 `agent.run` 工具，用于子 Agent 编排。

### MVP 不包含

- Web UI 或桌面 UI。
- 飞书 HTTP Callback 事件模式。
- 飞书任务、日程、多维表格工具。
- 飞书文档创建、更新、删除、权限修改。
- 完整 skill 安装系统。
- 完整 MCP server 生命周期管理。
- 后台子 Agent 和 `agent.send_message`。
- 多入口复杂路由规则。
- 将本地 REPL 作为正式外部 channel 或长期生产入口。
- 基于 embedding 的记忆检索。
- 飞书群聊 thread 级 session。

## 运行架构

### 常驻 Server

daemon 中有一个常驻 server 组件，负责维护飞书长连接，并作为事件入口。

职责：

- 为每个已配置飞书 bot/app 建立长连接事件订阅。
- 在临时故障后自动重连。
- 接收消息事件。
- 对飞书事件和消息 ID 做去重。
- 先解析 `bot_id`，再映射到 `agent_id`。
- 在 `agent_id` 作用域内解析或创建 `session_id`。
- 将入站消息追加到对应 session inbox。
- 调度 turn worker。
- 将最终回复和确认提示发送回对应飞书 bot 会话。

server 不直接执行重型 agent turn。Agent turn 在 session worker 中执行，避免模型调用或工具执行阻塞飞书长连接处理。

### Session Worker

worker 在逻辑上归属于某个 Agent 的某个 session，但生命周期是一个 turn。

规则：

- 同一个 `agent_id + session_id` 同时最多只有一个 active worker。
- worker 在 turn 启动时从 SQLite 加载该 Agent 和 session 的上下文。
- worker 执行当前 turn 的 agent loop。
- worker 运行过程中将持久状态写入 SQLite，并将 turn/worker 轨迹事件写入 JSONL audit logs。
- 当 turn 完成、出错、超时，或不再等待确认时释放 worker。
- worker 内存不是状态来源；SQLite 才是运行时恢复和上下文加载的真实状态来源。

MVP 可以每个 turn 创建一个 fresh worker。接口仍然应暴露 `WorkerManager.acquire(agentId, sessionId)` 和 `WorkerManager.release(worker)`，方便以后加入 worker pool。

### Child Worker 与子 Agent

子 Agent 通过内部工具启动，而不是在模型 loop 中写死特殊编排逻辑。内置工具名为 `agent.run`。

`agent.run` 创建一个 child worker，并关联：

- `agent_id`
- `parent_session_id`
- `parent_trace_id`
- `parent_tool_call_id`
- `subagent_type`

child worker 运行自己的 agent loop，并将最终结果作为 `agent.run` 的 tool result 返回给 parent agent。child worker 不直接回复飞书。

MVP 中子 Agent 是同步 foreground 子 Agent。后台子 Agent 可以后续通过扩展 task/trace 机制实现。

## 多 Agent 隔离模型

`gangdann` 必须支持多个 Agent。每个 Agent 拥有独立的行为定义和运行数据。飞书 bot 只是 Agent 的入口绑定。

隔离维度：

- `agent_id`。
- 绑定的 `bot_id` / 飞书 app ID。
- Agent profile 文件：`~/.gangdann/workspaces/<agent_id>/agent.md`。
- Tool 配置：每个 Agent 可有不同 tool allowlist 和 tool policy。
- Skills 配置预留：每个 Agent 可有不同 skills。
- MCP 配置预留：每个 Agent 可有不同 MCP servers/tools。
- Memory 源文件：`~/.gangdann/workspaces/<agent_id>/memory.md`。
- Memory index namespace：SQLite 中按 `agent_id` 隔离。
- Workspace root：`~/.gangdann/workspaces/<agent_id>/` 或配置覆盖。
- Sessions 和消息历史：SQLite 中按 `agent_id` 隔离。
- JSONL 审计日志：按 `agent_id` 目录隔离。
- 审批用户 ID 列表：每个 Agent 独立配置。

不同 Agent 之间不能共享会话、记忆、workspace、tools 或审批人配置，除非后续显式增加共享机制。MVP 不提供跨 Agent 共享。

## 飞书交互模型

### 会话

- 私聊 session：按 `agent_id + user_id + chat_id` 作为 key。
- 群聊 session：按 `agent_id + chat_id` 作为 key。
- 不支持群聊内和机器人进行私密旁路对话。如果用户需要私密上下文，应该直接私聊机器人。

### 群聊触发

- 群聊中，机器人只在被 `@` 时响应。
- MVP 忽略没有 `@机器人` 的群消息。
- 群聊 session 上下文属于整个群，不按 thread 拆分。

### 私聊触发

- 每条发给机器人的私聊消息都会通过 bot binding 进入对应 `agent_id + direct-message session` 的 inbox。
- 私聊 session 在 Agent 作用域内默认使用 steer 模式。

### 本地 REPL 触发

- `gangdann chat --agent <agent_id>` 启动一个本地交互式 REPL。
- REPL 输入的每一行文本都会进入该 Agent 的同一个 `local_repl` session inbox。
- REPL session 在 Agent 作用域内默认使用 steer 模式，便于多轮调试。
- REPL 不解析飞书用户、飞书群聊、飞书消息 ID 或 `@机器人`。
- REPL 的输出直接打印到终端，同时仍写入 SQLite messages 和 JSONL conversation/trace events。

## Session Inbox 与 Turn 批处理

每个 `agent_id + session_id` 只有一个运行时 inbox。MVP 不拆分 followup queue、steer buffer 或 confirmation queue。

运行时结构：

```ts
type SessionRuntime = {
  agentId: string;
  sessionId: string;
  mode: "steer" | "followup";
  activeWorker?: WorkerHandle;
  inbox: PendingMessage[];
};
```

默认模式：

- 私聊：`steer`。
- 本地 REPL：`steer`。
- 群聊：`followup`。

Drain 行为：

- 如果没有 active worker，runtime 从 `inbox` 中 drain 一个有界 batch，并启动 worker。
- 在 `steer` 模式下，正在运行的 worker 会在 LLM boundary 检查 `inbox`，并把新到达的消息作为用户补充注入同一个 turn。
- 在 `followup` 模式下，消息留在 `inbox` 中，直到当前 worker 完成后再作为下一轮 turn 处理。
- 确认回复也使用同一个 `inbox`；等待确认的 worker 会优先处理确认消息。

批处理默认值：

- 私聊和本地 REPL steer 注入：每个 LLM boundary 最多 20 条消息。
- 群聊 followup batch：最多 10 条消息，或 30 秒连续窗口。
- `确认`、`取消`、`停止`、新任务标记等控制消息作为边界处理，不和普通消息盲目合并。

SQLite 是 pending inbound messages 的真实状态来源。daemon 重启后，从未处理消息中重建运行时 inbox。

## 确认流程

部分工具调用需要用户确认。worker 会暂停在 `waiting_confirmation` 状态，并保持 session lock，直到确认完成或超时。

权限确认不能默认交给当前请求人。因为飞书 bot/API 的实际权限与创建、授权该应用的人和应用 scopes 有关，不能让群内或私聊中的任意用户确认高风险操作。

流程：

1. Agent 提出一个 tool call。
2. Tool Safety Evaluator 返回 `confirm`。
3. runtime 写入一条 `pending` 状态的 `confirmations` 记录。
4. runtime 通过飞书发送确认提示，说明将执行的动作、影响范围和允许确认的审批人范围。
5. worker 进入 `waiting_confirmation`。
6. 新的 session 消息继续进入同一个 inbox。
7. worker 优先处理确认或取消消息。
8. 如果消息来自该 Agent 配置的审批用户 ID，且内容表示确认，则执行工具并继续 agent loop。
9. 如果消息来自该 Agent 配置的审批用户 ID，且内容表示取消，则取消该工具调用并继续 agent loop。
10. 如果消息来自非审批用户，则不执行确认，可提示其无确认权限。
11. 如果审批用户修改意图，该消息会重新注入 agent loop，让模型修正 tool call。
12. 如果超时，confirmation 过期，worker 以取消状态收尾。

默认规则：

- 确认超时：10 分钟。
- 确认权限基于当前 `agent_id` 配置的飞书审批用户 ID 列表。
- 私聊确认：只接受该 Agent 配置的审批用户 ID 确认。
- 群聊确认：只接受该 Agent 配置的审批用户 ID 确认，即使请求是由群内其他成员发起。
- 如果某个 Agent 没有配置审批用户 ID，需要确认的操作必须拒绝执行，不能降级为任意用户确认。
- 同一个 `agent_id + session_id` 同时最多只有一个 pending confirmation。

## Agent Runtime

Agent loop 由 `gangdann` 自己实现，不依赖重型外部 Agent 框架。

Loop 流程：

1. 构建 system prompt。
2. 从 SQLite 加载当前 `agent_id + session_id` 的最近上下文和相关 memory search 结果。
3. 将 messages 和 tool schemas 发送到 OpenAI-compatible 模型端点。
4. 如果模型返回 tool calls，对每个 tool call 做安全评估。
5. 执行被允许的工具调用。
6. 对需要确认的工具调用暂停等待。
7. 对被拒绝的工具调用，将拒绝原因作为 tool result 返回。
8. 将 tool results 追加到上下文。
9. 持续循环，直到最终回复、等待确认、达到最大迭代、超时或错误终止。

停止限制：

- 每个 turn 最大迭代次数可配置。
- 每个 turn 超时时间可配置。
- child-agent 超时时间可配置。
- 工具输出最大大小可配置。

## Prompt 与 Profile 文件

`gangdann` 为每个 Agent 使用一个 agent profile 文件，而不是 OpenClaw 那种多文件拆分。

文件：

- `~/.gangdann/workspaces/<agent_id>/agent.md`

用途：

- 人类可编辑的 Agent profile 和 system prompt 扩展。
- 每个 worker turn 启动时按 `agent_id` 加载。
- 修改后下一个 turn 生效，不需要重启 daemon。

Prompt 顺序：

1. 内置不可变安全和运行规则。
2. 当前 Agent 的 `~/.gangdann/workspaces/<agent_id>/agent.md`。
3. `memory.search` 召回的当前 Agent 记忆片段。
4. 当前 `agent_id + session_id` 的历史摘要和最近消息。
5. 当前 turn 输入 batch。

如果某个 Agent 的 `agent.md` 不存在，首次启动时为该 Agent 创建默认模板。

## 长期记忆

`gangdann` 为每个 Agent 使用一个 Markdown 记忆源文件，加 SQLite 搜索索引 namespace。

文件与存储：

- 源文件：`~/.gangdann/workspaces/<agent_id>/memory.md`。
- 索引表：存储在 `~/.gangdann/state.db`，并按 `agent_id` 隔离。
- Markdown 是人类可读的源数据。
- SQLite 是索引和查询加速层，不是唯一真相。

工具：

- `memory.search`：在当前 `agent_id` 的 SQLite FTS5/BM25 索引中查询，返回相关记忆片段和来源位置。
- `memory.write`：将记忆更新写入当前 Agent 的 `memory.md`，再更新该 Agent 的 SQLite 索引。
- `memory.reindex`：重新解析当前 Agent 的 `memory.md` 并重建该 Agent 的索引。

MVP 行为：

- worker 不会把完整 `memory.md` 注入每次 prompt。
- worker 可以自动或通过模型 tool use 调用 `memory.search`。
- `memory.write` 需要通过 safety evaluator 进行确认。
- MVP 不包含 embedding 检索。

建议索引 schema：

```sql
CREATE TABLE memory_chunks (
  chunk_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  source_file TEXT NOT NULL,
  heading_path TEXT,
  content TEXT NOT NULL,
  tags TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE memory_chunks_fts USING fts5(
  content,
  heading_path,
  tags,
  content='memory_chunks',
  content_rowid='rowid'
);
```

如果 SQLite rowid 约束要求内部数字 key，实际实现时可以调整 schema。检索时必须按 `agent_id` 过滤，避免跨 Agent 召回记忆。

## 工具

### Tool Registry

每个工具注册时包含：

- 名称。
- 描述。
- 输入 JSON schema。
- 风险元数据。
- executor 函数。
- 输出 formatter。

MVP 工具类别：

- 飞书只读文档工具。
- 本地 workspace 工具。
- Memory 工具。
- 子 Agent 编排工具。

所有工具执行上下文都必须包含 `agent_id`。工具只能访问当前 Agent 作用域内的配置、workspace、memory、skills、MCP 配置和会话数据。

### Tool 配置与 Skills 预留

不同 Agent 的本质差异包括 system prompt、tool skills 和工具权限。

MVP 先实现内置工具和 per-Agent tool allowlist：

- 每个 Agent 可以配置允许暴露给模型的工具列表。
- 未在 allowlist 中的工具不会出现在该 Agent 的 tool schema 中。
- Safety Evaluator 仍然是最终执行约束；即使工具在 allowlist 中，也可能被确认或拒绝。

Skills 在 MVP 中只预留目录和配置概念，不实现完整安装系统：

- 预留目录：`~/.gangdann/workspaces/<agent_id>/skills/`。
- 后续 skill 可以扩展 prompt、工具描述、MCP 配置或工作流。
- MVP 不实现 skill marketplace、安装、版本管理。

### 飞书工具

MVP 工具：

- `feishu.doc.search`
- `feishu.doc.read`

能力：

- 使用当前 Agent 绑定的飞书 bot/app 配置搜索可见文档。
- 通过 URL/token 读取当前 Agent 绑定 bot 权限范围内的飞书文档或知识库内容。
- 总结由 Agent 在读取文档后完成，不由飞书工具自身完成。

非目标：

- 不提供创建、更新、删除文档工具。
- 不提供权限工具。
- 不提供任务、日程、多维表格工具。

### 本地 Workspace 工具

工具：

- `file.read`
- `file.write`
- `search`
- `bash`

沙箱：

- 所有路径必须解析在当前 Agent 的 workspace root 内。
- 符号链接穿透到 workspace 外部时拒绝。
- `bash` 以当前 Agent 的 workspace 作为 cwd 运行。
- 工具输出有大小限制。

默认安全策略：

- 读/search 工具直接允许。
- `file.write` 需要确认。
- 低风险只读 shell 命令可以直接允许。
- 修改 workspace 的 shell 命令需要确认。
- 明显破坏性或越界的 shell 命令直接拒绝。

### Agent Tool

工具名：

- `agent.run`

MVP 输入：

```ts
type AgentRunInput = {
  description: string;
  prompt: string;
  subagent_type?: "general" | "researcher" | "worker";
  model?: string;
  run_in_background?: boolean;
};
```

MVP 行为：

- `run_in_background` 只有在配置启用时才暴露到 schema；否则不暴露或返回不支持。
- child worker 同步运行。
- child worker 继承当前 `agent_id`，但拥有独立上下文窗口。
- child worker 使用当前 Agent 的 tool policy，或使用更收窄的 subagent tool policy。
- child result 作为 tool result 返回给 parent。
- child 中间消息和 tool calls 写入 SQLite 和 JSONL audit。
- child agent 不直接发送飞书回复。

Subagent 类型：

- `general`：默认平衡型工具访问。
- `researcher`：只读工具，例如飞书读取、文件读取、search、memory search。
- `worker`：本地 workspace 工具，仍受 safety evaluator 约束。

这个模式遵循 Claude Code 思路：子 Agent 通过工具调用组合，而不是写死在 orchestration 分支中。

## Tool Safety Evaluator

所有工具调用在执行前都经过统一安全层。

接口：

```ts
type SafetyDecision =
  | { action: "allow"; reason: string }
  | { action: "confirm"; reason: string; preview?: string }
  | { action: "deny"; reason: string };
```

输入：

- `agent_id`。
- 绑定的 `bot_id`。
- 工具名。
- 工具参数。
- session 类型。
- 请求用户。
- 当前 Agent 的 workspace root。
- 当前确认状态。
- 当前 Agent 的审批用户 ID 列表。
- 当前 Agent 的 tool policy。
- 工具风险元数据。

默认策略：

- 读操作：`allow`。
- 写操作：`confirm`。
- 高风险 shell 命令：根据规则返回 `confirm` 或 `deny`。
- 越界文件访问：`deny`。
- 跨 Agent 访问：`deny`。
- 未被当前 Agent allowlist 允许的工具：`deny`。
- 飞书写操作：MVP 中不可用。
- 需要确认但当前 Agent 未配置审批用户 ID：`deny`。

MVP 中 evaluator 是基于规则的。后续可以加入模型辅助评估，但规则层仍然是最终执行约束。

## 存储

### SQLite 主存储

路径：

- `~/.gangdann/state.db`

SQLite 只保存运行恢复、上下文加载、确认授权/审计和检索需要的持久状态。排查问题用的 turn、worker、已完成 tool call 轨迹不进 SQLite，进入 JSONL。

核心表：

- `agents`：Agent 元数据、绑定 bot、模型覆盖、tool allowlist、创建/更新时间。
- `sessions`：按 `agent_id` 隔离的飞书 session 元数据、mode、model config、创建/更新时间。
- `messages`：按 `agent_id + session_id` 隔离的入站、出站、assistant、tool-result、system-visible messages，用于会话恢复和上下文加载。未来上下文需要的工具执行结果，以精简 tool-result message 的形式存这里。
- `confirmations`：按 `agent_id + session_id` 隔离的 pending/resolved confirmation 记录。这个表用于恢复未完成确认，也用于审计高风险/写入操作是否由授权审批用户确认，而不是被任意请求人越权确认。
- `memory_chunks`：按 `agent_id` 隔离的 memory chunks，用于长期记忆检索。

MVP 中 SQLite 不存：

- `turns`
- `workers`
- `tool_calls`
- `settings`

原因：

- `turns`、`workers` 和已完成的 `tool_calls` 是运行轨迹，主要用于查看问题和定位问题，写入 JSONL 更直观。
- 已完成 tool call 的完整详情写入 session JSONL timeline；模型上下文需要的工具结果摘要存入 `messages`。
- `settings` 不需要，配置统一从 `config.json` 和环境变量读取。
- SQLite 只保存需要参与恢复、上下文、确认授权/审计和检索的状态。

SQLite 是运行时恢复和上下文加载的唯一真实状态来源；JSONL 是调试 turn/worker/tool 执行轨迹的来源。

### JSONL 审计日志

路径：

- `~/.gangdann/workspaces/<agent_id>/sessions/<session_id>.jsonl`
- `~/.gangdann/workspaces/<agent_id>/logs/daemon.log`

用途：

- 人类可读的调试记录。
- 方便 grep 和问题定位。
- 方便开发者查看 session replay。
- 记录 SQLite 不保存的 turn/worker/tool call 轨迹。

规则：

- JSONL 是 append-only best effort。
- JSONL 不参与正常上下文构建。
- 如果 JSONL 与 SQLite 不一致，以 SQLite 为准。
- 单个 session JSONL 文件是该会话面向人工排查的完整时间线。Turn 开始/结束事件、worker 生命周期事件、LLM request/response 摘要、tool calls、安全决策、confirmations、飞书收发事件都会写入这里用于调试。
事件记录结构：

```ts
type AuditEvent = {
  ts: string;                  // ISO8601 时间戳
  event_type: string;
  category: "conversation" | "trace";
  agent_id: string;
  session_id?: string;
  trace_id?: string;           // turn 级 trace id，只存在日志中
  worker_id?: string;          // worker 运行时 id，只存在日志中
  parent_trace_id?: string;
  parent_tool_call_id?: string;
  feishu_message_id?: string;
  tool_call_id?: string;
  level?: "debug" | "info" | "warn" | "error";
  summary?: string;
  data?: Record<string, unknown>;
};
```

核心 `event_type`：

- `feishu.message.received`：飞书入站消息完成 bot-to-Agent 路由后的事件。
- `feishu.message.sent`：发送飞书回复或确认提示。
- `session.inbox.appended`：消息追加到 session inbox。
- `session.inbox.drained`：消息从 inbox drain 成 turn batch。
- `turn.started`：Agent turn 开始，包含 batch 摘要和模式。
- `turn.completed`：Agent turn 正常完成并产出最终回复。
- `turn.failed`：Agent turn 执行失败，记录错误摘要。
- `turn.cancelled`：Agent turn 被取消或超时。
- `worker.started`：worker 为某个 Agent/session 启动。
- `worker.completed`：worker 正常结束。
- `worker.failed`：worker 异常退出。
- `worker.waiting_confirmation`：worker 暂停等待确认。
- `llm.request`：模型请求摘要，需要脱敏 secrets 和大内容。
- `llm.response`：模型响应摘要、token usage、finish reason。
- `tool.requested`：模型请求调用工具。
- `tool.safety_decision`：安全评估层返回 allow/confirm/deny。
- `tool.completed`：工具成功完成，记录精简结果摘要。
- `tool.failed`：工具失败，记录错误摘要。
- `confirmation.created`：SQLite 中创建 pending confirmation。
- `confirmation.resolved`：confirmation 被确认、取消、过期或拒绝。
- `memory.search`：memory search 查询和结果摘要。
- `memory.write`：memory write 请求、确认和结果摘要。
- `agent.child.started`：`agent.run` child worker 启动。
- `agent.child.completed`：child worker 将结果返回 parent。
- `agent.child.failed`：child worker 执行失败。

日志规则：

- `trace_id` 每个 turn 生成一次，并出现在该 turn 的所有事件中。
- `worker_id` 每个 worker 实例生成一次，只存在 JSONL 日志中，不进 SQLite。
- `tool_call_id` 关联 `tool.requested`、`tool.safety_decision`、`tool.completed`/`tool.failed` 以及相关 confirmation 事件。
- API key、飞书 secret、完整环境变量等敏感值必须脱敏。
- 大型工具输出和 LLM payload 只记录摘要；MVP 日志不要求保存完整 payload。


会话阅读事件：

虽然 session JSONL 文件是完整时间线，但正常查看一轮会话时，不应该要求阅读所有 trace 事件。runtime 必须写入 conversation category 事件，形成可读聊天记录：

- `message.user`：用户可见的入站消息。
- `message.assistant`：发送给用户或准备发送给用户的 assistant 回复。
- `message.tool_result_summary`：重要工具结果的精简可读摘要。
- `message.confirmation_prompt`：展示给审批人/用户的确认提示。
- `message.confirmation_reply`：审批人的确认或取消回复。

CLI 默认只读取 `category = "conversation"` 的事件：

- `gangdann session show <session_id>`：展示可读会话记录。
- `gangdann session trace <session_id>`：展示完整 JSONL event timeline。
- `gangdann session trace <session_id> --trace-id <trace_id>`：只看某一轮 turn 的 trace。

`llm.request`、`tool.safety_decision`、`worker.started` 等 trace 事件仍保留在同一个 JSONL 文件中，但默认会话视图不展示它们。

### 目录结构

```text
~/.gangdann/
  config.json
  state.db
  workspaces/
    <agent_id>/
      agent.md
      memory.md
      skills/
      sessions/
        <session_id>.jsonl
      logs/
        daemon.log
```

## 配置

配置来源优先级：

1. 环境变量。
2. `~/.gangdann/config.json`。
3. 内置默认值。

约定大于配置：

- 默认 Agent workspace root 是 `~/.gangdann/workspaces/<agent_id>/`。
- `agent.md`、`memory.md`、`skills/`、`sessions/`、`logs/` 都放在该 workspace 下。
- 常规配置不需要设置 workspace root；它只作为特殊部署场景下的高级覆盖项。

配置分级：

- 全局配置定义共享默认值：模型接入池（`models`）、默认模型 ID、默认限制、全局 worker 并发、日志策略。
- `models` 是 OpenAI-compatible 模型接入基础设置；每个命名条目描述一个可被 Agent 引用的模型连接。
- Agent 配置覆盖某个 Agent 的默认值：选择使用的模型 ID、超时、迭代上限、child-agent 限制、tool allowlist、审批用户 ID、飞书 bot 绑定。
- 环境变量主要用于 secrets 和部署相关值，例如 API key、飞书 app secret。
- 单个配置项的解析顺序是：Agent override -> 全局配置 -> 内置默认值。

全局配置示例：

- OpenAI-compatible `models` 条目，每个条目包含 `baseUrl`、`apiKeyEnv` 和真实 provider/model 名称。
- `defaultModel` 指向 `models` 中的默认模型 ID。
- 默认确认超时。
- 默认最大 turn 迭代次数。
- 默认 turn 超时。
- 全局最大 worker 并发。
- 默认 child-agent 并发。
- 日志脱敏和保留策略。

Agent 级配置示例：

- 绑定的飞书 bot/app。
- Agent 通过 `model` 字段直接指定使用 `models` 中的哪个模型 ID，例如 `"model": "fast"`。
- Agent 专属超时和最大迭代覆盖。
- Agent 专属 tool allowlist / tool policy。
- Agent 专属飞书审批用户 ID。
- Agent 专属 child-agent 并发覆盖。

重要配置：

- `OPENAI_BASE_URL`
- `OPENAI_API_KEY`
- `models` 下的一个或多个命名模型接入配置。
- 可选默认模型 ID。
- 一个或多个 Agent 配置。
- 每个 Agent 绑定的飞书 bot/app 配置。
- 每个 Agent 直接指定的模型 ID。
- 每个 Agent 的 tool allowlist / tool policy。
- 每个 Agent 的 skills 预留配置。
- 每个 Agent 用于确认高风险/写入操作的飞书审批用户 ID 列表。
- 每个 Agent 的 workspace root 默认由约定推导；只有特殊部署才需要覆盖。
- 全局和 Agent 级确认超时。
- 全局和 Agent 级最大 turn 迭代次数。
- 全局和 Agent 级 turn 超时。
- 全局最大 worker 并发。
- 全局和 Agent 级最大 child-agent 并发。

示例 `~/.gangdann/config.json`：

```json
{
  "models": {
    "default": {
      "baseUrl": "https://api.example.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "model": "example-model"
    },
    "fast": {
      "baseUrl": "https://api.example.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "model": "example-fast-model"
    }
  },
  "defaultModel": "default",
  "agents": [
    {
      "id": "main",
      "model": "fast",
      "turnTimeoutSeconds": 120,
      "maxTurnIterations": 20,
      "feishuBot": {
        "appId": "cli_xxx",
        "appSecretEnv": "GANGDANN_FEISHU_MAIN_SECRET"
      },
      "tools": [
        "feishu.doc.search",
        "feishu.doc.read",
        "file.read",
        "file.write",
        "search",
        "bash",
        "memory.search",
        "memory.write",
        "agent.run"
      ],
      "approverUserIds": ["ou_xxx"]
    }
  ],
  "limits": {
    "confirmationTimeoutMinutes": 10,
    "turnTimeoutSeconds": 180,
    "maxTurnIterations": 20,
    "maxWorkerConcurrency": 4,
    "maxChildAgentConcurrency": 2
  }
}
```

## 实现阶段

实现阶段应该足够小，便于独立验证。每个阶段都要保持基于 `agent_id` 的多 Agent 隔离，并且只在 spec 定义的位置写入 SQLite 状态和 JSONL 日志。

### 阶段 1：项目骨架与配置

- 创建 TypeScript/Node.js CLI daemon 项目。
- 添加 `gangdann chat --agent <agent_id>` 命令占位，用于后续接入本地 Agent Loop REPL。
- 添加 `~/.gangdann/config.json` 加载器和环境变量 secret 解析。
- 实现全局 `models` 模型接入池和 `defaultModel` 解析。
- 实现 Agent 配置加载，每个 Agent 通过 `agent.model` 选择模型。
- 创建 `~/.gangdann/workspaces/<agent_id>/` workspace 初始化，包含 `agent.md`、`memory.md`、`sessions/`、`logs/` 和 `skills/`。
- 添加配置校验：`agent_id` 唯一、飞书 bot 绑定唯一、工具列表合法、审批用户 ID 合法、模型引用合法。

### 阶段 2：存储、日志与运行时状态

- 添加 `agents`、`sessions`、`messages`、`confirmations` 和 `memory_chunks` 的 SQLite migrations。
- 不添加 `turns`、`workers`、已完成 `tool_calls` 或 `settings` SQLite 表。
- 在每个 Agent workspace 下添加 JSONL audit writer。
- 实现带 `category: "conversation" | "trace"` 的 `AuditEvent` 结构。
- 添加只读取 JSONL conversation events 的普通会话查看能力。
- 添加读取完整 JSONL 的 trace/debug 查看能力，包含 turn、worker、model、tool、safety 和 confirmation events。

### 阶段 3：本地 REPL 与飞书长连接路由

- 先实现 `gangdann chat --agent <agent_id>` 本地 REPL，使其写入 `local_repl` session inbox 并复用 Agent runtime。
- 为每个 Agent 绑定的飞书 bot 接入长连接事件订阅。
- 解析私聊消息和群聊 `@机器人` 消息。
- 解析 `bot_id`，映射到 `agent_id`，再将 `agent_id + feishu_session_id` 解析到 session。
- 在 SQLite 中持久化入站/出站 messages，并向 JSONL 追加对应 conversation events。
- 通过 Agent 绑定的飞书 bot 发送普通回复和确认提示。

### 阶段 4：Worker Manager 与 Turn 批处理

- 添加带 `agent_id + session_id` lock 的 worker manager。
- 实现每个 session 的 inbox，用于 follow-up 和 steer 消息。
- 在下一个 turn 开始时一次性处理已入队的所有消息。
- worker 生命周期限定为单个 turn，在回答、失败、超时或等待确认后释放。
- 将 worker 和 turn 生命周期 trace events 写入 JSONL，而不是 SQLite。

### 阶段 5：Agent Loop 与模型客户端

- 基于 `models[agent.model || defaultModel]` 解析后的配置实现 OpenAI-compatible chat client。
- 实现 prompt builder，组合内置规则、当前 Agent `agent.md`、session context 和 memory search results。
- 实现自管的 tool-calling loop，并应用 Agent/全局配置中的最大迭代和超时限制。
- 当 assistant 和 tool-result 消息需要作为未来上下文时，将其持久化到 SQLite messages。
- 将 LLM request/response summaries 和 turn traces 脱敏后写入 JSONL。

### 阶段 6：工具、安全与确认

- 实现 tool registry 和 per-Agent tool allowlist。
- 实现按 Agent workspace 隔离的本地 workspace tools（`bash`、`file.read`、`file.write`、`search`）。
- 实现按 Agent 绑定的飞书 bot 配置隔离的只读飞书文档工具。
- 在每次工具执行前运行 Tool Safety Evaluator。
- 将 pending/resolved confirmation records 存入 SQLite，用于恢复和授权/审计。
- 只接受 Agent 配置的审批用户 ID 发起的确认。
- 将已完成的 tool calls 和 safety decisions 写入 JSONL trace events，而不写入 SQLite tool-call 表。

### 阶段 7：长期记忆

- 为每个 Agent 创建 `memory.md` 模板。
- 实现 `memory.md` 的 memory parser 和 chunker。
- 在 `memory_chunks` 中按 `agent_id` 实现 SQLite FTS/BM25 索引。
- 保持 `memory.md` 作为人类可编辑源文件，SQLite 作为可检索索引。
- 添加 memory 文件变更后的 reindex 流程。
- 实现按 `agent_id` 过滤的 `memory.search`、`memory.write` 和 `memory.reindex`。

### 阶段 8：Subagent Tool

- 将 `agent.run` 实现为普通工具。
- 将 child workers 作为独立的 one-turn workers 启动。
- 除非后续明确配置其他行为，child workers 继承当前 `agent_id` workspace 和 tool/memory 隔离。
- 添加 read-only researcher 和 general subagent presets。
- 将 child-agent 结果只返回给 parent Agent turn。
- 将 child worker 生命周期和 parent/child trace 关联写入 JSONL。

### 阶段 9：MVP 验收检查

- 不接入飞书时，可以通过 `gangdann chat --agent <agent_id>` 在终端完成多轮 Agent loop 调试。
- 一个飞书 bot 可以在私聊和群聊 @ 中对话。
- 多个飞书 bot 可以映射到不同 Agent，并隔离 `agent.md`、`memory.md`、tools、approvers 和模型 ID。
- 全局 `models` 条目可复用，每个 Agent 可以通过 `agent.model` 选择不同模型。
- SQLite 可以恢复 sessions、messages、pending confirmations 和 memory search state。
- Session JSONL 可以查看普通会话视图和完整 trace/debug 视图。
- 读工具无需确认即可执行；写入/高风险工具需要审批用户确认；被拒绝的工具不执行。
- MVP 中飞书文档工具保持只读。

## 设计决策

- 使用 TypeScript/Node.js，因为产品形态是事件驱动 CLI daemon，包含 bot 集成、工具系统，以及后续 plugin/MCP 扩展。
- 使用飞书长连接而不是 HTTP callback，让个人电脑和服务器都无需公网入口即可运行。
- 提供本地 Agent Loop REPL 是为了降低开发和验收成本；它复用 Agent runtime，但不是飞书以外的正式外部 channel。
- 多飞书机器人本质上服务于多 Agent；`agent_id` 是 system prompt、tools、skills、memory、workspace、审批和会话的核心隔离维度。
- 使用 SQLite 保存持久化产品状态，JSONL 用于 turn/worker 执行轨迹和调试可见性。
- SQLite 不保存 `turns`、`workers`、`settings`，避免把排查日志和产品状态混在一起。
- 每个 Agent 使用一个 `agent.md` profile 文件，避免 OpenClaw 式多文件拆分，同时保留 prompt 扩展能力和 Agent 隔离。
- 每个 Agent 使用一个 `memory.md` 源文件加 SQLite FTS/BM25 索引，让记忆既可人工编辑、可检索，又能按 Agent 隔离。
- 将子 Agent 实现为 `agent.run` 工具，匹配 Claude Code 的灵活编排模式。
- 使用中心化 Tool Safety Evaluator，避免安全规则散落在各工具实现中。
- 确认权限基于 Agent 配置的审批用户 ID，而不是当前请求发起人。

## 后续问题

- 是否增加后台子 Agent 和进度通知。
- 是否增加 MCP server 安装与生命周期管理。
- 是否增加完整 skills 安装、版本管理和加载机制。
- 是否增加 embedding 记忆检索。
- 是否支持飞书群聊 thread 级 session。
- 是否支持跨 Agent 共享 memory、workspace 或工具。
- 是否支持一个 Agent 绑定多个飞书入口。
- 是否支持一个飞书入口按规则路由到多个 Agent。



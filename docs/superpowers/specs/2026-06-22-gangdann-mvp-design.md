# gangdann MVP Design

Date: 2026-06-23
Status: Approved draft

## Goal

`gangdann` is a private Feishu chat Agent system that runs as a CLI daemon. Users interact with it by chatting with one or more configured Feishu bots in direct messages or by mentioning a bot in group chats.

Multiple bots are not just multiple Feishu entry points. They represent multiple different Agents. Each Agent can have its own system prompt, tool set, skills, memory, workspace, and approval configuration. A Feishu bot is only the chat entry binding for an Agent.

The MVP focuses on:

- Feishu long-connection bot entry.
- Multi-Agent isolation.
- Per-Agent system prompt, tools, skills placeholder, and memory.
- Multi-turn conversation.
- Read-only Feishu document search, read, and summarization.
- Local workspace tools.
- Long-term memory.
- Tool safety evaluation and confirmation flow.
- Claude Code-style `agent.run` subagent orchestration.

The MVP does not include a web UI, desktop UI, task/calendar/bitable integrations, Feishu document writes, a generic MCP installation system, or a complete skills installation system. The architecture leaves room for MCP and skills later.

## Core Concepts

### Agent

Agent is the core isolation unit in `gangdann`. Different Agents represent different intelligent agents, not merely different Feishu bots.

Each Agent can own independent:

- `agent_id`
- system prompt / profile: `agent.md`
- tool allowlist / tool policy
- skills configuration placeholder
- MCP configuration placeholder
- memory: `memory.md`
- workspace
- session history
- approver Feishu user IDs
- model configuration overrides

### Feishu Bot Binding

A Feishu bot is an entry binding for an Agent. MVP can start with these constraints:

- One Feishu bot binds to one Agent.
- One Agent can initially bind to one Feishu bot.
- Later, one Agent may bind to multiple entries, or one entry may route to different Agents by rules.

Message event routing order:

1. Resolve `bot_id` from Feishu app/bot information.
2. Find the corresponding `agent_id` from config.
3. Resolve `session_id` within the `agent_id` scope.
4. Execute the turn using that Agent's prompt, tools, memory, workspace, and approval policy.

## Product Scope

### In Scope

- Node.js/TypeScript CLI daemon.
- Long-connection event subscription for one or more Feishu bots/apps.
- Feishu bot to Agent binding configuration.
- Direct message and group `@bot` message handling.
- Per-Agent isolation for profile, tools, skills placeholder, memory, workspace, sessions, and approver configuration.
- OpenAI-compatible model API.
- Custom Agent loop with tool-calling support.
- Read-only Feishu document search/read/summarization.
- Local tools: `bash`, `file.read`, `file.write`, `search`.
- Local tools restricted to the corresponding Agent's workspace sandbox.
- Tool Safety Evaluator before every tool execution.
- Confirmation flow for writes and risky commands.
- SQLite for durable product state.
- JSONL session timeline logs for turns, workers, tool calls, LLM calls, safety decisions, confirmations, and debugging.
- One `agent.md` per Agent for system prompt extension.
- One `memory.md` per Agent with SQLite FTS/BM25 index.
- Claude Code-style `agent.run` tool for subagent orchestration.

### Out of Scope for MVP

- Web UI or desktop UI.
- Feishu HTTP Callback event mode.
- Feishu task, calendar, or bitable tools.
- Feishu document creation, update, delete, or permission modification.
- Complete skill installation system.
- Complete MCP server lifecycle management.
- Background subagents and `agent.send_message`.
- Complex multi-entry routing rules.
- Embedding-based memory retrieval.
- Feishu group thread-level sessions.

## Runtime Architecture

### Long-Running Server

The daemon has a long-running server component that maintains Feishu long connections and owns event ingress.

Responsibilities:

- Establish long-connection event subscriptions for each configured Feishu bot/app.
- Reconnect after transient failures.
- Receive message events.
- Deduplicate Feishu events and message IDs.
- Resolve `bot_id`, then map it to `agent_id`.
- Resolve or create `session_id` within the `agent_id` scope.
- Append inbound messages to the corresponding session inbox.
- Dispatch turn workers.
- Send final replies and confirmation prompts back to the corresponding Feishu bot conversation.

The server should not run heavyweight Agent turns inline. Agent turns run in session workers so model calls and tool execution do not block Feishu long-connection handling.

### Session Worker

A worker logically belongs to one session of one Agent, but its lifecycle is one turn.

Rules:

- One `agent_id + session_id` can have at most one active worker.
- A worker loads that Agent and session context from SQLite at turn start.
- A worker executes the Agent loop for the current turn.
- A worker writes durable state to SQLite and writes turn/worker trace events to JSONL audit logs while running.
- A worker is released when the turn finishes, errors, times out, or no longer waits for confirmation.
- Worker memory is not the source of truth; SQLite is the source of truth for runtime recovery and context loading.

The MVP can create a fresh worker per turn. The API should still expose `WorkerManager.acquire(agentId, sessionId)` and `WorkerManager.release(worker)` so a worker pool can be added later.

### Child Workers and Subagents

Subagents are spawned through an internal tool, not through special-case orchestration branches in the model loop. The built-in tool is `agent.run`.

`agent.run` creates a child worker associated with:

- `agent_id`
- `parent_session_id`
- `parent_trace_id`
- `parent_tool_call_id`
- `subagent_type`

The child worker runs its own Agent loop and returns its final result as the tool result for `agent.run` to the parent Agent. The child worker does not directly reply to Feishu.

MVP subagents are synchronous foreground subagents. Background subagents can be added later by extending the task/trace mechanism.

## Multi-Agent Isolation Model

`gangdann` must support multiple Agents. Each Agent owns independent behavior definitions and runtime data. A Feishu bot is only the entry binding for an Agent.

Isolation dimensions:

- `agent_id`.
- Bound `bot_id` / Feishu app ID.
- Agent profile file inside the Agent workspace: `~/.gangdann/workspaces/<agent_id>/agent.md`.
- Tool configuration: each Agent can have a different tool allowlist and tool policy.
- Skills configuration placeholder: each Agent can have different skills.
- MCP configuration placeholder: each Agent can have different MCP servers/tools.
- Memory source file inside the Agent workspace: `~/.gangdann/workspaces/<agent_id>/memory.md`.
- Memory index namespace: isolated by `agent_id` in SQLite.
- Agent workspace root: `~/.gangdann/workspaces/<agent_id>/` or config override.
- Sessions and message history: isolated by `agent_id` in SQLite.
- JSONL audit logs: isolated by `agent_id` directory.
- Approver Feishu user IDs: configured independently per Agent.

Different Agents must not share sessions, memory, workspace, tools, or approver configuration unless a future explicit sharing mechanism is added. MVP does not provide cross-Agent sharing.

## Feishu Interaction Model

### Sessions

- Direct message session: keyed by `agent_id + user_id + chat_id`.
- Group session: keyed by `agent_id + chat_id`.
- Group private side conversations are not supported. Users should direct-message the bot for private context.

### Group Triggering

- In group chats, the bot only responds when mentioned.
- Non-mentioned group messages are ignored by the MVP.
- Group session context belongs to the group, not to a thread.

### Direct Message Triggering

- Every direct message to a bot enters the corresponding `agent_id + direct-message session` inbox through bot binding.
- Direct-message sessions default to steer mode within the Agent scope.

## Session Inbox and Turn Batching

Each `agent_id + session_id` has exactly one runtime inbox. MVP does not split followup queue, steer buffer, or confirmation queue.

Runtime shape:

```ts
type SessionRuntime = {
  agentId: string;
  sessionId: string;
  mode: "steer" | "followup";
  activeWorker?: WorkerHandle;
  inbox: PendingMessage[];
};
```

Default modes:

- Direct message: `steer`.
- Group chat: `followup`.

Drain behavior:

- If there is no active worker, the runtime drains a bounded batch from `inbox` and starts a worker.
- In `steer` mode, a running worker checks `inbox` at LLM boundaries and injects newly arrived messages as user additions to the same turn.
- In `followup` mode, messages remain in `inbox` until the active worker completes, then become the next turn.
- Confirmation replies use the same `inbox`; the waiting worker gives them priority.

Batching defaults:

- Direct-message steer injection: up to 20 messages per LLM boundary.
- Group followup batch: up to 10 messages or a 30-second contiguous window.
- Control messages such as confirm, cancel, stop, or new-task markers are handled as boundaries and are not blindly merged with ordinary messages.

SQLite is the source of truth for pending inbound messages. On restart, the daemon rebuilds runtime inboxes from unprocessed messages.

## Confirmation Flow

Some tool calls require user confirmation. The worker pauses in `waiting_confirmation` and keeps the session lock until confirmation resolves or expires.

Confirmation authority cannot default to the current requester. The bot/API permissions are tied to the Feishu app creator/authorization and app scopes, so arbitrary users in direct messages or groups must not be allowed to confirm high-risk operations.

Flow:

1. Agent proposes a tool call.
2. Tool Safety Evaluator returns `confirm`.
3. Runtime writes a `confirmations` row with `pending` status.
4. Runtime sends a Feishu confirmation prompt describing the action, impact, and allowed approver scope.
5. Worker enters `waiting_confirmation`.
6. New session messages enter the same inbox.
7. The worker prioritizes confirmation/cancellation messages.
8. If a message comes from an approver Feishu user ID configured for this Agent and means confirm, the tool executes and the Agent loop continues.
9. If a message comes from an approver Feishu user ID configured for this Agent and means cancel, the tool call is cancelled and the Agent loop continues.
10. If a message comes from a non-approver user, it does not confirm the operation; the system may respond that the user has no approval authority.
11. If an approver revises intent, the message is injected back into the Agent loop so the model can revise the tool call.
12. On timeout, the confirmation expires and the worker finalizes with cancellation.

Defaults:

- Confirmation timeout: 10 minutes.
- Confirmation authority is based on approver Feishu user IDs configured for the current `agent_id`.
- Direct message confirmation: only approver user IDs configured for this Agent can confirm.
- Group confirmation: only approver user IDs configured for this Agent can confirm, even if another group member initiated the request.
- If an Agent has no approver user IDs configured, confirmation-required operations must be denied rather than falling back to arbitrary users.
- One `agent_id + session_id` can have at most one pending confirmation.

## Agent Runtime

The Agent loop is implemented in `gangdann`, not delegated to a heavyweight external Agent framework.

Loop:

1. Build system prompt.
2. Load recent context for the current `agent_id + session_id` from SQLite and relevant memory search results.
3. Send messages and tool schemas to an OpenAI-compatible model endpoint.
4. If the model returns tool calls, evaluate safety for each tool call.
5. Execute allowed tool calls.
6. Pause for confirmation-required tool calls.
7. Return denied tool calls as tool results with reasons.
8. Append tool results to context.
9. Continue until final answer, confirmation wait, max iteration limit, timeout, or error.

Stop limits:

- Configurable max iterations per turn.
- Configurable per-turn timeout.
- Configurable child-agent timeout.
- Configurable maximum tool output size.

## Prompt and Profile Files

`gangdann` uses one Agent profile file per Agent rather than many OpenClaw-style files.

File:

- `~/.gangdann/workspaces/<agent_id>/agent.md`

Use:

- Human-editable Agent profile and system prompt extension.
- Loaded by `agent_id` at each worker turn start.
- Changes take effect on the next turn without daemon restart.

Prompt order:

1. Built-in immutable safety and runtime rules.
2. Current Agent's `~/.gangdann/workspaces/<agent_id>/agent.md`.
3. Recalled memory snippets from this Agent's `memory.search`.
4. Session history summary and recent messages for current `agent_id + session_id`.
5. Current turn input batch.

If an Agent-specific `agent.md` is missing, first startup creates a default template for that Agent.

## Long-Term Memory

`gangdann` uses one Markdown memory source file per Agent with a SQLite search index namespace.

Files and storage:

- Source file: `~/.gangdann/workspaces/<agent_id>/memory.md`.
- Index tables: stored in `~/.gangdann/state.db` and isolated by `agent_id`.
- Markdown is human-readable source data.
- SQLite is an index and query accelerator, not the only source of truth.

Tools:

- `memory.search`: queries the current `agent_id` SQLite FTS5/BM25 index and returns relevant memory chunks with source locations.
- `memory.write`: writes memory updates to the current Agent's `memory.md`, then updates that Agent's SQLite index.
- `memory.reindex`: reparses the current Agent's `memory.md` and rebuilds that Agent's index.

MVP behavior:

- Worker does not inject the full `memory.md` into every prompt.
- Worker can call `memory.search` automatically or through model tool use.
- `memory.write` requires confirmation through the safety evaluator.
- Embedding retrieval is not part of MVP.

Suggested index schema:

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

The exact schema can change during implementation if SQLite rowid constraints require an internal numeric key. Retrieval must filter by `agent_id` to avoid cross-Agent memory recall.

## Tools

### Tool Registry

Every tool is registered with:

- Name.
- Description.
- JSON schema for input.
- Risk metadata.
- Executor function.
- Output formatter.

MVP tool categories:

- Feishu read-only document tools.
- Local workspace tools.
- Memory tools.
- Subagent orchestration tool.

Every tool execution context must include `agent_id`. Tools can only access configuration, workspace, memory, skills, MCP configuration, and session data within the current Agent scope.

### Tool Configuration and Skills Placeholder

Different Agents primarily differ by system prompt, tool skills, and tool permissions.

MVP implements built-in tools and per-Agent tool allowlist first:

- Each Agent can configure the tools exposed to the model.
- Tools not in the allowlist are not included in that Agent's tool schema.
- Safety Evaluator remains the final execution constraint; even allowlisted tools may require confirmation or be denied.

Skills are represented only by a reserved directory and configuration concept in MVP. The complete installation system is not implemented:

- Reserved directory: `~/.gangdann/workspaces/<agent_id>/skills/`.
- Future skills can extend prompts, tool descriptions, MCP configuration, or workflows.
- MVP does not implement skill marketplace, installation, or version management.

### Feishu Tools

MVP tools:

- `feishu.doc.search`
- `feishu.doc.read`

Capabilities:

- Search visible documents using the Feishu bot/app configuration bound to the current Agent.
- Read Feishu document or wiki content by URL/token within the permission scope of the current Agent's bound bot.
- Summarization is done by the Agent after read, not by the Feishu tool itself.

Non-goals:

- No create/update/delete document tools.
- No permission tools.
- No task/calendar/bitable tools.

### Local Workspace Tools

Tools:

- `file.read`
- `file.write`
- `search`
- `bash`

Sandbox:

- All paths must resolve inside the current Agent's workspace root.
- Symlink traversal outside workspace is denied.
- `bash` runs with the current Agent's workspace as cwd.
- Tool output is size-limited.

Default safety:

- Read/search tools are allowed.
- `file.write` requires confirmation.
- Low-risk read-only shell commands can be allowed.
- Shell commands that modify workspace require confirmation.
- Obvious destructive or out-of-sandbox shell commands are denied.

### Agent Tool

Tool name:

- `agent.run`

MVP input:

```ts
type AgentRunInput = {
  description: string;
  prompt: string;
  subagent_type?: "general" | "researcher" | "worker";
  model?: string;
  run_in_background?: boolean;
};
```

MVP behavior:

- `run_in_background` is exposed in schema only when enabled by config; otherwise it is not exposed or returns unsupported.
- A child worker runs synchronously.
- A child worker inherits the current `agent_id` but has an isolated context window.
- A child worker uses the current Agent's tool policy or a narrower subagent tool policy.
- The child result is returned as a tool result to the parent.
- Child intermediate messages and tool calls are stored in SQLite and JSONL audit.
- Child agents do not send Feishu replies directly.

Subagent types:

- `general`: default balanced tool access.
- `researcher`: read-only tools such as Feishu read, file read, search, memory search.
- `worker`: local workspace tools, still governed by safety evaluator.

This follows the Claude Code pattern where subagents are composed through a tool call instead of hard-coded orchestration branches.

## Tool Safety Evaluator

All tool calls pass through a single safety layer before execution.

Interface:

```ts
type SafetyDecision =
  | { action: "allow"; reason: string }
  | { action: "confirm"; reason: string; preview?: string }
  | { action: "deny"; reason: string };
```

Inputs:

- `agent_id`.
- Bound `bot_id`.
- Tool name.
- Tool arguments.
- Session type.
- Requesting user.
- Current Agent workspace root.
- Current confirmation state.
- Current Agent approver Feishu user IDs.
- Current Agent tool policy.
- Tool risk metadata.

Default policy:

- Read operations: `allow`.
- Write operations: `confirm`.
- Risky shell commands: `confirm` or `deny` depending on rules.
- Out-of-workspace file access: `deny`.
- Cross-Agent access: `deny`.
- Tools not allowed by current Agent allowlist: `deny`.
- Feishu write operations: unavailable in MVP.
- Confirmation-required operations when current Agent has no approver user IDs configured: `deny`.

The evaluator is rule-based in MVP. A model-assisted evaluator can be added later, but rules remain the final enforcement layer.

## Storage

### Primary SQLite Store

Path:

- `~/.gangdann/state.db`

SQLite only stores durable state needed for runtime recovery, context loading, and product capabilities. Debugging traces for turns/workers go to JSONL instead of SQLite.

Core tables:

- `agents`: Agent metadata, bound bot, selected model id, tool allowlist, created/updated timestamps.
- `sessions`: Feishu session metadata isolated by `agent_id`, mode, model config, created/updated timestamps.
- `messages`: inbound, outbound, assistant, tool-result, and system-visible messages isolated by `agent_id + session_id`, used for conversation recovery and context loading. Tool execution results that are needed for future context are stored as concise tool-result messages here.
- `confirmations`: pending/resolved confirmation records isolated by `agent_id + session_id`. This table is required for recovering pending confirmations and auditing whether high-risk/write operations were approved by authorized approver user IDs rather than arbitrary requesters.
- `memory_chunks`: memory chunks isolated by `agent_id` for long-term memory search.

SQLite intentionally does not store these in MVP:

- `turns`
- `workers`
- `tool_calls`
- `settings`

Rationale:

- `turns`, `workers`, and completed `tool_calls` are runtime traces used for debugging and issue diagnosis, and are clearer in JSONL.
- Completed tool call details are written to the session JSONL timeline; any tool result needed for model context is stored as a concise `messages` entry.
- `settings` is not needed; configuration is read from `config.json` and environment variables.
- SQLite stores only state that participates in recovery, context, confirmation authorization/audit, and retrieval.

SQLite is the only source of truth for runtime recovery and context loading, while JSONL is the source for debugging turn/worker execution traces.

### JSONL Audit Logs

Paths:

- `~/.gangdann/workspaces/<agent_id>/sessions/<session_id>.jsonl`
- `~/.gangdann/workspaces/<agent_id>/logs/daemon.log`

Purpose:

- Human-readable debugging.
- Easy grep and issue diagnosis.
- Session replay inspection by developers.
- Runtime traces for turns/workers/tool calls not stored in SQLite.

Rules:

- JSONL is append-only best effort.
- JSONL is not loaded for normal context construction.
- If JSONL disagrees with SQLite, SQLite wins.
- One session JSONL file is the canonical human-readable timeline for that session. Turn start/end events, worker lifecycle events, LLM request/response summaries, tool calls, safety decisions, confirmations, and Feishu send/receive events are written here for debugging.

Event record shape:

```ts
type AuditEvent = {
  ts: string;                  // ISO8601 timestamp
  event_type: string;
  category: "conversation" | "trace";
  agent_id: string;
  session_id?: string;
  trace_id?: string;            // turn-level trace id, stored only in logs
  worker_id?: string;           // worker runtime id, stored only in logs
  parent_trace_id?: string;
  parent_tool_call_id?: string;
  feishu_message_id?: string;
  tool_call_id?: string;
  level?: "debug" | "info" | "warn" | "error";
  summary?: string;
  data?: Record<string, unknown>;
};
```

Core `event_type` values:

- `feishu.message.received`: inbound Feishu message after bot-to-Agent routing.
- `feishu.message.sent`: outbound Feishu reply or confirmation prompt.
- `session.inbox.appended`: message appended to the session inbox.
- `session.inbox.drained`: messages drained into a turn batch.
- `turn.started`: Agent turn starts; includes batch summary and mode.
- `turn.completed`: Agent turn completes with final answer.
- `turn.failed`: Agent turn fails with error summary.
- `turn.cancelled`: Agent turn is cancelled or times out.
- `worker.started`: worker starts for an Agent/session.
- `worker.completed`: worker finishes normally.
- `worker.failed`: worker exits with error.
- `worker.waiting_confirmation`: worker pauses for confirmation.
- `llm.request`: model request summary; redact secrets and large content.
- `llm.response`: model response summary, token usage, finish reason.
- `tool.requested`: model requested a tool call.
- `tool.safety_decision`: safety evaluator returned allow/confirm/deny.
- `tool.completed`: tool completed successfully; store concise result summary.
- `tool.failed`: tool failed; store error summary.
- `confirmation.created`: pending confirmation created in SQLite.
- `confirmation.resolved`: confirmation approved/cancelled/expired/denied.
- `memory.search`: memory search query and result summary.
- `memory.write`: memory write request and confirmation/result summary.
- `agent.child.started`: `agent.run` child worker starts.
- `agent.child.completed`: child worker returns result to parent.
- `agent.child.failed`: child worker fails.

Logging rules:

- `trace_id` is generated per turn and appears in every event for that turn.
- `worker_id` is generated per worker instance and appears only in JSONL logs, not SQLite.
- `tool_call_id` links `tool.requested`, `tool.safety_decision`, `tool.completed`/`tool.failed`, and related confirmation events.
- Sensitive values such as API keys, Feishu secrets, and full environment variables must be redacted.
- Large tool outputs and LLM payloads are summarized; full payloads are not required in MVP logs.

Conversation view events:

Although the session JSONL file is the complete timeline, normal conversation review should not require reading every trace event. The runtime must write conversation-category events that form a readable chat transcript:

- `message.user`: user-visible inbound message.
- `message.assistant`: assistant reply sent or intended for the user.
- `message.tool_result_summary`: concise user-readable summary of an important tool result.
- `message.confirmation_prompt`: confirmation prompt shown to the approver/user.
- `message.confirmation_reply`: confirmation/cancellation reply from an approver.

Default CLI behavior should read only `category = "conversation"` events:

- `gangdann session show <session_id>`: readable conversation transcript.
- `gangdann session trace <session_id>`: full JSONL event timeline.
- `gangdann session trace <session_id> --trace-id <trace_id>`: one turn trace.

Trace events such as `llm.request`, `tool.safety_decision`, and `worker.started` remain in the same JSONL file but are hidden from the default conversation view.

### Directory Layout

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

## Configuration

Config sources:

1. Environment variables.
2. `~/.gangdann/config.json`.
3. Built-in defaults.

Convention over configuration:

- By default, Agent workspace root is `~/.gangdann/workspaces/<agent_id>/`.
- `agent.md`, `memory.md`, `skills/`, `sessions/`, and `logs/` live under that workspace.
- Workspace root should not be set in normal config; it is an advanced override for unusual deployments.

Configuration hierarchy:

- Global config defines shared defaults: model connection pool (`models`), default model id, default limits, global worker concurrency, and logging policy.
- `models` is the OpenAI-compatible model connection foundation; each named entry describes one model connection an Agent can reference.
- Agent config overrides global defaults for one Agent: selected model id, timeouts, iteration limits, child-agent limits, tool allowlist, approver user IDs, and Feishu bot binding.
- Environment variables are primarily for secrets and deployment-specific values, such as API keys and Feishu app secrets.
- Resolution order for a setting is: Agent override -> global config -> built-in default.

Global config examples:

- OpenAI-compatible `models` entries, each with `baseUrl`, `apiKeyEnv`, and real provider/model name.
- `defaultModel` points to the default model id in `models`.
- Default confirmation timeout.
- Default max turn iterations.
- Default per-turn timeout.
- Global max worker concurrency.
- Default child-agent concurrency.
- Log redaction and retention policy.

Agent-level config examples:

- Bound Feishu bot/app.
- Agent directly selects a model id from `models` through the `model` field, for example `"model": "fast"`.
- Agent-specific timeout and max iteration override.
- Agent-specific tool allowlist / tool policy.
- Agent-specific approver Feishu user IDs.
- Agent-specific child-agent concurrency override.

Important config:

- `OPENAI_BASE_URL`
- `OPENAI_API_KEY`
- One or more named model connection entries under `models`.
- Optional default model id.
- One or more Agent configurations.
- Feishu bot/app configuration bound to each Agent.
- Per-Agent selected model id when needed.
- Per-Agent tool allowlist / tool policy.
- Per-Agent skills placeholder configuration.
- Per-Agent approver Feishu user IDs for high-risk/write confirmation.
- Per-Agent workspace root is derived by convention; override only when necessary.
- Global and per-Agent confirmation timeout.
- Global and per-Agent max turn iterations.
- Global and per-Agent turn timeout.
- Global max worker concurrency.
- Global and per-Agent max child-agent concurrency.

Example config:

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

## Implementation Phases

The implementation should keep phases small enough to validate independently. Each phase should preserve multi-Agent isolation by `agent_id` and should write both SQLite state and JSONL logs only where the spec defines them.

### Phase 1: Project Skeleton and Configuration

- Create the TypeScript/Node.js CLI daemon project.
- Add `~/.gangdann/config.json` loader and environment-variable secret resolution.
- Implement global `models` connection pool and `defaultModel` resolution.
- Implement Agent config loading where each Agent selects a model through `agent.model`.
- Create workspace bootstrap for `~/.gangdann/workspaces/<agent_id>/` with `agent.md`, `memory.md`, `sessions/`, `logs/`, and `skills/`.
- Add config validation for unique `agent_id`, unique Feishu bot binding, allowed tools, approver user IDs, and model references.

### Phase 2: Storage, Logs, and Runtime State

- Add SQLite migrations for `agents`, `sessions`, `messages`, `confirmations`, and `memory_chunks`.
- Do not add SQLite tables for `turns`, `workers`, completed `tool_calls`, or `settings`.
- Add JSONL audit writer under each Agent workspace.
- Implement the `AuditEvent` shape with `category: "conversation" | "trace"`.
- Add conversation-view helpers that read only conversation events from JSONL.
- Add trace/debug helpers that read full JSONL including turn, worker, model, tool, safety, and confirmation events.

### Phase 3: Feishu Long Connection and Routing

- Connect long-connection event subscription for each Feishu bot bound to an Agent.
- Parse direct messages and group `@bot` messages.
- Resolve `bot_id`, map to `agent_id`, then resolve `agent_id + feishu_session_id` to a session.
- Persist inbound/outbound messages in SQLite and append matching conversation events to JSONL.
- Send normal replies and confirmation prompts through the Feishu bot bound to the Agent.

### Phase 4: Worker Manager and Turn Batching

- Add worker manager with an `agent_id + session_id` lock.
- Implement per-session inbox for follow-up and steer messages.
- Batch all queued messages available at the start of the next turn.
- Keep worker lifetime to a single turn and release it after answer, failure, timeout, or confirmation wait.
- Write worker and turn lifecycle trace events to JSONL instead of SQLite.

### Phase 5: Agent Loop and Model Client

- Implement OpenAI-compatible chat client using resolved `models[agent.model || defaultModel]` settings.
- Implement prompt builder using built-in rules, current Agent `agent.md`, session context, and memory search results.
- Implement self-managed tool-calling loop with max-iteration and timeout limits from Agent/global config.
- Persist assistant and tool-result context messages in SQLite when they are needed for future context.
- Write LLM request/response summaries and turn traces to JSONL with redaction.

### Phase 6: Tools, Safety, and Confirmations

- Implement tool registry and per-Agent tool allowlist.
- Implement local workspace tools (`bash`, `file.read`, `file.write`, `search`) isolated by Agent workspace.
- Implement read-only Feishu document tools isolated by the Feishu bot config bound to the Agent.
- Run Tool Safety Evaluator before every tool execution.
- Store pending/resolved confirmation records in SQLite for recovery and authorization/audit.
- Accept confirmation only from Agent-configured approver user IDs.
- Write completed tool calls and safety decisions to JSONL trace events, not SQLite tool-call tables.

### Phase 7: Long-Term Memory

- Create `memory.md` template for each Agent.
- Implement memory parser and chunker for `memory.md`.
- Implement SQLite FTS/BM25 indexing in `memory_chunks` by `agent_id`.
- Keep `memory.md` as the human-editable source and SQLite as the searchable index.
- Add reindex flow for changed memory files.
- Implement `memory.search`, `memory.write`, and `memory.reindex` filtered by `agent_id`.

### Phase 8: Subagent Tool

- Implement `agent.run` as a regular tool.
- Start child workers as separate one-turn workers.
- Ensure child workers inherit the current `agent_id` workspace and tool/memory isolation unless explicitly configured otherwise later.
- Add read-only researcher and general subagent presets.
- Return child-agent results only to the parent Agent turn.
- Write child worker lifecycle and parent/child trace linkage to JSONL.

### Phase 9: MVP Acceptance Checks

- One Feishu bot can chat in direct messages and group mentions.
- Multiple Feishu bots map to isolated Agents with different `agent.md`, `memory.md`, tools, approvers, and model IDs.
- Global `models` entries are reusable, and each Agent can select a different model through `agent.model`.
- SQLite can recover sessions, messages, pending confirmations, and memory search state.
- Session JSONL can show a normal conversation view and a full trace/debug view.
- Read tools execute without confirmation; write/high-risk tools require approver confirmation; denied tools do not execute.
- Feishu document tools remain read-only for MVP.

## Design Decisions

- Use TypeScript/Node.js because the product is an event-driven CLI daemon with bot integrations, tools, and future plugin/MCP needs.
- Use Feishu long connection instead of HTTP callback so both personal computers and servers work without public ingress.
- Multiple Feishu bots fundamentally serve multiple Agents; `agent_id` is the core isolation dimension for system prompt, tools, skills, memory, workspace, approval, and sessions.
- Use SQLite for durable product state, and JSONL for turn/worker/tool execution traces and debugging visibility.
- Do not store `turns`, `workers`, completed `tool_calls`, or `settings` in SQLite, to avoid mixing debugging logs with product state.
- Keep `confirmations` in SQLite because pending confirmations must be recoverable and resolved confirmations are needed to audit authorization boundaries for high-risk/write operations.
- Use one `agent.md` profile file per Agent to avoid OpenClaw-style file sprawl while retaining prompt extensibility and Agent isolation.
- Use one `memory.md` source file per Agent with SQLite FTS/BM25 indexing to keep memory human-editable, searchable, and isolated by Agent.
- Implement subagents as an `agent.run` tool to match Claude Code's flexible orchestration model.
- Keep a centralized Tool Safety Evaluator so security rules are not scattered across individual tools.
- Confirmation authority is based on approver user IDs configured for the Agent, not on the current requester.

## Open Questions for Later

- Whether to add background subagents and progress notifications.
- Whether to add MCP server installation and lifecycle management.
- Whether to add complete skills installation, version management, and loading.
- Whether to add embeddings for memory retrieval.
- Whether to support thread-level sessions in Feishu groups.
- Whether to support cross-Agent shared memory, workspace, or tools.
- Whether to support one Agent bound to multiple Feishu entries.
- Whether to support one Feishu entry routing to multiple Agents by rules.

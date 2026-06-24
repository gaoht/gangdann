import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Database } from 'sql.js';

import {
  loadConfig,
  resolveAgent,
  validateConfig,
  type Config,
  type ModelConfig,
  type FeishuBotConfig,
  type ResolvedAgentConfig,
} from '../common/config.js';
import { ensureAgentWorkspace } from '../common/workspace.js';
import { WorkspaceSandbox } from '../common/sandbox.js';
import { AuditLog } from '../common/audit.js';
import { openStateDatabase, upsertAgent } from '../common/database.js';
import { SafetyEvaluator } from '../tools/safety.js';
import type { ToolDefinition, ToolContext } from '../tools/tools.js';
import { createLocalWorkspaceTools } from '../tools/local-tools.js';
import {
  createMemorySearchTool,
  createMemoryWriteTool,
  createMemoryReindexTool,
} from '../tools/memory.js';
import type { FeishuAdapter } from '../channels/feishu/adapter.js';
import { createFeishuDocTools } from '../tools/feishu-docs.js';
import { createAgentRunTool } from '../tools/subagents.js';
import type { ChatModel } from '../model/provider.js';
import { OpenAICompatibleModel } from '../model/openai-compatible.js';
import { AgentRuntime } from '../runtime/runtime.js';
import type { RuntimeLimits } from '../runtime/runtime.js';
import { LocalReplChannel } from '../runtime/local-channel.js';
import { FeishuChannel } from '../channels/feishu/channel.js';
import { WorkerLocks } from '../runtime/worker-locks.js';
import type { RunAgentTurnInput } from '../agent/loop.js';
import { runAgentTurn } from '../agent/loop.js';

// ── Types ──────────────────────────────────────────────────────────────

export interface AppFactoryDeps {
  configPath?: string;
  loadConfigFn?: (path: string) => Config;
  openDb?: (dbPath: string) => Promise<Database>;
  createModel?: (config: ModelConfig) => ChatModel;
  createFeishuAdapter?: (config: FeishuBotConfig) => FeishuAdapter;
}

// ── Defaults ───────────────────────────────────────────────────────────

function defaultModelCreator(config: ModelConfig): ChatModel {
  return new OpenAICompatibleModel(config);
}

// ── Tool creation ──────────────────────────────────────────────────────

function createAgentTools(
  db: Database,
  agent: ResolvedAgentConfig,
): ToolDefinition[] {
  const sandbox = new WorkspaceSandbox(agent.workspaceRoot);
  const allTools: ToolDefinition[] = [
    ...createLocalWorkspaceTools(sandbox),
    createMemorySearchTool(db),
    createMemoryWriteTool(db, agent.workspaceRoot),
    createMemoryReindexTool(db, agent.workspaceRoot),
  ];

  // Feishu doc tools require feishuBot
  if (agent.feishuBot) {
    // We don't create FeishuDocTools in the chat runner by default
    // (they need a real FeishuDocumentPort which is created with a real SDK adapter).
    // In chat mode, if the agent has feishuBot config, these tools are skipped.
  }

  // Filter to agent's tool allowlist
  const allowed = new Set(agent.tools);
  return allTools.filter((t) => allowed.has(t.name));
}

// ── Runtime creation ───────────────────────────────────────────────────

export interface CreateRuntimeResult {
  runtime: AgentRuntime;
  db: Database;
  workspaceRoot: string;
}

/**
 * Creates a fully assembled AgentRuntime for the given agent.
 *
 * This is the core factory function that assembles:
 *   config → DB → workspace → tools → safety → audit → model → runtime
 */
export async function createRuntimeForAgent(
  agent: ResolvedAgentConfig,
  deps?: AppFactoryDeps,
): Promise<CreateRuntimeResult> {
  // 1. Workspace
  const workspaceRoot = ensureAgentWorkspace({ agentId: agent.id });

  // 2. State database
  const stateDbPath = join(workspaceRoot, 'state.db');
  const db = deps?.openDb
    ? await deps.openDb(stateDbPath)
    : await openStateDatabase(stateDbPath);

  // Persist agent metadata
  upsertAgent(db, {
    agentId: agent.id,
    feishuAppId: agent.feishuBot?.appId,
    modelId: agent.modelRef,
    workspaceRoot,
  });

  // 3. Audit log
  const audit = new AuditLog(workspaceRoot);

  // 4. Tools
  const tools = createAgentTools(db, agent);

  // 5. Safety evaluator
  const safety = new SafetyEvaluator(agent.tools, agent.approverUserIds);

  // 6. Model
  const createModel = deps?.createModel ?? defaultModelCreator;
  const model = createModel(agent.model);

  // 7. Tool context
  const toolContext: ToolContext = {
    agentId: agent.id,
    workspaceRoot,
  };

  // 8. Runtime limits
  const limits: RuntimeLimits = {
    maxTurnIterations: agent.maxTurnIterations,
    toolTimeoutSeconds: agent.toolTimeoutSeconds,
    confirmationTimeoutMinutes: 5,
  };

  // 9. Runtime
  const runtime = new AgentRuntime(
    db,
    audit,
    new WorkerLocks(),
    model,
    tools,
    safety,
    toolContext,
    limits,
  );

  return { runtime, db, workspaceRoot };
}

// ── Chat runner ─────────────────────────────────────────────────────────

export interface ChatRunnerOptions {
  configPath?: string;
  loadConfigFn?: (path: string) => Config;
  createModel?: (config: ModelConfig) => ChatModel;
  openDb?: (dbPath: string) => Promise<Database>;
}

/**
 * Creates the chat runner — the action handler for `chat --agent <id>`.
 *
 * In test mode (when testOnReady is provided), the runtime is assembled
 * but no stdin/stdout REPL is started.
 */
export function createChatRunner(
  opts?: ChatRunnerOptions,
): (agentId: string) => Promise<void> {
  return async (agentId: string) => {
    // 1. Load config
    const configPath =
      opts?.configPath ?? join(homedir(), '.gangdann', 'config.json');
    const loadFn = opts?.loadConfigFn ?? loadConfig;
    const config = loadFn(configPath);

    // 2. Validate config
    const validationErrors = validateConfig(config);
    if (validationErrors.length > 0) {
      const msg = `Config validation failed: ${validationErrors.join('; ')}`;
      console.error(msg);
      throw new Error(msg);
    }

    // 3. Resolve agent
    const agent = resolveAgent(config, agentId);

    // 4. Create runtime
    const { runtime, workspaceRoot } = await createRuntimeForAgent(agent, {
      openDb: opts?.openDb,
      createModel: opts?.createModel,
    });

    // 5. Create local channel
    const channel = new LocalReplChannel();
    runtime.attachChannel(channel);
    await channel.start();

    // 6. Start REPL
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    console.log(`[gangdann] Chatting with agent "${agentId}". Type /exit to quit.`);

    rl.on('line', async (line: string) => {
      const trimmed = line.trim();
      if (trimmed === '/exit') {
        rl.close();
        await channel.stop();
        process.exit(0);
      }
      if (trimmed) {
        await channel.inject(trimmed, { agentId });
      }
    });
  };
}

// ── Daemon runner ───────────────────────────────────────────────────────

export interface DaemonRunnerOptions {
  configPath?: string;
  loadConfigFn?: (path: string) => Config;
  createModel?: (config: ModelConfig) => ChatModel;
  openDb?: (dbPath: string) => Promise<Database>;
  createFeishuAdapter?: (config: FeishuBotConfig) => FeishuAdapter;
}

/**
 * Creates the daemon runner — the action handler for the `daemon` command.
 *
 * For each agent with a `feishuBot` config, it creates a FeishuChannel,
 * an AgentRuntime, and starts listening for events.
 */
export function createDaemonRunner(
  opts?: DaemonRunnerOptions,
): () => Promise<void> {
  return async () => {
    // 1. Load config
    const configPath =
      opts?.configPath ?? join(homedir(), '.gangdann', 'config.json');
    const loadFn = opts?.loadConfigFn ?? loadConfig;
    const config = loadFn(configPath);

    // 2. Validate config
    const validationErrors = validateConfig(config);
    if (validationErrors.length > 0) {
      const msg = `Config validation failed: ${validationErrors.join('; ')}`;
      console.error(msg);
      process.exitCode = 1;
      return;
    }

    // 3. Start a channel+ runtime for each agent with feishuBot
    const channels: Array<{
      channel: FeishuChannel;
      runtime: AgentRuntime;
      agent: ResolvedAgentConfig;
    }> = [];

    for (const agentCfg of config.agents) {
      if (!agentCfg.feishuBot) continue;

      const agent = resolveAgent(config, agentCfg.id);
      const feishuBot = agent.feishuBot;
      if (!feishuBot) continue; // narrow type for TS

      const { runtime } = await createRuntimeForAgent(agent, {
        openDb: opts?.openDb,
        createModel: opts?.createModel,
      });

      // Create Feishu adapter
      const createAdapter = opts?.createFeishuAdapter;
      if (!createAdapter) {
        console.warn(`No Feishu adapter available for agent "${agent.id}". Skipping.`);
        continue;
      }

      const adapter = createAdapter(feishuBot);

      // Create channel
      const channel = new FeishuChannel({
        agentId: agent.id,
        appId: feishuBot.appId,
        botOpenId: feishuBot.botOpenId,
        adapter,
      });

      runtime.attachChannel(channel);
      await channel.start();

      channels.push({ channel, runtime, agent });
      console.log(`[gangdann] Agent "${agent.id}" listening via Feishu (appId: ${feishuBot.appId})`);
    }

    if (channels.length === 0) {
      console.log('[gangdann] No agents with feishuBot configured. Daemon idle.');
    }

    // 4. Wait for shutdown
    const shutdown = async () => {
      console.log('\n[gangdann] Shutting down...');
      for (const { channel } of channels) {
        await channel.stop();
      }
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  };
}

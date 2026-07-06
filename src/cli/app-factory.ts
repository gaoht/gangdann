import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Database } from 'sql.js';

import {
  loadConfig,
  resolveAgent,
  resolveToolConfig,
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
import { createFileEditTool } from '../tools/file-edit.js';
import { createGlobTool } from '../tools/glob.js';
import {
  createMemorySearchTool,
  createMemoryWriteTool,
  createMemoryReindexTool,
} from '../tools/memory.js';
import { createWebFetchTool, createWebSearchTool, createWebLLMSearchTool } from '../tools/web.js';
import { createSkillTool } from '../tools/skill.js';
import type { FeishuAdapter } from '../channels/feishu/adapter.js';
import { createFeishuDocTools } from '../tools/feishu-docs.js';
import { createAgentRunTool } from '../tools/subagents.js';
import type { ChatModel } from '../model/provider.js';
import { OpenAICompatibleModel } from '../model/openai-compatible.js';
import { AnthropicCompatibleModel } from '../model/anthropic-compatible.js';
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
  if (config.provider === 'anthropic-compatible') {
    return new AnthropicCompatibleModel(config);
  }
  return new OpenAICompatibleModel(config);
}

// ── Tool creation ──────────────────────────────────────────────────────

function createAgentTools(
  db: Database,
  agent: ResolvedAgentConfig,
  config: Config,
): ToolDefinition[] {
  const sandbox = new WorkspaceSandbox(agent.workspaceRoot);
  const skillsDir = join(agent.workspaceRoot, 'skills');

  const fetchCfg = resolveToolConfig(config, 'web_fetch', agent.model);
  const searchCfg = resolveToolConfig(config, 'web_search', agent.model);
  const llmSearchCfg = resolveToolConfig(config, 'web_llm_search', agent.model);

  // System tools: always registered, not affected by allowlist
  const systemTools: ToolDefinition[] = [
    createMemorySearchTool(db),
    createMemoryWriteTool(db, agent.workspaceRoot),
    createMemoryReindexTool(db, agent.workspaceRoot),
    createSkillTool(skillsDir),
  ];

  // User tools: filtered by agent.tools allowlist
  const userTools: ToolDefinition[] = [
    ...createLocalWorkspaceTools(sandbox),
    createFileEditTool(sandbox),
    createGlobTool(sandbox),
    createWebFetchTool(fetchCfg.userAgent),
    createWebSearchTool(searchCfg.userAgent),
    createWebLLMSearchTool({
      provider: llmSearchCfg.model!.provider,
      baseUrl: llmSearchCfg.model!.baseUrl,
      apiKey: llmSearchCfg.model!.apiKey,
      model: llmSearchCfg.model!.model,
    }),
  ];

  const allowed = new Set(agent.tools);
  return [
    ...systemTools,
    ...userTools.filter((t) => allowed.has(t.name)),
  ];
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
  config: Config,
  deps?: AppFactoryDeps,
  confirmInline?: (params: { toolName: string; args: Record<string, unknown> }) => Promise<boolean>,
  streamEnabled?: boolean,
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
  const tools = createAgentTools(db, agent, config);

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
    undefined, // inboxes
    confirmInline,
    streamEnabled ?? false,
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
    try {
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

    // 4. Start REPL (readline needed for inline confirmation)
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.setPrompt('> ');

    // 5. Create runtime (with CLI inline confirmation)
    const confirmInline = async (params: { toolName: string; args: Record<string, unknown> }) => {
      const argsPreview = JSON.stringify(params.args).slice(0, 200);
      return new Promise<boolean>((resolve) => {
        rl.question(`\n🔒 确认执行 ${params.toolName}?\n   参数: ${argsPreview}\n   (y/n): `, (answer) => {
          resolve(answer.trim().toLowerCase() === 'y');
        });
      });
    };

    const { runtime, workspaceRoot } = await createRuntimeForAgent(agent, config, {
      openDb: opts?.openDb,
      createModel: opts?.createModel,
    }, confirmInline, agent.stream);

    // 6. Create local channel
    const channel = new LocalReplChannel();
    runtime.attachChannel(channel);
    await channel.start();

    console.log(`[gangdann] Chatting with agent "${agentId}". Type /exit to quit.\n`);
    rl.prompt();

    let processing = false;
    let lastSessionSuffix = Date.now().toString(36);
    let sessionSeq = 0;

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

      if (!agent.stream) {
        // Non-streaming: text was delivered via sendText → sentTexts → print here
        texts = channel.getSentTexts();
        const newTexts = texts.slice(beforeCount);
        for (const t of newTexts) {
          console.log(`\n🤖 ${t.text}`);
        }
      }

      // Print trailing newline after streaming output, then prompt
      console.log('');
      processing = false;
      rl.resume();
      rl.prompt();
    });
    } catch (err: any) {
      console.error(`[gangdann] 启动失败: ${err.message}`);
      throw err;
    }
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

      const { runtime } = await createRuntimeForAgent(agent, config, {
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

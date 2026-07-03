import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

// --- Known tools ---

export const KNOWN_TOOLS = [
  'bash',
  'file_read',
  'file_write',
  'file_edit',
  'search',
  'glob',
  'feishu_doc_search',
  'feishu_doc_read',
  'memory_search',
  'memory_write',
  'memory_reindex',
  'agent_run',
  'web_fetch',
  'web_search',
  'web_llm_search',
  'Skill',
] as const;

// --- Zod schemas ---

const feishuBotSchema = z.object({
  appId: z.string(),
  appSecret: z.string(),
  botOpenId: z.string(),
});

const modelSchema = z.object({
  provider: z.string(),
  baseUrl: z.string(),
  apiKey: z.string(),
  model: z.string(),
  timeoutSeconds: z.number().optional(),
});

const limitsSchema = z.object({
  confirmationTimeoutSeconds: z.number().optional(),
  turnTimeoutSeconds: z.number().optional(),
  maxTurnIterations: z.number().optional(),
  maxWorkerConcurrency: z.number().optional(),
  maxChildAgentConcurrency: z.number().optional(),
  toolTimeoutSeconds: z.number().optional(),
  stream: z.boolean().optional(),
});

const toolConfigSchema = z.object({
  userAgent: z.string().optional(),
  model: z.string().optional(),
});

const agentSchema = z.object({
  id: z.string(),
  model: z.string(),
  tools: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  approverUserIds: z.array(z.string()).optional(),
  feishuBot: feishuBotSchema.optional(),
});

export const configSchema = z.object({
  models: z.record(z.string(), modelSchema).optional().default({}),
  agents: z.array(agentSchema).optional().default([]),
  limits: limitsSchema.optional().default({}),
  tools: z.record(z.string(), toolConfigSchema).optional().default({}),
});

// --- Derived types ---

export type FeishuBotConfig = z.infer<typeof feishuBotSchema>;
export type ModelConfig = z.infer<typeof modelSchema>;
export type LimitsConfig = z.infer<typeof limitsSchema>;
export type AgentConfig = z.infer<typeof agentSchema>;
export type ToolConfig = z.infer<typeof toolConfigSchema>;
export type Config = z.infer<typeof configSchema>;

export interface ResolvedAgentConfig {
  id: string;
  modelRef: string;
  model: { provider: string; baseUrl: string; apiKey: string; model: string; timeoutSeconds?: number };
  tools: string[];
  skills: string[];
  approverUserIds: string[];
  workspaceRoot: string;
  feishuBot?: { appId: string; appSecret: string; botOpenId: string };
  turnTimeoutSeconds: number;
  maxTurnIterations: number;
  maxChildAgentConcurrency: number;
  toolTimeoutSeconds: number;
  stream: boolean;
}

// --- Defaults ---

const DEFAULTS = {
  confirmationTimeoutSeconds: 600,
  turnTimeoutSeconds: 180,
  maxTurnIterations: 15,
  maxWorkerConcurrency: 4,
  maxChildAgentConcurrency: 2,
  toolTimeoutSeconds: 60,
  stream: true,
  tools: {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
} as const;

// --- Load config ---

export function loadConfig(path?: string): Config {
  const configPath = path ?? join(homedir(), '.gangdann', 'config.json');
  const raw = JSON.parse(readFileSync(configPath, 'utf-8')) as unknown;
  return configSchema.parse(raw);
}

// --- Resolve agent ---

export function resolveAgent(config: Config, agentId: string): ResolvedAgentConfig {
  const agent = config.agents.find((a) => a.id === agentId);
  if (!agent) {
    throw new Error(`agent 未找到: ${agentId}`);
  }

  const modelRef = agent.model;
  if (!modelRef) {
    throw new Error(`agent "${agentId}" 未指定 model 且未设置 defaultModel`);
  }

  const model = config.models[modelRef];
  if (!model) {
    throw new Error(`agent "${agentId}" 引用未知 model: ${modelRef}`);
  }

  const limits = config.limits;

  return {
    id: agent.id,
    modelRef,
    model: {
      provider: model.provider,
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      model: model.model,
      timeoutSeconds: model.timeoutSeconds,
    },
    tools: agent.tools ?? [],
    skills: agent.skills ?? [],
    approverUserIds: agent.approverUserIds ?? [],
    workspaceRoot: join(homedir(), '.gangdann', 'workspaces', agent.id),
    feishuBot: agent.feishuBot,
    turnTimeoutSeconds: limits.turnTimeoutSeconds ?? DEFAULTS.turnTimeoutSeconds,
    maxTurnIterations: limits.maxTurnIterations ?? DEFAULTS.maxTurnIterations,
    maxChildAgentConcurrency: limits.maxChildAgentConcurrency ?? DEFAULTS.maxChildAgentConcurrency,
    toolTimeoutSeconds: limits.toolTimeoutSeconds ?? DEFAULTS.toolTimeoutSeconds,
    stream: limits.stream ?? DEFAULTS.stream,
  };
}

export interface ResolvedToolModel {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSeconds?: number;
}

export type ToolResolvedConfig = {
  userAgent: string;
  /** Resolved model for tools that call a model internally (e.g. web_llm_search). */
  model?: ResolvedToolModel;
};

/**
 * Resolve per-tool configuration with defaults.
 *
 * Merges: global defaults → global `tools.<toolName>` overrides.
 * Keys in config.json's `tools` map are tool names (e.g. "web_fetch", "web_llm_search").
 *
 * @param config       The full parsed config.
 * @param toolName     Tool name to look up in `config.tools`.
 * @param agentModel   The agent's resolved model (used as fallback when tool has no model configured).
 */
export function resolveToolConfig(
  config: Config,
  toolName: string,
  agentModel: ModelConfig,
): ToolResolvedConfig {
  const global = config.tools[toolName] ?? {};

  // Resolve the model: tool-specific model ref → agent's model
  let model: ResolvedToolModel | undefined;
  const modelRef = global.model;
  if (modelRef) {
    const m = config.models[modelRef];
    if (m) {
      model = {
        provider: m.provider,
        baseUrl: m.baseUrl,
        apiKey: m.apiKey,
        model: m.model,
        timeoutSeconds: m.timeoutSeconds,
      };
    }
  }
  // Fall back to the agent's own model
  model ??= {
    provider: agentModel.provider,
    baseUrl: agentModel.baseUrl,
    apiKey: agentModel.apiKey,
    model: agentModel.model,
    timeoutSeconds: agentModel.timeoutSeconds,
  };

  return {
    userAgent: global.userAgent ?? DEFAULTS.tools.userAgent,
    model,
  };
}

// --- Validate config ---

export function validateConfig(config: Config): string[] {
  const errors: string[] = [];

  // Check duplicate agent IDs
  const seenIds = new Set<string>();
  for (const agent of config.agents) {
    if (seenIds.has(agent.id)) {
      errors.push(`agent id 重复: ${agent.id}`);
    }
    seenIds.add(agent.id);
  }

  // Check model references
  for (const agent of config.agents) {
    const modelRef = agent.model;
    if (modelRef && !config.models[modelRef]) {
      errors.push(`agent "${agent.id}" 引用未知 model: ${modelRef}`);
    }
  }

  // Check feishuBot appId uniqueness
  const appIdToAgent = new Map<string, string>();
  for (const agent of config.agents) {
    if (agent.feishuBot) {
      const previous = appIdToAgent.get(agent.feishuBot.appId);
      if (previous) {
        errors.push(`飞书 appId 重复绑定: ${agent.feishuBot.appId}`);
      } else {
        appIdToAgent.set(agent.feishuBot.appId, agent.id);
      }
    }
  }

  // Check unknown tools
  const knownSet = new Set<string>(KNOWN_TOOLS);
  for (const agent of config.agents) {
    if (agent.tools) {
      for (const tool of agent.tools) {
        if (!knownSet.has(tool)) {
          errors.push(`agent "${agent.id}" 配置未知工具: ${tool}`);
        }
      }
    }
  }

  // Check empty approverUserIds
  for (const agent of config.agents) {
    if (agent.approverUserIds) {
      for (const userId of agent.approverUserIds) {
        if (userId.trim() === '') {
          errors.push(`agent "${agent.id}" 配置了空审批用户 ID`);
        }
      }
    }
  }

  return errors;
}

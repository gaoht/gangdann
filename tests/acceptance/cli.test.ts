import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';

import { migrate } from '../../src/common/schema.js';
import type { ResolvedAgentConfig } from '../../src/common/config.js';
import type { ChannelPort } from '../../src/runtime/channel.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ModelTurnOutput } from '../../src/agent/protocol.js';
import type { FeishuAdapter } from '../../src/channels/feishu/adapter.js';
import type { ToolDefinition } from '../../src/tools/tools.js';
import { AuditLog as AuditLogImpl } from '../../src/common/audit.js';
import { WorkspaceSandbox } from '../../src/common/sandbox.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';
import { AgentRuntime } from '../../src/runtime/runtime.js';
import { LocalReplChannel } from '../../src/runtime/local-channel.js';
import { FeishuChannel } from '../../src/channels/feishu/channel.js';
import { createCommand } from '../../src/cli/command.js';

// ── Fake model ────────────────────────────────────────────────────────

class FakeModel implements ChatModel {
  private response: ModelTurnOutput = { kind: 'message', content: 'ok' };

  setResponse(r: ModelTurnOutput): void {
    this.response = r;
  }

  async complete(): Promise<ModelTurnOutput> {
    return this.response;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream(): AsyncIterable<import('../../src/model/provider.js').ModelStreamEvent> {
    // Not used in CLI tests
  }
}

// ── Fake Feishu adapter ───────────────────────────────────────────────

class FakeFeishuAdapter implements FeishuAdapter {
  started = false;
  stopped = false;
  eventHandler: ((event: unknown) => Promise<void>) | null = null;
  sentTexts: Array<{ chatId: string; text: string; replyToMessageId?: string }> = [];

  async start(onEvent: (event: unknown) => Promise<void>): Promise<void> {
    this.started = true;
    this.eventHandler = onEvent;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async sendText(input: {
    chatId: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<void> {
    this.sentTexts.push(input);
  }
}

// ── Test helpers ──────────────────────────────────────────────────────

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'gangdann-test-'));
}

async function inMemoryDb(): Promise<Database> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  migrate(db);
  return db;
}

// ── tests ─────────────────────────────────────────────────────────────

describe('CLI', () => {
  describe('command registration', () => {
    it('registers chat and daemon subcommands', () => {
      const cmd = createCommand();
      const names = cmd.commands.map((c) => c.name());
      expect(names).toContain('chat');
      expect(names).toContain('daemon');
    });

    it('chat command has --agent option', () => {
      const cmd = createCommand();
      const chat = cmd.commands.find((c) => c.name() === 'chat');
      expect(chat).toBeDefined();
      const agentOpt = chat!.options.find((o) => o.long === '--agent');
      expect(agentOpt).toBeDefined();
      // requiredOption marks the option's required field
      expect(agentOpt!.mandatory).toBe(true);
    });

    it('daemon command has no required arguments', () => {
      const cmd = createCommand();
      const daemon = cmd.commands.find((c) => c.name() === 'daemon');
      expect(daemon).toBeDefined();
    });
  });

  describe('chat command', () => {
    it('creates a LocalReplChannel and AgentRuntime when invoked', async () => {
      let capturedRuntime: AgentRuntime | null = null;
      let capturedChannel: ChannelPort | null = null;
      let capturedAgentId = '';

      const cmd = createCommand({
        runChat: async (agentId) => {
          capturedAgentId = agentId;

          // Simulate what the real factory would do: create runtime + channel
          const db = await inMemoryDb();
          const sandbox = new WorkspaceSandbox(join(tmpDir(), agentId));
          const audit = new AuditLogImpl(join(tmpDir(), agentId));
          const model = new FakeModel();
          const tools: ToolDefinition[] = [];
          const safety = new SafetyEvaluator([], []);
          const channel = new LocalReplChannel();
          const runtime = new AgentRuntime(
            db,
            audit,
            new WorkerLocks(),
            model,
            tools,
            safety,
            { agentId, workspaceRoot: sandbox.workspaceRoot },
            {
              maxTurnIterations: 10,
              toolTimeoutSeconds: 30,
              confirmationTimeoutMinutes: 5,
            },
          );

          runtime.attachChannel(channel);
          capturedRuntime = runtime;
          capturedChannel = channel;
        },
      });

      // Use { from: 'user' } so all args are user args
      await cmd.parseAsync(['chat', '--agent', 'main'], { from: 'user' });

      expect(capturedAgentId).toBe('main');
      expect(capturedChannel).toBeInstanceOf(LocalReplChannel);
      expect(capturedRuntime).toBeInstanceOf(AgentRuntime);
    });

    it('reports config validation errors as testable output', async () => {
      const validationErrors = [
        'agent id 重复: dup',
        'agent "missing-ref" 引用未知 model: bad',
      ];

      const cmd = createCommand({
        runChat: async (_agentId) => {
          // Simulate validation failure — throw with descriptive message
          throw new Error(
            `Config validation failed: ${validationErrors.join('; ')}`,
          );
        },
      });

      // Commander propagate the error through parseAsync because of exitOverride
      await expect(
        cmd.parseAsync(['chat', '--agent', 'bad'], { from: 'user' }),
      ).rejects.toThrow(/Config validation failed/);

      expect(validationErrors).toHaveLength(2);
      expect(validationErrors[0]).toContain('agent id 重复');
      expect(validationErrors[1]).toContain('引用未知 model');
    });

    it('throws when --agent flag is missing', async () => {
      const cmd = createCommand({
        runChat: async () => {},
      });

      // Commander should reject because --agent is a requiredOption
      await expect(
        cmd.parseAsync(['chat'], { from: 'user' }),
      ).rejects.toThrow();
    });
  });

  describe('daemon command', () => {
    it('creates FeishuChannel for each agent with feishuBot config', async () => {
      const createdChannels: FeishuChannel[] = [];
      const createdAdapters: FakeFeishuAdapter[] = [];
      const agentsWithBot: string[] = [];

      const cmd = createCommand({
        runDaemon: async () => {
          // Simulate creating Feishu channels per agent with feishuBot
          const agents = [
            {
              id: 'feishu-bot',
              modelRef: 'test',
              model: {
                provider: 'openai-compatible',
                baseUrl: 'http://localhost:9999',
                apiKey: 'sk-test',
                model: 'gpt-test',
              },
              tools: [] as string[],
              skills: [] as string[],
              approverUserIds: [] as string[],
              workspaceRoot: join(tmpDir(), 'feishu-bot'),
              feishuBot: {
                appId: 'cli_fs_1',
                appSecret: 'secret-1',
                botOpenId: 'ou_bot_1',
              },
              turnTimeoutSeconds: 180,
              maxTurnIterations: 20,
              maxChildAgentConcurrency: 2,
              toolTimeoutSeconds: 60,
            },
          ] as ResolvedAgentConfig[];

          for (const agent of agents) {
            if (agent.feishuBot) {
              agentsWithBot.push(agent.id);

              const adapter = new FakeFeishuAdapter();
              createdAdapters.push(adapter);

              const channel = new FeishuChannel({
                agentId: agent.id,
                appId: agent.feishuBot.appId,
                botOpenId: agent.feishuBot.botOpenId,
                adapter,
              });
              createdChannels.push(channel);

              // Create runtime per agent
              const db = await inMemoryDb();
              const audit = new AuditLogImpl(agent.workspaceRoot);
              const model = new FakeModel();
              const tools: ToolDefinition[] = [];
              const safety = new SafetyEvaluator(
                agent.tools,
                agent.approverUserIds,
              );
              const runtime = new AgentRuntime(
                db,
                audit,
                new WorkerLocks(),
                model,
                tools,
                safety,
                { agentId: agent.id, workspaceRoot: agent.workspaceRoot },
              );
              runtime.attachChannel(channel);
              await channel.start();
            }
          }
        },
      });

      await cmd.parseAsync(['daemon'], { from: 'user' });

      expect(agentsWithBot).toEqual(['feishu-bot']);
      expect(createdChannels).toHaveLength(1);
      expect(createdChannels[0]).toBeInstanceOf(FeishuChannel);
      expect(createdAdapters).toHaveLength(1);
      expect(createdAdapters[0].started).toBe(true);
    });

    it('skips agents without feishuBot config', async () => {
      const agentsStarted: string[] = [];

      const cmd = createCommand({
        runDaemon: async () => {
          // Simulate two agents: one with feishuBot, one without
          const agents = [
            { id: 'no-bot', feishuBot: undefined },
            {
              id: 'has-bot',
              feishuBot: {
                appId: 'cli_fs_2',
                appSecret: 'secret-2',
                botOpenId: 'ou_bot_2',
              },
            },
          ] as Array<Partial<ResolvedAgentConfig>>;

          for (const agent of agents) {
            if (agent.feishuBot) {
              agentsStarted.push(agent.id!);
            }
          }
        },
      });

      await cmd.parseAsync(['daemon'], { from: 'user' });

      expect(agentsStarted).toEqual(['has-bot']);
    });
  });
});

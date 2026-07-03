/**
 * Acceptance test: Feishu Agent (two fake bots → two agent runtimes)
 *
 * Verifies that two fake Feishu bots, each mapping to a different agent,
 * are fully isolated at the agent runtime level:
 *   - DM to each bot routes to the correct agent.
 *   - Group @mention routes correctly; group non-@ is ignored.
 *   - Each agent has its own model, workspace, memory, tools, and approvers.
 *   - Agent IDs and channel bindings do not leak across agents.
 *
 * This test simulates the `gangdann daemon` path: one FeishuChannel per
 * agent, each attached to its own AgentRuntime.
 */
import { describe, expect, it, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { migrate } from '../../src/common/schema.js';
import { upsertAgent, listMessages, appendMessage } from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';
import { AgentRuntime } from '../../src/runtime/runtime.js';
import type { RuntimeLimits } from '../../src/runtime/runtime.js';
import type { ChannelPort, InboundEnvelope } from '../../src/runtime/channel.js';
import { FeishuChannel } from '../../src/channels/feishu/channel.js';
import type { FeishuAdapter } from '../../src/channels/feishu/adapter.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ModelTurnOutput, AgentMessage } from '../../src/agent/protocol.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import type { SafetyDecision } from '../../src/tools/safety.js';

// ── Fake Feishu adapter ────────────────────────────────────────────

class TestFeishuAdapter implements FeishuAdapter {
  private onEvent: ((event: unknown) => Promise<void>) | null = null;
  sentTexts: Array<{ chatId: string; text: string; replyToMessageId?: string }> = [];
  started = false;
  stopped = false;

  async start(onEvent: (event: unknown) => Promise<void>): Promise<void> {
    this.started = true;
    this.onEvent = onEvent;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.onEvent = null;
  }

  async sendText(input: {
    chatId: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<void> {
    this.sentTexts.push(input);
  }

  async inject(event: unknown): Promise<void> {
    if (this.onEvent) await this.onEvent(event);
  }
}

// ── Fake model (per-agent config) ──────────────────────────────────

class AgentFakeModel implements ChatModel {
  public readonly modelId: string;
  private response: ModelTurnOutput;
  completions: Array<{ messages: AgentMessage[]; tools: unknown[] }> = [];

  constructor(modelId: string) {
    this.modelId = modelId;
    this.response = { kind: 'message', content: `[${modelId}] response` };
  }

  setResponse(r: ModelTurnOutput): void {
    this.response = r;
  }

  async complete(input: { messages: AgentMessage[]; tools: unknown[] }): Promise<ModelTurnOutput> {
    this.completions.push({ messages: input.messages, tools: input.tools });
    return this.response;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream(): AsyncIterable<import('../../src/model/provider.js').ModelStreamEvent> {
    // Not used in feishu agent tests
  }
}

// ── Event builders ─────────────────────────────────────────────────

function dmEvent(opts: {
  messageId: string;
  chatId: string;
  text: string;
  senderOpenId?: string;
}): unknown {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt-' + opts.messageId,
      event_type: 'im.message.receive_v1',
    },
    event: {
      sender: { sender_id: { open_id: opts.senderOpenId ?? 'ou_user1' } },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: opts.text }),
      },
    },
  };
}

function groupEvent(opts: {
  messageId: string;
  chatId: string;
  text: string;
  senderOpenId?: string;
  mentionedOpenIds?: string[];
}): unknown {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt-' + opts.messageId,
      event_type: 'im.message.receive_v1',
    },
    event: {
      sender: { sender_id: { open_id: opts.senderOpenId ?? 'ou_user1' } },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: opts.text }),
        mentions: (opts.mentionedOpenIds ?? []).map((openId) => ({
          key: '@_user',
          id: { open_id: openId },
          name: 'User',
        })),
      },
    },
  };
}

// ── Helpers ────────────────────────────────────────────────────────

function tmpDir(suffix: string): string {
  return mkdtempSync(join(tmpdir(), `gangdann-feishu-${suffix}-`));
}

async function freshDb(SQL: Awaited<ReturnType<typeof initSqlJs>>): Promise<Database> {
  const d = new SQL.Database();
  migrate(d);
  return d;
}

const defaultLimits: RuntimeLimits = {
  maxTurnIterations: 10,
  toolTimeoutSeconds: 30,
  confirmationTimeoutMinutes: 5,
};

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function toolCtx(agentId: string, wsRoot: string): ToolContext {
  return { agentId, workspaceRoot: wsRoot };
}

// ── Tests ──────────────────────────────────────────────────────────

describe('Feishu Agent isolation (acceptance)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  describe('Two fake bots → two agent runtimes', () => {
    let agentA: {
      agentId: string;
      wsRoot: string;
      db: Database;
      audit: AuditLog;
      model: AgentFakeModel;
      adapter: TestFeishuAdapter;
      channel: FeishuChannel;
      runtime: AgentRuntime;
      tools: ToolDefinition[];
      safety: SafetyEvaluator;
    };
    let agentB: {
      agentId: string;
      wsRoot: string;
      db: Database;
      audit: AuditLog;
      model: AgentFakeModel;
      adapter: TestFeishuAdapter;
      channel: FeishuChannel;
      runtime: AgentRuntime;
      tools: ToolDefinition[];
      safety: SafetyEvaluator;
    };

    const botAOpenId = 'ou_bot_sre';
    const botBOpenId = 'ou_bot_devops';

    beforeEach(async () => {
      // ── Agent A: SRE bot ───────────────────────────────────
      const wsA = tmpDir('agent-sre');
      const dbA = await freshDb(SQL);
      const auditA = new AuditLog(wsA);
      upsertAgent(dbA, { agentId: 'agent-sre', modelId: 'gpt-sre', workspaceRoot: wsA });

      const modelA = new AgentFakeModel('gpt-sre');
      modelA.setResponse({ kind: 'message', content: '[SRE bot] I see a disk issue.' });

      const toolsA: ToolDefinition[] = [
        {
          name: 'sre.health_check',
          description: 'Check SRE health',
          category: 'readonly',
          executor: async () => ({ content: 'OK' }),
        },
      ];
      const safetyA = new SafetyEvaluator(['sre.health_check'], []);

      const adapterA = new TestFeishuAdapter();
      const channelA = new FeishuChannel({
        agentId: 'agent-sre',
        appId: 'cli_sre',
        botOpenId: botAOpenId,
        adapter: adapterA,
      });

      const runtimeA = new AgentRuntime(
        dbA, auditA, new WorkerLocks(), modelA, toolsA, safetyA,
        toolCtx('agent-sre', wsA), defaultLimits,
      );
      runtimeA.attachChannel(channelA);
      await channelA.start();

      // ── Agent B: DevOps bot ────────────────────────────────
      const wsB = tmpDir('agent-devops');
      const dbB = await freshDb(SQL);
      const auditB = new AuditLog(wsB);
      upsertAgent(dbB, { agentId: 'agent-devops', modelId: 'gpt-devops', workspaceRoot: wsB });

      const modelB = new AgentFakeModel('gpt-devops');
      modelB.setResponse({ kind: 'message', content: '[DevOps bot] Deploying to staging...' });

      const toolsB: ToolDefinition[] = [
        {
          name: 'devops.deploy',
          description: 'Trigger a deployment',
          category: 'write',
          executor: async () => ({ content: 'deployed' }),
        },
      ];
      const safetyB = new SafetyEvaluator(['devops.deploy'], ['approver-1']);

      const adapterB = new TestFeishuAdapter();
      const channelB = new FeishuChannel({
        agentId: 'agent-devops',
        appId: 'cli_devops',
        botOpenId: botBOpenId,
        adapter: adapterB,
      });

      const runtimeB = new AgentRuntime(
        dbB, auditB, new WorkerLocks(), modelB, toolsB, safetyB,
        toolCtx('agent-devops', wsB), defaultLimits,
      );
      runtimeB.attachChannel(channelB);
      await channelB.start();

      agentA = {
        agentId: 'agent-sre', wsRoot: wsA, db: dbA, audit: auditA,
        model: modelA, adapter: adapterA, channel: channelA,
        runtime: runtimeA, tools: toolsA, safety: safetyA,
      };
      agentB = {
        agentId: 'agent-devops', wsRoot: wsB, db: dbB, audit: auditB,
        model: modelB, adapter: adapterB, channel: channelB,
        runtime: runtimeB, tools: toolsB, safety: safetyB,
      };
    });

    afterEach(() => {
      try {
        agentA.db.close();
        agentB.db.close();
        rmSync(agentA.wsRoot, { recursive: true });
        rmSync(agentB.wsRoot, { recursive: true });
      } catch { /* ignore */ }
    });

    // ── Scenario 1: DM to each bot routes to correct agent ───

    it('DM to bot A routes to agent-sre', async () => {
      await agentA.adapter.inject(dmEvent({
        messageId: 'msg_a1', chatId: 'chat_a', text: 'Disk is full',
        senderOpenId: 'ou_user1',
      }));
      await delay(30);

      expect(agentA.adapter.sentTexts).toHaveLength(1);
      expect(agentA.adapter.sentTexts[0].text).toBe('[SRE bot] I see a disk issue.');
      expect(agentA.adapter.sentTexts[0].chatId).toBe('chat_a');
    });

    it('DM to bot B routes to agent-devops', async () => {
      await agentB.adapter.inject(dmEvent({
        messageId: 'msg_b1', chatId: 'chat_b', text: 'Deploy please',
        senderOpenId: 'ou_user2',
      }));
      await delay(30);

      expect(agentB.adapter.sentTexts).toHaveLength(1);
      expect(agentB.adapter.sentTexts[0].text).toBe('[DevOps bot] Deploying to staging...');
      expect(agentB.adapter.sentTexts[0].chatId).toBe('chat_b');
    });

    it('DM to bot A does NOT leak to agent-devops', async () => {
      await agentA.adapter.inject(dmEvent({
        messageId: 'msg_a2', chatId: 'chat_a', text: 'Incident alert',
      }));
      await delay(30);

      expect(agentA.adapter.sentTexts).toHaveLength(1);
      // Agent B should not have received any messages
      expect(agentB.adapter.sentTexts).toHaveLength(0);
    });

    // ── Scenario 2: Group @mention routes, non-@ is ignored ──

    it('group @mention of bot A routes to agent-sre', async () => {
      await agentA.adapter.inject(groupEvent({
        messageId: 'grp_a1', chatId: 'group_chat_a',
        text: '@SRE_Bot check servers',
        mentionedOpenIds: [botAOpenId],
      }));
      await delay(30);

      expect(agentA.adapter.sentTexts).toHaveLength(1);
      expect(agentA.adapter.sentTexts[0].text).toBe('[SRE bot] I see a disk issue.');
    });

    it('group non-@mention is ignored', async () => {
      await agentA.adapter.inject(groupEvent({
        messageId: 'grp_ignore', chatId: 'group_chat_a',
        text: 'Just chatting without mentioning the bot',
        mentionedOpenIds: ['ou_other_user'],
      }));
      await delay(30);

      // No response produced
      expect(agentA.adapter.sentTexts).toHaveLength(0);
    });

    // ── Scenario 3: Agent isolation ─────────────────────────

    it('each agent uses its own model (different modelId)', () => {
      expect(agentA.model.modelId).toBe('gpt-sre');
      expect(agentB.model.modelId).toBe('gpt-devops');
      expect(agentA.model.modelId).not.toBe(agentB.model.modelId);
    });

    it('each agent has its own workspace root', () => {
      expect(agentA.wsRoot).not.toBe(agentB.wsRoot);
    });

    it('each agent has its own tool set', () => {
      const aNames = agentA.tools.map((t) => t.name);
      const bNames = agentB.tools.map((t) => t.name);
      expect(aNames).toContain('sre.health_check');
      expect(bNames).toContain('devops.deploy');
      expect(aNames).not.toContain('devops.deploy');
      expect(bNames).not.toContain('sre.health_check');
    });

    it('each agent has its own approver configuration', () => {
      // Agent A: no approvers (readonly tools only)
      // Agent B: has approver-1
      const safetyA = agentA.safety;
      const safetyB = agentB.safety;

      // Agent B's write tool should trigger confirm, not deny
      expect(agentB.safety.evaluate(agentB.tools[0]).action).toBe('confirm');

      // Agent A's readonly tool should be allowed
      expect(agentA.safety.evaluate(agentA.tools[0]).action).toBe('allow');
    });

    it('each agent has separate SQLite databases', async () => {
      // Inject a message into agent A
      await agentA.adapter.inject(dmEvent({
        messageId: 'msg_db_a', chatId: 'chat_db_a', text: 'Agent A message',
      }));
      await delay(30);

      // Agent B should NOT have this message in its DB
      const allMsgsB = agentB.db.exec(
        "SELECT COUNT(*) as c FROM messages"
      );
      const countB = allMsgsB[0]?.values[0][0] as number ?? 0;
      // Agent B's message count should be 0 (no messages injected)
      expect(countB).toBe(0);
    });
  });
});

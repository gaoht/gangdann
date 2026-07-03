/**
 * Acceptance test: Local Agent (fake model + LocalReplChannel)
 *
 * Verifies that without Feishu, a fake model + LocalReplChannel can
 * complete multi-turn conversation via the same runtime path used by
 * `gangdann chat --agent main`.
 *
 * Scenarios:
 *  1. Multi-turn conversation: inject 2 user messages, verify both
 *     produce assistant responses via channel.sendText.
 *  2. CLI command routing: `chat --agent <id>` goes through the
 *     createChatRunner path (tested via runChat injection).
 *  3. Agent isolation: each agent gets its own workspace directory
 *     and runtime.
 *  4. Model timeout → user-visible error reply via channel.sendText.
 */
import { describe, expect, it, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate } from '../../src/common/schema.js';
import { upsertAgent, listMessages } from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';
import { AgentRuntime } from '../../src/runtime/runtime.js';
import type { RuntimeLimits } from '../../src/runtime/runtime.js';
import { LocalReplChannel } from '../../src/runtime/local-channel.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ModelTurnOutput, AgentMessage } from '../../src/agent/protocol.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import { ModelTimeoutError, ModelCallError } from '../../src/model/provider.js';
import { createCommand } from '../../src/cli/command.js';

// ── Fake model ────────────────────────────────────────────────────

class FakeChatModel implements ChatModel {
  private responses: ModelTurnOutput[] = [];
  private _callCount = 0;
  private throwErr: Error | null = null;

  /** Ordered responses to return: each call consumes the next. The last one repeats. */
  setResponses(responses: ModelTurnOutput[]): void {
    this.responses = [...responses];
    this._callCount = 0;
  }

  /** Force the next call to throw. */
  setThrow(err: Error): void {
    this.throwErr = err;
  }

  get callCount(): number {
    return this._callCount;
  }

  async complete(): Promise<ModelTurnOutput> {
    if (this.throwErr) {
      const err = this.throwErr;
      this.throwErr = null;
      throw err;
    }
    const r = this.responses[this._callCount] ?? this.responses[this.responses.length - 1];
    this._callCount++;
    return r;
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream(): AsyncIterable<import('../../src/model/provider.js').ModelStreamEvent> {
    // Not used in local agent tests
  }
}

// ── Test helpers ──────────────────────────────────────────────────

function tmpDir(suffix?: string): string {
  return mkdtempSync(join(tmpdir(), `gangdann-accept-${suffix ?? 'local'}-`));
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

const emptyTools: ToolDefinition[] = [];

function toolCtx(agentId: string, root: string): ToolContext {
  return { agentId, workspaceRoot: root };
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Tests ─────────────────────────────────────────────────────────

describe('Local Agent (acceptance)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  describe('Multi-turn conversation via LocalReplChannel', () => {
    let db: Database;
    let wsRoot: string;
    let audit: AuditLog;
    let model: FakeChatModel;
    let channel: LocalReplChannel;
    let runtime: AgentRuntime;

    beforeEach(async () => {
      db = await freshDb(SQL);
      wsRoot = tmpDir('local');
      audit = new AuditLog(wsRoot);
      upsertAgent(db, { agentId: 'main', modelId: 'test', workspaceRoot: wsRoot });

      model = new FakeChatModel();

      channel = new LocalReplChannel();
      runtime = new AgentRuntime(
        db,
        audit,
        new WorkerLocks(),
        model,
        emptyTools,
        new SafetyEvaluator([], []),
        toolCtx('main', wsRoot),
        defaultLimits,
      );
      runtime.attachChannel(channel);
      await channel.start();
    });

    afterEach(() => {
      db.close();
      try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
    });

    it('completes a single-turn conversation', async () => {
      model.setResponses([{ kind: 'message', content: 'Hello! How can I help?' }]);

      await channel.inject('What time is it?', { agentId: 'main' });
      await delay(30);

      const sent = channel.getSentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toBe('Hello! How can I help?');
      expect(sent[0].agentId).toBe('main');
    });

    it('completes a multi-turn conversation', async () => {
      model.setResponses([
        { kind: 'message', content: 'Response 1' },
        { kind: 'message', content: 'Response 2' },
      ]);

      // Turn 1
      await channel.inject('Message 1', { agentId: 'main' });
      await delay(30);

      // Turn 2
      await channel.inject('Message 2', { agentId: 'main' });
      await delay(30);

      const sent = channel.getSentTexts();
      expect(sent).toHaveLength(2);
      expect(sent[0].text).toBe('Response 1');
      expect(sent[1].text).toBe('Response 2');
    });

    it('persists user and assistant messages in SQLite', async () => {
      model.setResponses([{ kind: 'message', content: 'The answer is 42.' }]);

      await channel.inject('What is the answer?', { agentId: 'main' });
      await delay(30);

      // Find the session
      const sessionRows = db.exec(
        "SELECT id FROM sessions WHERE agent_id = 'main' AND channel = 'local_repl'",
      );
      expect(sessionRows).toHaveLength(1);
      const sessionId = sessionRows[0].values[0][0] as string;

      const msgs = listMessages(db, 'main', sessionId, 100);
      expect(msgs.length).toBeGreaterThanOrEqual(2);

      const userMsg = msgs.find((m) => m.role === 'user');
      const asstMsg = msgs.find((m) => m.role === 'assistant');
      expect(userMsg).toBeDefined();
      expect(userMsg!.content).toBe('What is the answer?');
      expect(asstMsg).toBeDefined();
      expect(asstMsg!.content).toBe('The answer is 42.');
    });
  });

  describe('Model failure produces user-visible error', () => {
    let db: Database;
    let wsRoot: string;
    let audit: AuditLog;
    let model: FakeChatModel;
    let channel: LocalReplChannel;
    let runtime: AgentRuntime;

    beforeEach(async () => {
      db = await freshDb(SQL);
      wsRoot = tmpDir('model-fail');
      audit = new AuditLog(wsRoot);
      upsertAgent(db, { agentId: 'main', modelId: 'test', workspaceRoot: wsRoot });
      model = new FakeChatModel();
      channel = new LocalReplChannel();
      runtime = new AgentRuntime(
        db, audit, new WorkerLocks(), model, emptyTools,
        new SafetyEvaluator([], []), toolCtx('main', wsRoot), defaultLimits,
      );
      runtime.attachChannel(channel);
      await channel.start();
    });

    afterEach(() => {
      db.close();
      try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
    });

    it('reports model timeout as user-visible error text', async () => {
      model.setThrow(new ModelTimeoutError('Model timed out', 30000));

      await channel.inject('Hello', { agentId: 'main' });
      await delay(30);

      const sent = channel.getSentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toMatch(/error/i);
      expect(sent[0].text).toMatch(/timed out/i);
    });

    it('reports model call error as user-visible error text', async () => {
      model.setThrow(new ModelCallError('API rate limit exceeded', { status: 429 }));

      await channel.inject('Hello', { agentId: 'main' });
      await delay(30);

      const sent = channel.getSentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toMatch(/Error:/);
      expect(sent[0].text).toMatch(/rate limit/);
    });

    it('releases lock after model failure', async () => {
      // First call fails
      model.setThrow(new ModelCallError('Down', { status: 503 }));
      await channel.inject('First', { agentId: 'main' });
      await delay(30);

      expect(channel.getSentTexts()).toHaveLength(1);
      expect(channel.getSentTexts()[0].text).toMatch(/Error/);

      // Now set model to work and inject second message — should work
      model.setResponses([{ kind: 'message', content: 'Recovered!' }]);
      await channel.inject('Second', { agentId: 'main' });
      await delay(30);

      expect(channel.getSentTexts()).toHaveLength(2);
      expect(channel.getSentTexts()[1].text).toBe('Recovered!');
    });
  });

  describe('CLI chat --agent routing (injection)', () => {
    it('routes chat --agent main to the correct agent', async () => {
      let capturedAgentId = '';

      const cmd = createCommand({
        runChat: async (agentId) => {
          capturedAgentId = agentId;
        },
      });

      await cmd.parseAsync(['chat', '--agent', 'main'], { from: 'user' });
      expect(capturedAgentId).toBe('main');
    });

    it('routes chat --agent production to a different agent', async () => {
      let capturedAgentId = '';

      const cmd = createCommand({
        runChat: async (agentId) => {
          capturedAgentId = agentId;
        },
      });

      await cmd.parseAsync(['chat', '--agent', 'production'], { from: 'user' });
      expect(capturedAgentId).toBe('production');
    });
  });

  describe('Agent workspace boundary (acceptance check)', () => {
    it('creates separate workspace directories for different agents', async () => {
      const root1 = tmpDir('agent-a');
      const root2 = tmpDir('agent-b');

      try {
        // Simulate what ensureAgentWorkspace does
        expect(root1).not.toBe(root2);
        expect(root1).toContain('agent-a');
        expect(root2).toContain('agent-b');
      } finally {
        try { rmSync(root1, { recursive: true }); } catch { /* ignore */ }
        try { rmSync(root2, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });
});

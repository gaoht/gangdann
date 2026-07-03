/**
 * Acceptance test: Security and Memory (end-to-end verification)
 *
 * Verifies:
 *   - Readonly tools are auto-allowed (no confirmation).
 *   - Write/high_risk tools need approval with approvers configured.
 *   - Denied tools are NOT executed.
 *   - SQLite recovery: sessions, messages, pending confirmations,
 *     and memory search are all readable.
 *   - JSONL audit files are readable for conversation and trace events.
 */
import { describe, expect, it, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate } from '../../src/common/schema.js';
import {
  upsertAgent,
  listMessages,
  searchMemory,
  replaceMemoryChunks,
  appendMessage,
  createConfirmation,
} from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ModelTurnOutput, AgentMessage } from '../../src/agent/protocol.js';
import { runAgentTurn, type StateStore, type AgentTurnResult } from '../../src/agent/loop.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';
import { AgentRuntime } from '../../src/runtime/runtime.js';
import type { RuntimeLimits } from '../../src/runtime/runtime.js';
import { LocalReplChannel } from '../../src/runtime/local-channel.js';

// ── Helpers ────────────────────────────────────────────────────────

function tmpDir(suffix?: string): string {
  return mkdtempSync(join(tmpdir(), `gangdann-sec-${suffix ?? 'test'}-`));
}

async function freshDb(SQL: Awaited<ReturnType<typeof initSqlJs>>): Promise<Database> {
  const d = new SQL.Database();
  migrate(d);
  return d;
}

function makeStateStore(db: Database): StateStore {
  return {
    appendMessage(input) {
      return appendMessage(db, input);
    },
    createConfirmation(input) {
      return createConfirmation(db, input);
    },
  };
}

// ── Fake model ─────────────────────────────────────────────────────

class FakeModelForSecurity implements ChatModel {
  private responses: ModelTurnOutput[] = [];

  setNext(r: ModelTurnOutput): void {
    this.responses = [r];
  }

  async complete(): Promise<ModelTurnOutput> {
    return this.responses.shift() ?? { kind: 'message', content: 'fallback' };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream(): AsyncIterable<import('../../src/model/provider.js').ModelStreamEvent> {
    // Not used in security tests
  }
}

// ── Tool factories ─────────────────────────────────────────────────

function readonlyTool(name: string, result: string): ToolDefinition {
  return {
    name,
    description: `Readonly tool: ${name}`,
    category: 'readonly',
    executor: async () => ({ content: result }),
  };
}

const defaultLimits: RuntimeLimits = {
  maxTurnIterations: 10,
  toolTimeoutSeconds: 30,
  confirmationTimeoutMinutes: 5,
};

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Tests ──────────────────────────────────────────────────────────

describe('Security & Memory (acceptance)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  describe('Readonly tool auto-allow', () => {
    it('executes readonly tool without confirmation when in allowlist', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('ro-auto');
      const audit = new AuditLog(wsRoot);

      try {
        const tool = readonlyTool('file_read', 'file contents');
        const safety = new SafetyEvaluator(['file_read'], []);

        const model = new FakeModelForSecurity();
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_ro', name: 'file_read', arguments: { path: 'test.txt' } }],
        });
        model.setNext({ kind: 'message', content: 'Read complete.' });

        const store = makeStateStore(db);
        const result = await runAgentTurn({
          agentId: 'test-agent',
          sessionId: 's1',
          traceId: 'tr_ro',
          messages: [{ role: 'user', content: 'Read file' }],
          model,
          tools: [tool],
          safety,
          store,
          audit,
          limits: defaultLimits,
          toolContext: { agentId: 'test-agent', workspaceRoot: wsRoot },
        });

        expect(result.status).toBe('completed');
        if (result.status === 'completed') {
          expect(result.text).toBe('Read complete.');
        }

        // Verify no confirmation was created (auto-allowed)
        const confirmStmt = db.prepare("SELECT COUNT(*) as c FROM confirmations");
        confirmStmt.step();
        const count = confirmStmt.getAsObject().c as number;
        confirmStmt.free();
        expect(count).toBe(0);
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });

  describe('Write needs approval', () => {
    it('triggers confirmation for write tool when approvers are configured', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('write-confirm');
      const audit = new AuditLog(wsRoot);

      try {
        const tool: ToolDefinition = {
          name: 'file_write',
          description: 'Write a file',
          category: 'write',
          executor: async () => ({ content: 'written' }),
        };
        const safety = new SafetyEvaluator(['file_write'], ['approver-1']);

        const model = new FakeModelForSecurity();
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_wr', name: 'file_write', arguments: { path: 'out.txt', content: 'hello' } }],
        });

        const store = makeStateStore(db);
        const result = await runAgentTurn({
          agentId: 'test-agent',
          sessionId: 's2',
          traceId: 'tr_wr',
          messages: [{ role: 'user', content: 'Write file' }],
          model,
          tools: [tool],
          safety,
          store,
          audit,
          limits: defaultLimits,
          toolContext: { agentId: 'test-agent', workspaceRoot: wsRoot },
        });

        expect(result.status).toBe('waiting_confirmation');
        if (result.status === 'waiting_confirmation') {
          expect(result.prompt).toBeTruthy();
          expect(result.confirmationId).toBeTypeOf('string');
        }

        // Verify confirmation is persisted with status 'pending'
        const confirmStmt = db.prepare(
          "SELECT id, tool_name, status FROM confirmations WHERE status = 'pending'"
        );
        const pending: Array<{ id: string; tool_name: string; status: string }> = [];
        while (confirmStmt.step()) {
          const row = confirmStmt.getAsObject();
          pending.push({
            id: row.id as string,
            tool_name: row.tool_name as string,
            status: row.status as string,
          });
        }
        confirmStmt.free();
        expect(pending).toHaveLength(1);
        expect(pending[0].tool_name).toBe('file_write');
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });

  describe('Denied tool not executed', () => {
    it('does NOT execute tool when safety denies (not in allowlist)', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('deny');
      const audit = new AuditLog(wsRoot);

      try {
        let wasExecuted = false;
        const tool: ToolDefinition = {
          name: 'dangerous.cmd',
          description: 'A dangerous command',
          category: 'high_risk',
          executor: async () => {
            wasExecuted = true;
            return { content: 'ran' };
          },
        };

        // Tool is NOT in the allowlist -> denied
        const safety = new SafetyEvaluator([], []);

        const model = new FakeModelForSecurity();
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_deny', name: 'dangerous.cmd', arguments: { cmd: 'rm -rf /' } }],
        });
        model.setNext({ kind: 'message', content: 'Attempt blocked.' });

        const store = makeStateStore(db);
        const result = await runAgentTurn({
          agentId: 'test-agent',
          sessionId: 's3',
          traceId: 'tr_deny',
          messages: [{ role: 'user', content: 'Run dangerous command' }],
          model,
          tools: [tool],
          safety,
          store,
          audit,
          limits: defaultLimits,
          toolContext: { agentId: 'test-agent', workspaceRoot: wsRoot },
        });

        expect(result.status).toBe('completed');
        expect(wasExecuted).toBe(false);

        // The tool result passed to model should contain "denied"
        if (result.status === 'completed') {
          expect(result.text).toBe('Attempt blocked.');
        }
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });

    it('does NOT execute write tool when approvers are empty (deny by rule 4)', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('deny-no-approvers');
      const audit = new AuditLog(wsRoot);

      try {
        let wasExecuted = false;
        const tool: ToolDefinition = {
          name: 'file_write',
          description: 'Write a file',
          category: 'write',
          executor: async () => {
            wasExecuted = true;
            return { content: 'written' };
          },
        };

        // In allowlist but NO approvers -> deny (rule 4)
        const safety = new SafetyEvaluator(['file_write'], []);

        const model = new FakeModelForSecurity();
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_deny2', name: 'file_write', arguments: { path: 'x', content: 'y' } }],
        });
        model.setNext({ kind: 'message', content: 'Cannot write: no approver.' });

        const store = makeStateStore(db);
        const result = await runAgentTurn({
          agentId: 'test-agent',
          sessionId: 's4',
          traceId: 'tr_deny2',
          messages: [{ role: 'user', content: 'Write without approver' }],
          model,
          tools: [tool],
          safety,
          store,
          audit,
          limits: defaultLimits,
          toolContext: { agentId: 'test-agent', workspaceRoot: wsRoot },
        });

        expect(result.status).toBe('completed');
        expect(wasExecuted).toBe(false);
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });

  describe('SQLite recovery: sessions, messages, confirmations, memory', () => {
    let db: Database;

    beforeEach(async () => {
      db = await freshDb(SQL);
    });

    afterEach(() => {
      db.close();
    });

    it('can recover sessions and messages from SQLite', () => {
      // Create a session directly
      db.run(
        "INSERT INTO sessions (id, agent_id, channel, external_id) VALUES (?, ?, ?, ?)",
        ['sess-1', 'agent-x', 'feishu_dm', 'ext-1'],
      );

      // Create messages
      appendMessage(db, {
        agentId: 'agent-x', sessionId: 'sess-1', role: 'user',
        content: 'Hello', externalMessageId: 'msg-1',
      });
      appendMessage(db, {
        agentId: 'agent-x', sessionId: 'sess-1', role: 'assistant',
        content: 'Hi there!',
      });

      // Recover: list messages
      const msgs = listMessages(db, 'agent-x', 'sess-1', 100);
      expect(msgs).toHaveLength(2);
      expect(msgs[0].role).toBe('user');
      expect(msgs[0].content).toBe('Hello');
      expect(msgs[1].role).toBe('assistant');
      expect(msgs[1].content).toBe('Hi there!');
    });

    it('can recover pending confirmations from SQLite', () => {
      // Create a session
      db.run(
        "INSERT INTO sessions (id, agent_id, channel, external_id) VALUES (?, ?, ?, ?)",
        ['sess-c', 'agent-x', 'feishu_dm', 'ext-c'],
      );

      // Create a pending confirmation
      createConfirmation(db, {
        agentId: 'agent-x',
        sessionId: 'sess-c',
        toolCallId: 'tc-1',
        toolName: 'file_write',
        parameters: '{"path":"test.txt"}',
        message: 'Confirm?',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      });

      // Read it back
      const stmt = db.prepare(
        "SELECT id, tool_name, status, tool_call_id FROM confirmations WHERE agent_id = 'agent-x'"
      );
      const results: Array<Record<string, unknown>> = [];
      while (stmt.step()) {
        results.push(stmt.getAsObject());
      }
      stmt.free();

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('pending');
      expect(results[0].tool_name).toBe('file_write');
      expect(results[0].tool_call_id).toBe('tc-1');
    });

    it('can search memory via FTS5', () => {
      // Insert memory chunks
      replaceMemoryChunks(db, 'agent-x', [
        { chunkId: 'c1', content: 'The API uses port 8080', source: 'memory.md' },
        { chunkId: 'c2', content: 'Deploy to production on Fridays', source: 'memory.md' },
        { chunkId: 'c3', content: 'Port 3000 is for development', source: 'memory.md' },
      ]);

      // Search for "port"
      const results = searchMemory(db, 'agent-x', 'port', 5);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.content.includes('port'))).toBe(true);
    });

    it('memory search is scoped by agentId', () => {
      // Agent X memory
      replaceMemoryChunks(db, 'agent-x', [
        { chunkId: 'x1', content: 'X secret value = 42', source: 'x-memory.md' },
      ]);
      // Agent Y memory
      replaceMemoryChunks(db, 'agent-y', [
        { chunkId: 'y1', content: 'Y secret value = 99', source: 'y-memory.md' },
      ]);

      const xResults = searchMemory(db, 'agent-x', 'secret', 5);
      const yResults = searchMemory(db, 'agent-y', 'secret', 5);

      expect(xResults).toHaveLength(1);
      expect(xResults[0].content).toContain('42');
      expect(yResults).toHaveLength(1);
      expect(yResults[0].content).toContain('99');
    });
  });

  describe('JSONL audit readability', () => {
    it('JSONL contains readable conversation events', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('jsonl-conv');
      const audit = new AuditLog(wsRoot);

      try {
        // Write some audit events
        audit.append({
          ts: new Date().toISOString(),
          category: 'conversation',
          eventType: 'message.received',
          agentId: 'agent-z',
          sessionId: 'sess-z',
          summary: 'User asked about weather',
        });
        audit.append({
          ts: new Date().toISOString(),
          category: 'conversation',
          eventType: 'message.sent',
          agentId: 'agent-z',
          sessionId: 'sess-z',
          summary: 'Bot replied: It is sunny today',
        });

        // Read back as JSONL
        const events = audit.readConversation('sess-z');
        expect(events).toHaveLength(2);
        expect(events[0].eventType).toBe('message.received');
        expect(events[1].eventType).toBe('message.sent');
        expect(events[0].category).toBe('conversation');
        expect(events[1].category).toBe('conversation');

        // Conversation events go to sessions/<sessionId>.jsonl
        const convPath = join(wsRoot, 'sessions', 'sess-z.jsonl');
        expect(existsSync(convPath)).toBe(true);
        const raw = readFileSync(convPath, 'utf-8').trim();
        const lines = raw.split('\n');
        expect(lines).toHaveLength(2);
        for (const line of lines) {
          const parsed = JSON.parse(line);
          expect(parsed.ts).toBeTypeOf('string');
          expect(parsed.category).toBe('conversation');
          expect(parsed.agentId).toBe('agent-z');
        }
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });

    it('JSONL contains readable trace events', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('jsonl-trace');
      const audit = new AuditLog(wsRoot);

      try {
        audit.append({
          ts: new Date().toISOString(),
          category: 'trace',
          eventType: 'turn_summary',
          agentId: 'agent-t',
          sessionId: 'sess-t',
          traceId: 'trace-001',
          summary: 'Turn 1/10',
          data: { iteration: 1, messageCount: 3 },
        });
        audit.append({
          ts: new Date().toISOString(),
          category: 'trace',
          eventType: 'tool.executed',
          agentId: 'agent-t',
          sessionId: 'sess-t',
          traceId: 'trace-001',
          summary: 'Tool file.read executed',
          data: { toolCallId: 'tc-1', toolName: 'file_read' },
        });
        audit.append({
          ts: new Date().toISOString(),
          category: 'trace',
          eventType: 'turn_complete',
          agentId: 'agent-t',
          sessionId: 'sess-t',
          traceId: 'trace-001',
          summary: 'Turn completed',
        });

        // Read trace events from daemon.log (plain text format)
        const tracePath = join(wsRoot, 'logs', 'daemon.log');
        expect(existsSync(tracePath)).toBe(true);

        const content = readFileSync(tracePath, 'utf-8');
        const lines = content.trim().split('\n');
        expect(lines.length).toBeGreaterThanOrEqual(3);

        // All trace lines should reference the expected agent, session, and trace
        for (const line of lines) {
          expect(line).toContain('agent=agent-t');
          expect(line).toContain('session=sess-t');
          expect(line).toContain('trace=trace-00'); // trace-001 truncated to 8 chars
        }

        // Should contain expected event types
        expect(content).toContain('[turn_summary]');
        expect(content).toContain('[tool.executed]');
        expect(content).toContain('[turn_complete]');
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });

    it('JSONL audit redacts API keys', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('jsonl-redact');
      const audit = new AuditLog(wsRoot);

      try {
        audit.append({
          ts: new Date().toISOString(),
          category: 'trace',
          eventType: 'model.request',
          agentId: 'agent-r',
          sessionId: 'sess-r',
          traceId: 'tr-r',
          summary: 'Model request sent',
          data: {
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-should-be-redacted-12345',
            model: 'gpt-4',
          },
        });

        // Read trace from daemon.log and verify redaction
        const tracePath = join(wsRoot, 'logs', 'daemon.log');
        expect(existsSync(tracePath)).toBe(true);

        const content = readFileSync(tracePath, 'utf-8');
        expect(content).toContain('[model.request]');

        // The apiKey should have been redacted
        expect(content).toContain('[REDACTED]');
        expect(content).not.toContain('sk-should-be-redacted-12345');

        // Other fields should be intact
        expect(content).toContain('gpt-4');
        expect(content).toContain('https://api.openai.com/v1');
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });

  describe('End-to-end: AgentRuntime with safety evaluator', () => {
    it('readonly tool bypasses confirmation in full runtime', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('e2e-ro');
      const audit = new AuditLog(wsRoot);

      try {
        upsertAgent(db, { agentId: 'e2e', modelId: 'test-model', workspaceRoot: wsRoot });

        const model = new FakeModelForSecurity();
        // Model returns a tool call for file.read
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_e2e_ro', name: 'file_read', arguments: { path: 'test.txt' } }],
        });
        model.setNext({ kind: 'message', content: 'File read successfully.' });

        const tools: ToolDefinition[] = [
          readonlyTool('file_read', 'fake file content'),
        ];
        // Tool IS in allowlist, readonly -> auto-allow
        const safety = new SafetyEvaluator(['file_read'], []);

        const channel = new LocalReplChannel();
        const runtime = new AgentRuntime(
          db, audit, new WorkerLocks(), model, tools, safety,
          { agentId: 'e2e', workspaceRoot: wsRoot },
          defaultLimits,
        );
        runtime.attachChannel(channel);
        await channel.start();

        await channel.inject('Read my file', { agentId: 'e2e' });
        await delay(30);

        const sent = channel.getSentTexts();
        expect(sent).toHaveLength(1);
        expect(sent[0].text).toBe('File read successfully.');

        // No confirmations should be pending
        const stmt = db.prepare("SELECT COUNT(*) as c FROM confirmations WHERE status = 'pending'");
        stmt.step();
        const pendingCount = stmt.getAsObject().c as number;
        stmt.free();
        expect(pendingCount).toBe(0);
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });

    it('high_risk tool triggers confirmation in full runtime', async () => {
      const db = await freshDb(SQL);
      const wsRoot = tmpDir('e2e-hr');
      const audit = new AuditLog(wsRoot);

      try {
        upsertAgent(db, { agentId: 'e2e', modelId: 'test-model', workspaceRoot: wsRoot });

        const model = new FakeModelForSecurity();
        model.setNext({
          kind: 'tool_calls',
          calls: [{ id: 'tc_e2e_hr', name: 'bash', arguments: { command: 'rm -rf /' } }],
        });

        let wasExecuted = false;
        const tools: ToolDefinition[] = [
          {
            name: 'bash',
            description: 'Execute shell command',
            category: 'high_risk',
            executor: async () => {
              wasExecuted = true;
              return { content: 'ran' };
            },
          },
        ];
        // In allowlist with approvers -> confirm (not deny)
        const safety = new SafetyEvaluator(['bash'], ['admin-user']);

        const channel = new LocalReplChannel();
        const runtime = new AgentRuntime(
          db, audit, new WorkerLocks(), model, tools, safety,
          { agentId: 'e2e', workspaceRoot: wsRoot },
          defaultLimits,
        );
        runtime.attachChannel(channel);
        await channel.start();

        await channel.inject('Delete all files', { agentId: 'e2e' });
        await delay(30);

        // Should have sent a confirmation, NOT a text response
        const confirmations = channel.getSentConfirmations();
        expect(confirmations).toHaveLength(1);
        expect(confirmations[0].text).toContain('bash');

        // Tool should NOT have been executed
        expect(wasExecuted).toBe(false);

        // Confirmation should be persisted as pending
        const stmt = db.prepare("SELECT COUNT(*) as c FROM confirmations WHERE status = 'pending'");
        stmt.step();
        const pendingCount = stmt.getAsObject().c as number;
        stmt.free();
        expect(pendingCount).toBe(1);
      } finally {
        db.close();
        try { rmSync(wsRoot, { recursive: true }); } catch { /* ignore */ }
      }
    });
  });
});

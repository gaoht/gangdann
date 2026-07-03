import { describe, expect, it, vi, beforeAll } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import { appendMessage, createConfirmation } from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import type { ModelTurnOutput } from '../../src/agent/protocol.js';
import type { RunAgentTurnInput, StateStore } from '../../src/agent/loop.js';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// NOTE: The import below will fail until src/tools/subagents.ts is created.
// This is intentional -- TDD Step 1 expects a failing test.
import { createAgentRunTool } from '../../src/tools/subagents.js';

// ── Helpers ──────────────────────────────────────────────────────────

function freshDb(SQL: Awaited<ReturnType<typeof initSqlJs>>): Database {
  const d = new SQL.Database();
  migrate(d);
  return d;
}

function createInMemoryStore(db: Database): StateStore {
  return {
    appendMessage(input) {
      return appendMessage(db, input);
    },
    createConfirmation(input) {
      return createConfirmation(db, input);
    },
  };
}

function makeReadTool(overrides?: Partial<ToolDefinition>): ToolDefinition {
  return {
    name: 'test.read',
    description: 'A read-only test tool',
    category: 'readonly',
    executor: vi.fn().mockResolvedValue({ content: 'read ok' }),
    ...overrides,
  };
}

function makeWriteTool(overrides?: Partial<ToolDefinition>): ToolDefinition {
  return {
    name: 'test.write',
    description: 'A write test tool',
    category: 'write',
    executor: vi.fn().mockResolvedValue({ content: 'write ok' }),
    ...overrides,
  };
}

function makeHighRiskTool(overrides?: Partial<ToolDefinition>): ToolDefinition {
  return {
    name: 'test.deploy',
    description: 'A high-risk deployment tool',
    category: 'high_risk',
    executor: vi.fn().mockResolvedValue({ content: 'deploy ok' }),
    ...overrides,
  };
}

function defaultLimits() {
  return {
    maxTurnIterations: 5,
    toolTimeoutSeconds: 60,
    confirmationTimeoutMinutes: 5,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe('createAgentRunTool', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  // ── Test 1: agent.run is a ToolDefinition with high_risk category ──

  it('returns a ToolDefinition named agent.run with high_risk category', () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);
    const model = { complete: vi.fn(), stream: vi.fn() } as ChatModel;
    const safety = new SafetyEvaluator([], []);
    const readTool = makeReadTool();

    const tool = createAgentRunTool({
      runAgentTurn: vi.fn(),
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-1',
      traceId: 'trace-1',
    });

    expect(tool.name).toBe('agent_run');
    expect(tool.category).toBe('high_risk');
    expect(tool.description).toBeTruthy();
    expect(tool.parameters).toBeDefined();

    // Verify parameters schema
    const params = tool.parameters as Record<string, unknown>;
    expect(params.type).toBe('object');
    const props = params.properties as Record<string, unknown>;
    expect(props.preset).toBeDefined();
    expect(props.prompt).toBeDefined();
    const required = params.required as string[];
    expect(required).toContain('preset');
    expect(required).toContain('prompt');
  });

  // ── Test 2: researcher preset only allows readonly tools ────────────

  it('researcher preset passes only readonly tools to child turn', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });
    const writeTool = makeWriteTool({ name: 'fs.write' });
    const highRiskTool = makeHighRiskTool({ name: 'deploy.app' });

    // Mock runAgentTurn that captures the tools it received
    let capturedTools: ToolDefinition[] = [];
    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      capturedTools = input.tools;
      return { status: 'completed' as const, text: 'Child completed successfully' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'Hello',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(
      ['fs.read', 'fs.write', 'deploy.app', 'agent_run'],
      [],
    );

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool, writeTool, highRiskTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-1',
      traceId: 'trace-1',
    });

    const result = await tool.executor(
      { preset: 'researcher', prompt: 'Research the codebase' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    // Verify child turn was called with only readonly tools
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(capturedTools).toHaveLength(1);
    expect(capturedTools[0].name).toBe('fs.read');
    // write and high_risk tools NOT passed
    expect(capturedTools.every((t) => t.category === 'readonly')).toBe(true);

    // Result is returned as tool result text
    expect(result.content).toContain('Child completed successfully');
  });

  // ── Test 3: general preset inherits parent allowlist ───────────────

  it('general preset passes all provided tools to child turn', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });
    const writeTool = makeWriteTool({ name: 'fs.write' });
    const highRiskTool = makeHighRiskTool({ name: 'deploy.app' });

    let capturedTools: ToolDefinition[] = [];
    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      capturedTools = input.tools;
      return { status: 'completed' as const, text: 'General task done' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'Hello',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(
      ['fs.read', 'fs.write', 'deploy.app', 'agent_run'],
      [],
    );

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool, writeTool, highRiskTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-1',
      traceId: 'trace-1',
    });

    const result = await tool.executor(
      { preset: 'general', prompt: 'Do a general task' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    // All tools passed (inherits parent's full tool list)
    expect(capturedTools).toHaveLength(3);
    const names = capturedTools.map((t) => t.name).sort();
    expect(names).toEqual(['deploy.app', 'fs.read', 'fs.write']);
    expect(result.content).toContain('General task done');
  });

  // ── Test 4: child uses same agentId and workspace ──────────────────

  it('child turn uses same agentId and workspace from tool context', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });

    let capturedInput: RunAgentTurnInput | null = null;
    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      capturedInput = input;
      return { status: 'completed' as const, text: 'Done' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'agent_run'], []);

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-parent',
      traceId: 'trace-parent',
    });

    const ctx: ToolContext = { agentId: 'agent-alpha', workspaceRoot: '/home/agent/workspace' };
    await tool.executor(
      { preset: 'general', prompt: 'Hello child' },
      ctx,
    );

    expect(capturedInput).not.toBeNull();
    expect(capturedInput!.agentId).toBe('agent-alpha');
    expect(capturedInput!.sessionId).toBe('session-parent');
    expect(capturedInput!.toolContext).toBe(ctx);
    expect(capturedInput!.toolContext.agentId).toBe('agent-alpha');
    expect(capturedInput!.toolContext.workspaceRoot).toBe('/home/agent/workspace');
  });

  // ── Test 5: memory isolation — child uses same store but isolated by agentId ──

  it('child uses same store but messages are scoped to same agentId', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });

    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      // Simulate child persisting a message via store
      input.store.appendMessage({
        agentId: input.agentId,
        sessionId: input.sessionId,
        role: 'assistant',
        content: 'Child response',
      });
      return { status: 'completed' as const, text: 'Child response' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'agent_run'], []);

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-parent',
      traceId: 'trace-parent',
    });

    await tool.executor(
      { preset: 'general', prompt: 'Hello child' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    // Verify child message was persisted under the same agentId
    const stmt = db.prepare(
      "SELECT agent_id, role, content FROM messages WHERE session_id = 'session-parent' ORDER BY id",
    );
    const msgs: Array<{ agentId: string; role: string; content: string }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      msgs.push({
        agentId: row.agent_id as string,
        role: row.role as string,
        content: row.content as string,
      });
    }
    stmt.free();

    expect(msgs).toHaveLength(1);
    expect(msgs[0].agentId).toBe('agent-1');
    expect(msgs[0].role).toBe('assistant');
    expect(msgs[0].content).toBe('Child response');
  });

  // ── Test 6: child result returned as tool result, NOT sent to channel ──

  it('returns child result as ToolResult content without channel involvement', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });

    const runAgentTurn = vi.fn().mockImplementation(async (_input: RunAgentTurnInput) => {
      return { status: 'completed' as const, text: 'Final child response text' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'agent_run'], []);

    // spy on the store to verify agent.run itself does NOT persist via store
    const appendSpy = vi.spyOn(store, 'appendMessage');

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-channel',
      traceId: 'trace-channel',
    });

    const result = await tool.executor(
      { preset: 'general', prompt: 'Do something' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    // Result is a standard ToolResult with content
    expect(result.content).toBe('Final child response text');
    expect(result.data).toBeUndefined();

    // The store.appendMessage was NOT called directly by agent.run executor
    // (it may be called by runAgentTurn internally for the child, but the tool
    // result itself is returned inline, not sent as a separate channel message)
    // Verify the tool itself didn't additionally persist the result
    const appendCallsForSubagent = appendSpy.mock.calls.filter(
      (call) => (call[0] as { content?: string }).content === 'Final child response text',
    );
    expect(appendCallsForSubagent).toHaveLength(0);

    appendSpy.mockRestore();
  });

  // ── Test 7: JSONL trace includes parentTraceId ─────────────────────

  it('JSONL trace includes parentTraceId linking child to parent', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });

    // Real runAgentTurn would write trace events.
    // For this test, we call the real runAgentTurn with a fake model.
    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message' as const,
        content: 'Sub-agent says hello',
      }),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'agent_run'], []);

    // We need the real runAgentTurn to write traces.
    // Import dynamically since it's ESM and already imported at top of file.
    const { runAgentTurn: realRunAgentTurn } = await import('../../src/agent/loop.js');

    const tool = createAgentRunTool({
      runAgentTurn: realRunAgentTurn,
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-trace-test',
      traceId: 'trace-parent-007',
    });

    await tool.executor(
      { preset: 'general', prompt: 'Say hello' },
      { agentId: 'agent-tracer', workspaceRoot: '/workspace/trace' },
    );

    // Read the plain-text trace file
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    expect(existsSync(tracePath)).toBe(true);

    const content = readFileSync(tracePath, 'utf-8');

    // Should contain agent.run.start event with parent trace reference
    expect(content).toContain('[agent.run.start]');
    expect(content).toContain('parent=trace-pa'); // trace-parent-007 truncated to 8 chars

    // The agent.run.start line should have its own trace= field as well
    const lines = content.trim().split('\n');
    const startLine = lines.find((l) => l.includes('[agent.run.start]'));
    expect(startLine).toBeDefined();
    // Verify trace= appears before parent= on the same line
    const traceIdx = startLine!.indexOf('trace=');
    const parentIdx = startLine!.indexOf('parent=');
    expect(traceIdx).toBeGreaterThan(-1);
    expect(parentIdx).toBeGreaterThan(-1);
    expect(traceIdx).toBeLessThan(parentIdx); // child trace comes before parent in log format
  });

  // ── Test 8: sub-agent failure returns error text in tool result ──

  it('returns failure text in tool result when child turn fails', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });

    const runAgentTurn = vi.fn().mockResolvedValue({
      status: 'failed' as const,
      reason: 'Exceeded maximum turn iterations (5)',
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'agent_run'], []);

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-fail',
      traceId: 'trace-fail',
    });

    const result = await tool.executor(
      { preset: 'general', prompt: 'Do something impossible' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    expect(result.content).toContain('Sub-agent failed');
    expect(result.content).toContain('Exceeded maximum turn iterations');
  });

  // ── Test 9: researcher preset creates a safety evaluator that only allows readonly tools ──

  it('researcher preset child safety allows only readonly tools', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });
    const writeTool = makeWriteTool({ name: 'fs.write' });

    let capturedSafety: SafetyEvaluator | null = null;
    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      capturedSafety = input.safety;
      return { status: 'completed' as const, text: 'Done' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator(['fs.read', 'fs.write', 'agent_run'], []);

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool, writeTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-researcher',
      traceId: 'trace-researcher',
    });

    await tool.executor(
      { preset: 'researcher', prompt: 'Research something' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    expect(capturedSafety).not.toBeNull();
    // Read tool should be allowed
    const readDecision = capturedSafety!.evaluate(readTool);
    expect(readDecision.action).toBe('allow');

    // Write tool should NOT be allowed (denied - not in allowlist)
    const writeDecision = capturedSafety!.evaluate(writeTool);
    expect(writeDecision.action).toBe('deny');
  });

  // ── Test 10: general preset inherits parent safety evaluator ───────

  it('general preset inherits parent safety evaluator behavior', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-sub-'));
    const audit = new AuditLog(auditDir);

    const readTool = makeReadTool({ name: 'fs.read' });
    const writeTool = makeWriteTool({ name: 'fs.write' });

    let capturedSafety: SafetyEvaluator | null = null;
    const runAgentTurn = vi.fn().mockImplementation(async (input: RunAgentTurnInput) => {
      capturedSafety = input.safety;
      return { status: 'completed' as const, text: 'Done' };
    });

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'OK',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    // Parent safety: write tool has approver → confirm
    const safety = new SafetyEvaluator(['fs.read', 'fs.write', 'agent_run'], ['approver-1']);

    const tool = createAgentRunTool({
      runAgentTurn,
      tools: [readTool, writeTool],
      model,
      safety,
      store,
      audit,
      limits: defaultLimits(),
      sessionId: 'session-general',
      traceId: 'trace-general',
    });

    await tool.executor(
      { preset: 'general', prompt: 'General task' },
      { agentId: 'agent-1', workspaceRoot: '/workspace/root' },
    );

    expect(capturedSafety).not.toBeNull();
    // Read tool should be allowed
    const readDecision = capturedSafety!.evaluate(readTool);
    expect(readDecision.action).toBe('allow');

    // Write tool with approver → confirm
    const writeDecision = capturedSafety!.evaluate(writeTool);
    expect(writeDecision.action).toBe('confirm');
  });
});

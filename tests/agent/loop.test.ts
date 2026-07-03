import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import { appendMessage, createConfirmation } from '../../src/common/database.js';
import type { MessageRecord, ConfirmationRecord } from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';
import type { ChatModel, ModelTimeoutError } from '../../src/model/provider.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import type { ModelTurnOutput, AgentMessage } from '../../src/agent/protocol.js';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// NOTE: The import below will fail until src/agent/loop.ts is created.
// This is intentional — TDD Step 1 expects a failing test.
import { runAgentTurn, type StateStore, type AgentTurnResult } from '../../src/agent/loop.js';
import { ModelCallError } from '../../src/model/provider.js';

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

function defaultToolContext(): ToolContext {
  return { agentId: 'test-agent', workspaceRoot: '/tmp/test' };
}

function defaultLimits() {
  return {
    maxTurnIterations: 10,
    toolTimeoutSeconds: 60,
    confirmationTimeoutMinutes: 5,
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

function defaultInput(overrides: Partial<{
  agentId: string;
  sessionId: string;
  traceId: string;
  messages: AgentMessage[];
  model: ChatModel;
  tools: ToolDefinition[];
  safety: SafetyEvaluator;
  store: StateStore;
  audit: AuditLog;
  limits: ReturnType<typeof defaultLimits>;
  toolContext: ToolContext;
}> = {}) {
  return {
    agentId: 'test-agent',
    sessionId: 'session-1',
    traceId: 'trace-1',
    messages: [{ role: 'user' as const, content: 'Hello' }],
    model: undefined as unknown as ChatModel,
    tools: [] as ToolDefinition[],
    safety: undefined as unknown as SafetyEvaluator,
    store: undefined as unknown as StateStore,
    audit: undefined as unknown as AuditLog,
    limits: defaultLimits(),
    toolContext: defaultToolContext(),
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe('runAgentTurn (agent tool-calling loop)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  // ── Test 1: Model returns plain message → completed ─────────────

  it('completes and persists assistant message when model returns a plain message', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const model: ChatModel = {
      complete: vi.fn().mockResolvedValue({
        kind: 'message',
        content: 'Hello, how can I help?',
      } as ModelTurnOutput),
      stream: vi.fn(),
    };

    const safety = new SafetyEvaluator([], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Hi' }],
        model,
        tools: [],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toBe('Hello, how can I help?');
    }

    // Model was called once
    expect(model.complete).toHaveBeenCalledTimes(1);

    // Assistant message was persisted
    const stmt = db.prepare(
      "SELECT role, content FROM messages WHERE session_id = 'session-1' ORDER BY id",
    );
    const msgs: Array<{ role: string; content: string }> = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      msgs.push({ role: row.role as string, content: row.content as string });
    }
    stmt.free();

    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe('assistant');
    expect(msgs[0].content).toBe('Hello, how can I help?');
  });

  // ── Test 2: Model returns tool call → safety allow → execute → model finishes ──

  it('executes tool when safety allows, feeds tool result to model, and completes', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const readExecutor = vi.fn().mockResolvedValue({ content: 'file contents here' });
    const readTool = makeReadTool({ executor: readExecutor });

    // First call: tool_calls. Second call: plain message.
    const complete = vi.fn<[Parameters<ChatModel['complete']>[0]], Promise<ModelTurnOutput>>()
      .mockResolvedValueOnce({
        kind: 'tool_calls',
        content: 'Let me read that file.',
        calls: [{ id: 'tc_001', name: 'test.read', arguments: { path: '/tmp/test.txt' } }],
      })
      .mockResolvedValueOnce({
        kind: 'message',
        content: 'The file contains: Hello World',
      });

    const model: ChatModel = { complete, stream: vi.fn() };

    const safety = new SafetyEvaluator(['test.read'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Read /tmp/test.txt' }],
        model,
        tools: [readTool],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toBe('The file contains: Hello World');
    }

    // Model called twice: initial + after tool result
    expect(complete).toHaveBeenCalledTimes(2);

    // Tool executor was called
    expect(readExecutor).toHaveBeenCalledWith(
      { path: '/tmp/test.txt' },
      { agentId: 'test-agent', workspaceRoot: '/tmp/test' },
    );

    // Second model call should include the tool result message
    const secondCallArgs = complete.mock.calls[1][0];
    const toolMessages = secondCallArgs.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toContain('file contents here');
    expect(toolMessages[0].toolCallId).toBe('tc_001');
    expect(toolMessages[0].name).toBe('test.read');
  });

  // ── Test 3: Safety deny → tool NOT executed, deny info in tool result ──

  it('does NOT execute tool when safety denies, writes deny info as tool result, model continues', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const writeExecutor = vi.fn().mockResolvedValue({ content: 'write ok' });
    const writeTool = makeWriteTool({ executor: writeExecutor });

    // First: tool_calls for write tool. Second: model gets deny info and responds.
    const complete = vi.fn<[Parameters<ChatModel['complete']>[0]], Promise<ModelTurnOutput>>()
      .mockResolvedValueOnce({
        kind: 'tool_calls',
        calls: [{ id: 'tc_002', name: 'test.write', arguments: { path: '/tmp/out.txt' } }],
      })
      .mockResolvedValueOnce({
        kind: 'message',
        content: 'I cannot write that file because the tool was denied.',
      });

    const model: ChatModel = { complete, stream: vi.fn() };

    // test.write is in the allowlist but has no approvers → rule 4: deny
    const safety = new SafetyEvaluator(['test.write'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Write to /tmp/out.txt' }],
        model,
        tools: [writeTool],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toBe('I cannot write that file because the tool was denied.');
    }

    // Tool executor was NOT called
    expect(writeExecutor).not.toHaveBeenCalled();

    // Second model call should get deny info as tool result
    const secondCallArgs = complete.mock.calls[1][0];
    const toolMessages = secondCallArgs.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toContain('denied');
    expect(toolMessages[0].toolCallId).toBe('tc_002');
    expect(toolMessages[0].name).toBe('test.write');
  });

  // ── Test 4: Safety confirm → create confirmation, return waiting_confirmation ──

  it('creates confirmation and returns waiting_confirmation when safety requires confirm', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const writeExecutor = vi.fn().mockResolvedValue({ content: 'write ok' });
    const writeTool = makeWriteTool({ executor: writeExecutor });

    const complete = vi.fn().mockResolvedValue({
      kind: 'tool_calls',
      calls: [{ id: 'tc_003', name: 'test.write', arguments: { path: '/etc/config' } }],
    } as ModelTurnOutput);

    const model: ChatModel = { complete, stream: vi.fn() };

    // test.write is in allowlist, has approver → rule 3: confirm
    const safety = new SafetyEvaluator(['test.write'], ['user-approver-1']);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Write to /etc/config' }],
        model,
        tools: [writeTool],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('waiting_confirmation');
    if (result.status === 'waiting_confirmation') {
      expect(result.confirmationId).toBeTypeOf('string');
      expect(result.prompt).toBeTruthy();
    }

    // Tool executor was NOT called
    expect(writeExecutor).not.toHaveBeenCalled();

    // Confirmation was persisted
    const stmt = db.prepare(
      "SELECT id, tool_call_id, tool_name, status FROM confirmations WHERE session_id = 'session-1'",
    );
    stmt.step();
    const row = stmt.getAsObject();
    stmt.free();

    expect(row.tool_call_id).toBe('tc_003');
    expect(row.tool_name).toBe('test.write');
    expect(row.status).toBe('pending');
  });

  // ── Test 5: Exceeds maxTurnIterations → failed ──────────────────

  it('returns failed when maxTurnIterations is exceeded', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const readTool = makeReadTool();

    // Always returns tool_calls, never finishes
    const complete = vi.fn().mockResolvedValue({
      kind: 'tool_calls',
      calls: [{ id: 'tc_loop', name: 'test.read', arguments: {} }],
    } as ModelTurnOutput);

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator(['test.read'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Start looping' }],
        model,
        tools: [readTool],
        safety,
        store,
        audit,
        limits: { maxTurnIterations: 3, toolTimeoutSeconds: 60, confirmationTimeoutMinutes: 5 },
      }),
    );

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toContain('max');
    }

    // Model was called exactly maxTurnIterations times
    expect(complete).toHaveBeenCalledTimes(3);
  });

  // ── Test 6: Model timeout → failed, writes model.timeout trace ──

  it('returns failed and writes model.timeout trace when model times out', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const { ModelTimeoutError } = await import('../../src/model/provider.js');
    const complete = vi.fn().mockRejectedValue(
      new ModelTimeoutError('Model timed out', 30000),
    );

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator([], []);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Hi' }],
        model,
        tools: [],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toMatch(/timed out/i);
    }

    // Trace file should contain model.timeout event
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    const content = readFileSync(tracePath, 'utf-8');
    expect(existsSync(tracePath)).toBe(true);
    const traceContent = readFileSync(tracePath, 'utf-8');
    expect(traceContent).toContain('model.timeout');
  });

  // ── Test 6b: Model error → failed, writes model.error trace ─────

  it('returns failed and writes model.error trace when model call fails', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const complete = vi.fn().mockRejectedValue(
      new ModelCallError('API rate limit exceeded', { status: 429, code: 'rate_limit_exceeded' }),
    );

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator([], []);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Hi' }],
        model,
        tools: [],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.reason).toContain('rate limit');
    }

    // Trace file should contain model.error event
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    const content = readFileSync(tracePath, 'utf-8');
    expect(existsSync(tracePath)).toBe(true);
    const traceContent = readFileSync(tracePath, 'utf-8');
    expect(traceContent).toContain('model.error');
  });

  // ── Test 7: Tool timeout → tool result with timeout text, continues, writes tool.timeout trace ──

  it('returns timeout tool result and writes tool.timeout trace when tool execution times out', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    // Tool that hangs forever
    const slowExecutor = vi.fn().mockImplementation(
      () => new Promise<{ content: string }>(() => {
        // never resolves — no timeout MS set; use global
      }),
    );
    const slowTool: ToolDefinition = {
      name: 'test.slow',
      description: 'A slow tool',
      category: 'readonly',
      executor: slowExecutor,
    };

    // First: tool_calls for slow tool. Second: model summarizes.
    const complete = vi.fn<[Parameters<ChatModel['complete']>[0]], Promise<ModelTurnOutput>>()
      .mockResolvedValueOnce({
        kind: 'tool_calls',
        calls: [{ id: 'tc_timeout', name: 'test.slow', arguments: { query: 'something' } }],
      })
      .mockResolvedValueOnce({
        kind: 'message',
        content: 'The tool timed out. Let me try another approach.',
      });

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator(['test.slow'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Do something slow' }],
        model,
        tools: [slowTool],
        safety,
        store,
        audit,
        limits: { maxTurnIterations: 10, toolTimeoutSeconds: 0.01, confirmationTimeoutMinutes: 5 },
      }),
    );

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toBe('The tool timed out. Let me try another approach.');
    }

    // Tool timeout result was fed to model
    expect(complete).toHaveBeenCalledTimes(2);
    const secondCallArgs = complete.mock.calls[1][0];
    const toolMessages = secondCallArgs.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toContain('timed out');

    // Trace should contain tool.timeout
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    const content = readFileSync(tracePath, 'utf-8');
    const traceContent = readFileSync(tracePath, 'utf-8');
    expect(traceContent).toContain('tool.timeout');
  });

  // ── Test 7b: Tool error → tool result with error text, continues, writes tool.error trace ──

  it('returns error tool result and writes tool.error trace when tool executor throws', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const errorExecutor = vi.fn().mockRejectedValue(new Error('Permission denied'));
    const errorTool: ToolDefinition = {
      name: 'test.error',
      description: 'A tool that errors',
      category: 'readonly',
      executor: errorExecutor,
    };

    const complete = vi.fn<[Parameters<ChatModel['complete']>[0]], Promise<ModelTurnOutput>>()
      .mockResolvedValueOnce({
        kind: 'tool_calls',
        calls: [{ id: 'tc_error', name: 'test.error', arguments: {} }],
      })
      .mockResolvedValueOnce({
        kind: 'message',
        content: 'The tool failed with permission denied.',
      });

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator(['test.error'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    const result = await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Try the error tool' }],
        model,
        tools: [errorTool],
        safety,
        store,
        audit,
      }),
    );

    expect(result.status).toBe('completed');
    if (result.status === 'completed') {
      expect(result.text).toBe('The tool failed with permission denied.');
    }

    // Error tool result was fed to model
    const secondCallArgs = complete.mock.calls[1][0];
    const toolMessages = secondCallArgs.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0].content).toContain('error');

    // Trace should contain tool.error
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    const content = readFileSync(tracePath, 'utf-8');
    const traceContent = readFileSync(tracePath, 'utf-8');
    expect(traceContent).toContain('tool.error');
  });

  // ── Test 8: Each iteration writes a JSONL trace summary ──────────

  it('writes a JSONL trace summary for each iteration', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const readTool = makeReadTool();

    // First: tool_calls. Second: message.
    const complete = vi.fn<[Parameters<ChatModel['complete']>[0]], Promise<ModelTurnOutput>>()
      .mockResolvedValueOnce({
        kind: 'tool_calls',
        calls: [{ id: 'tc_trace', name: 'test.read', arguments: {} }],
      })
      .mockResolvedValueOnce({
        kind: 'message',
        content: 'All done.',
      });

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator(['test.read'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    await runAgentTurn(
      defaultInput({
        messages: [{ role: 'user', content: 'Trace me' }],
        model,
        tools: [readTool],
        safety,
        store,
        audit,
      }),
    );

    // Check trace file
    const tracePath = join(auditDir, 'logs', 'daemon.log');
    expect(existsSync(tracePath)).toBe(true);

    const content = readFileSync(tracePath, 'utf-8');

    // At minimum: iteration 1, tool.executed, iteration 2, turn_complete
    const lines = content.trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(3);

    // Each line should be valid plain-text trace with required fields
    for (const line of lines) {
      expect(line).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/); // timestamp
      expect(line).toMatch(/\[[\w.]+]/); // eventType in brackets
      expect(line).toContain('agent=test-agent');
      expect(line).toContain('session=session-1');
      expect(line).toContain('trace=trace-1');
    }

    // Should contain turn_summary events (one per iteration)
    const iterationSummaries = lines.filter((l) => l.includes('[turn_summary]'));
    expect(iterationSummaries.length).toBe(2); // Two iterations
  });

  // ── Test: message ordering — assistant(tool_calls) before tool results ──

  it('sends assistant message with tool_calls before tool result messages', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const capturedMessages: Array<{ role: string }> = [];

    const model: ChatModel = {
      complete: vi.fn()
        .mockResolvedValueOnce({
          kind: 'tool_calls',
          calls: [{ id: 'tc-1', name: 'safe_tool', arguments: { x: 1 } }],
          usage: { prompt: 50, completion: 20, total: 70 },
        } satisfies ModelTurnOutput)
        .mockResolvedValueOnce({
          kind: 'message', content: 'done',
          usage: { prompt: 80, completion: 10, total: 90 },
        } satisfies ModelTurnOutput),
      stream: vi.fn(),
    };

    // Spy on the model to capture message order
    const origComplete = model.complete;
    model.complete = (async (input) => {
      capturedMessages.push(...input.messages.map((m) => ({ role: m.role })));
      return origComplete(input);
    }) as ChatModel['complete'];

    const safety = new SafetyEvaluator(['safe_tool'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);
    const executor = vi.fn().mockResolvedValue({ content: 'tool ok' });
    const tools: ToolDefinition[] = [{ name: 'safe_tool', description: 'safe', category: 'readonly', executor }];

    await runAgentTurn(defaultInput({ messages: [{ role: 'user', content: 'Hi' }], model, tools, safety, store, audit }));

    // Verify: the message sent to model includes assistant(tool_calls) before tool result
    const assistantIdx = capturedMessages.findIndex((m) => m.role === 'assistant');
    const toolIdx = capturedMessages.findIndex((m) => m.role === 'tool');
    expect(assistantIdx).toBeGreaterThan(-1);
    expect(toolIdx).toBeGreaterThan(-1);
    expect(assistantIdx).toBeLessThan(toolIdx);
  });

  // ── Test: token usage tracking ─────────────────────────────────

  it('accumulates token usage across iterations and returns it', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);
    const model: ChatModel = {
      complete: vi.fn()
        .mockResolvedValueOnce({
          kind: 'tool_calls',
          calls: [{ id: 'tc-1', name: 'safe_tool', arguments: {} }],
          usage: { prompt: 100, completion: 50, total: 150 },
        } satisfies ModelTurnOutput)
        .mockResolvedValueOnce({
          kind: 'message', content: 'final',
          usage: { prompt: 200, completion: 30, total: 230 },
        } satisfies ModelTurnOutput),
      stream: vi.fn(),
    };
    const safety = new SafetyEvaluator(['safe_tool'], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);
    const executor = vi.fn().mockResolvedValue({ content: 'ok' });
    const tools: ToolDefinition[] = [{ name: 'safe_tool', description: 'safe', category: 'readonly', executor }];

    const result = await runAgentTurn(defaultInput({ messages: [{ role: 'user', content: 'Hi' }], model, tools, safety, store, audit }));

    expect(result.status).toBe('completed');
    expect(result.usage).toEqual({ prompt: 300, completion: 80, total: 380, cached: 0 });
  });

  // ── Test: Non-model error is propagated ──────────────────────────

  it('propagates unexpected errors (not model errors)', async () => {
    const db = freshDb(SQL);
    const store = createInMemoryStore(db);

    const complete = vi.fn().mockRejectedValue(new Error('Unexpected crash'));

    const model: ChatModel = { complete, stream: vi.fn() };
    const safety = new SafetyEvaluator([], []);
    const auditDir = mkdtempSync(join(tmpdir(), 'gangdann-loop-'));
    const audit = new AuditLog(auditDir);

    // Non-ModelTimeoutError, non-ModelCallError → should propagate
    await expect(
      runAgentTurn(
        defaultInput({
          messages: [{ role: 'user', content: 'Hi' }],
          model,
          tools: [],
          safety,
          store,
          audit,
        }),
      ),
    ).rejects.toThrow('Unexpected crash');
  });
});

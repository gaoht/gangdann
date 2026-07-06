import { describe, expect, it, beforeAll, beforeEach, afterEach } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate } from '../../src/common/schema.js';
import { upsertAgent, listMessages } from '../../src/common/database.js';
import { AuditLog } from '../../src/common/audit.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';
import { SessionInbox } from '../../src/runtime/inbox.js';
import { AgentRuntime } from '../../src/runtime/runtime.js';
import type { RuntimeLimits } from '../../src/runtime/runtime.js';
import type { ChannelPort, InboundEnvelope } from '../../src/runtime/channel.js';
import type { ChatModel } from '../../src/model/provider.js';
import type { ModelTurnOutput } from '../../src/agent/protocol.js';
import { ModelCallError } from '../../src/model/provider.js';
import type { AgentMessage } from '../../src/agent/protocol.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import { SafetyEvaluator } from '../../src/tools/safety.js';

// ── Fake model ──────────────────────────────────────────────────

class FakeModel implements ChatModel {
  private response: ModelTurnOutput = { kind: 'message', content: 'Hello from model' };
  private deferred: { promise: Promise<void>; resolve: () => void } | null = null;
  private throwErr: Error | null = null;
  completions: Array<{ messages: AgentMessage[]; tools: unknown[] }> = [];
  private _modelCompletedResolve: (() => void) | null = null;
  private _modelCompletedPromise: Promise<void> | null = null;

  // eslint-disable-next-line @typescript-eslint/require-await
  async *stream(): AsyncIterable<import('../../src/model/provider.js').ModelStreamEvent> {
    // Not used in runtime tests — return empty
  }

  setResponse(r: ModelTurnOutput): void {
    this.response = r;
  }

  /**
   * Cause the next complete() call to defer until resolve() is called.
   * Returns { promise, resolve } so the test can control when the model completes.
   */
  defer(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    this.deferred = { promise, resolve };
    return this.deferred;
  }

  /** Cause the next complete() call to throw the given error. */
  setThrow(err: Error): void {
    this.throwErr = err;
  }

  get callCount(): number {
    return this.completions.length;
  }

  /**
   * Returns a promise that resolves when the next complete() call finishes.
   * The caller can await this to know the worker has progressed past the model call.
   */
  async complete(input: { messages: AgentMessage[]; tools: unknown[] }): Promise<ModelTurnOutput> {
    // Track the call
    this.completions.push({ messages: input.messages, tools: input.tools });

    // Deferred model — wait for test to resolve
    if (this.deferred) {
      await this.deferred.promise;
    }

    // Throw if configured
    if (this.throwErr) {
      throw this.throwErr;
    }

    return this.response;
  }
}

// ── Fake channel ─────────────────────────────────────────────────

class FakeChannel implements ChannelPort {
  private handler: ((msg: InboundEnvelope) => Promise<void>) | null = null;
  sentTexts: Array<{ agentId: string; sessionId: string; text: string; replyToExternalMessageId?: string }> = [];
  sentConfirmations: Array<{ agentId: string; sessionId: string; text: string; replyToExternalMessageId?: string }> = [];
  sentTextChunks: Array<{ agentId: string; sessionId: string; chunk: string; startNewMessage?: boolean }> = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  onInbound(handler: (msg: InboundEnvelope) => Promise<void>): void {
    this.handler = handler;
  }

  async sendText(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    this.sentTexts.push(input);
  }

  async sendConfirmation(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    this.sentConfirmations.push(input);
  }

  async sendProgress(_input: {
    agentId: string;
    sessionId: string;
    text: string;
  }): Promise<void> {
    // Progress is intentionally NOT tracked in sentTexts to avoid
    // interfering with polling-based tests.
  }

  async sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    startNewMessage?: boolean;
    kind?: 'thinking';
  }): Promise<void> {
    this.sentTextChunks.push(input);
  }

  async inject(envelope: InboundEnvelope): Promise<void> {
    await this.handler?.(envelope);
  }
}

// ── Helpers ──────────────────────────────────────────────────────

function makeEnvelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  return {
    agentId: 'agent-1',
    channel: 'feishu_dm',
    externalSessionId: 'ext-session-1',
    externalMessageId: `msg-${randomUUID().slice(0, 8)}`,
    text: 'Hello',
    ...overrides,
  };
}

const defaultLimits: RuntimeLimits = {
  maxTurnIterations: 10,
  toolTimeoutSeconds: 30,
  confirmationTimeoutMinutes: 5,
};

const toolContext: ToolContext = {
  agentId: 'agent-1',
  workspaceRoot: '/tmp/test',
};

/** Wait long enough for a fire-and-forget worker to complete. */
function flushMicrotasks(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10));
}

// ── Test suite ───────────────────────────────────────────────────

describe('AgentRuntime', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;
  let db: Database;
  let auditDir: string;
  let audit: AuditLog;
  let locks: WorkerLocks;
  let model: FakeModel;
  let channel: FakeChannel;
  let runtime: AgentRuntime;
  let tools: ToolDefinition[];
  let safety: SafetyEvaluator;
  let inboxes: Map<string, SessionInbox>;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  beforeEach(() => {
    // Fresh in-memory DB
    db = new SQL.Database();
    migrate(db);
    upsertAgent(db, { agentId: 'agent-1', modelId: 'test-model', workspaceRoot: '/tmp/test' });

    // Temp audit dir
    auditDir = mkdtempSync(join(tmpdir(), 'gangdann-test-audit-'));
    audit = new AuditLog(auditDir);

    locks = new WorkerLocks();
    model = new FakeModel();
    channel = new FakeChannel();
    inboxes = new Map();

    // Simple tools for confirmation tests
    tools = [
      {
        name: 'dangerous_tool',
        description: 'A dangerous tool that needs confirmation',
        category: 'high_risk',
        executor: async () => ({ content: 'executed' }),
      },
    ];

    safety = new SafetyEvaluator(['dangerous_tool'], []); // No approvers = deny by default

    runtime = new AgentRuntime(
      db,
      audit,
      locks,
      model,
      tools,
      safety,
      toolContext,
      defaultLimits,
      inboxes,
    );

    runtime.attachChannel(channel);
  });

  afterEach(() => {
    db.close();
    try { rmSync(auditDir, { recursive: true }); } catch { /* ignore */ }
  });

  // ── Test 1: Inbound persists to messages table ────────────────

  it('persists inbound message to messages table', async () => {
    const env = makeEnvelope({ text: 'Hello, agent!' });

    await channel.inject(env);

    // Resolve the session from DB
    const sessionRows = db.exec(
      "SELECT id FROM sessions WHERE agent_id = 'agent-1' AND channel = 'feishu_dm' AND external_id = 'ext-session-1'",
    );
    const sessionId = sessionRows[0]?.values[0][0] as string;

    const msgs = listMessages(db, 'agent-1', sessionId, 10);
    // At least the user message is persisted; the fire-and-forget worker
    // may also persist an assistant reply by this point.
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    const userMsg = msgs.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    expect(userMsg!.content).toBe('Hello, agent!');
    expect(userMsg!.externalMessageId).toBe(env.externalMessageId);
  });

  // ── Test 2: Inbound writes conversation audit event ───────────

  it('writes conversation audit event for inbound message', async () => {
    const env = makeEnvelope({ text: 'Audit me' });

    await channel.inject(env);

    // Wait for any async work to complete
    await flushMicrotasks();

    // The session ID is needed to read the audit
    const sessionRows = db.exec(
      "SELECT id FROM sessions WHERE agent_id = 'agent-1' AND channel = 'feishu_dm' AND external_id = 'ext-session-1'",
    );
    const sessionId = sessionRows[0]?.values[0][0] as string;

    const conversationEvents = audit.readConversation(sessionId);
    expect(conversationEvents.length).toBeGreaterThanOrEqual(1);

    const receiveEvent = conversationEvents.find((e) => e.eventType === 'message.received');
    expect(receiveEvent).toBeDefined();
    expect(receiveEvent!.agentId).toBe('agent-1');
    expect(receiveEvent!.sessionId).toBe(sessionId);
    expect(receiveEvent!.summary).toContain('Audit me');
  });

  // ── Test 3: No active worker → start one-turn worker ──────────

  it('starts a worker turn when no active worker exists for the session', async () => {
    model.setResponse({ kind: 'message', content: 'Response text' });

    const env = makeEnvelope();
    await channel.inject(env);

    // Worker is fire-and-forget — wait a bit
    await flushMicrotasks();

    // Model should have been called exactly once
    expect(model.callCount).toBe(1);

    // Channel should have the response text
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toBe('Response text');
    expect(channel.sentTexts[0].agentId).toBe('agent-1');
  });

  // ── Test 4: Active worker → enqueue, no concurrent worker ─────

  it('enqueues to inbox and does NOT start a concurrent worker when one is active', async () => {
    // Defer the model so the first worker stays "active"
    const deferred = model.defer();
    model.setResponse({ kind: 'message', content: 'First response' });

    // Inject first message — starts worker
    const env1 = makeEnvelope({ text: 'First' });
    await channel.inject(env1);

    // Model called once for the first worker
    expect(model.callCount).toBe(1);

    // Inject second message while worker is still deferred
    const env2 = makeEnvelope({ text: 'Second' });
    await channel.inject(env2);

    // Model should still have been called only once (no concurrent worker)
    expect(model.callCount).toBe(1);

    // Inbox should have the second message
    const sessionRows = db.exec(
      "SELECT id FROM sessions WHERE agent_id = 'agent-1' AND channel = 'feishu_dm' AND external_id = 'ext-session-1'",
    );
    const sessionId = sessionRows[0]?.values[0][0] as string;
    const inbox = inboxes.get(sessionId);
    expect(inbox?.size()).toBe(1);

    // Resolve the model — first worker completes
    deferred.resolve();
    await flushMicrotasks();

    // First worker should have called sendText
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toBe('First response');

    // Lock is released, but inbox still has the second message (drain
    // only happens at worker start, not end — the second message will
    // be drained when the next worker starts).
    expect(inbox?.size()).toBe(1);

    // Now a new message should start a new worker (lock was released).
    // The new worker will drain the inbox at start.
    await channel.inject(makeEnvelope({ text: 'Third' }));
    await flushMicrotasks();
    expect(model.callCount).toBe(2);
    // Inbox should now be empty (new worker drained it)
    expect(inbox?.size()).toBe(0);
  });

  // ── Test 5: completed → channel.sendText() ────────────────────

  it('calls channel.sendText() when agent turn completes successfully', async () => {
    model.setResponse({ kind: 'message', content: 'All done!' });

    const env = makeEnvelope();
    await channel.inject(env);
    await flushMicrotasks();

    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toBe('All done!');
    expect(channel.sentTexts[0].replyToExternalMessageId).toBe(env.externalMessageId);
  });

  // ── Test 6: waiting_confirmation → channel.sendConfirmation() ─

  it('calls channel.sendConfirmation() when agent turn requires confirmation', async () => {
    // Set up model to return a tool call
    model.setResponse({
      kind: 'tool_calls',
      content: 'I need to run a dangerous tool',
      calls: [{ id: 'call-1', name: 'dangerous_tool', arguments: {} }],
    });

    // Set up safety with approvers so the tool triggers confirmation
    safety = new SafetyEvaluator(['dangerous_tool'], ['approver-1']);

    // Recreate runtime with the new safety config
    db.close();
    db = new SQL.Database();
    migrate(db);
    upsertAgent(db, { agentId: 'agent-1', modelId: 'test-model', workspaceRoot: '/tmp/test' });

    runtime = new AgentRuntime(
      db,
      audit,
      locks,
      model,
      tools,
      safety,
      toolContext,
      defaultLimits,
      inboxes,
    );
    runtime.attachChannel(channel);

    const env = makeEnvelope();
    await channel.inject(env);
    await flushMicrotasks();

    expect(channel.sentConfirmations).toHaveLength(1);
    expect(channel.sentConfirmations[0].text).toContain('dangerous_tool');
    expect(channel.sentConfirmations[0].agentId).toBe('agent-1');
    // Progress goes via sendProgress, not sendText
    expect(channel.sentTexts).toHaveLength(0);
  });

  // ── Test 7: releases lock after worker completes ──────────────

  it('releases lock after worker completes, allowing a new worker to start', async () => {
    model.setResponse({ kind: 'message', content: 'Done' });

    // First message — worker runs and completes
    await channel.inject(makeEnvelope({ text: 'First' }));
    await flushMicrotasks();

    expect(model.callCount).toBe(1);
    expect(channel.sentTexts).toHaveLength(1);

    // Second message — should start a NEW worker because lock was released
    // (use the same runtime instance to prove the lock was released)
    model.setResponse({ kind: 'message', content: 'Done again' });
    await channel.inject(makeEnvelope({ text: 'Second' }));
    await flushMicrotasks();

    expect(model.callCount).toBe(2);   // new worker started
    expect(channel.sentTexts).toHaveLength(2);
  });

  // ── Test 8: releases lock after worker fails ──────────────────

  it('releases lock after worker fails, allowing a new worker to start', async () => {
    // First call throws a ModelCallError, which runAgentTurn catches
    // and returns { status: 'failed' }. The worker sends the error as
    // text and then releases the lock in its finally block.
    model.setThrow(new ModelCallError('API unavailable', { code: 'server_error', status: 500 }));

    await channel.inject(makeEnvelope({ text: 'First' }));
    await flushMicrotasks();

    // Worker failed but ran to completion, releasing the lock
    expect(model.callCount).toBe(1);

    // The failed worker sends the error reason via sendText
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain('Error:');
    expect(channel.sentTexts[0].text).toContain('API unavailable');

    // Second message with a successful model — should start a NEW worker
    // because the lock was released in the finally block
    model = new FakeModel(); // replace model so it won't throw
    model.setResponse({ kind: 'message', content: 'Recovered' });

    // Recreate runtime with the new model but SAME locks to verify release
    runtime = new AgentRuntime(
      db, audit, locks, // same locks — should be free now
      model, tools, safety, toolContext, defaultLimits,
      inboxes,
    );
    channel = new FakeChannel();
    runtime.attachChannel(channel);

    await channel.inject(makeEnvelope({ text: 'Second' }));
    await flushMicrotasks();

    expect(model.callCount).toBe(1);   // new worker ran
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toBe('Recovered');
  });

  // ── Test 9: releases lock after waiting_confirmation ──────────

  it('releases lock after waiting_confirmation, allowing a new worker to start', async () => {
    model.setResponse({
      kind: 'tool_calls',
      content: 'Running tool',
      calls: [{ id: 'call-1', name: 'dangerous_tool', arguments: {} }],
    });
    safety = new SafetyEvaluator(['dangerous_tool'], ['approver-1']);

    db.close();
    db = new SQL.Database();
    migrate(db);
    upsertAgent(db, { agentId: 'agent-1', modelId: 'test-model', workspaceRoot: '/tmp/test' });
    locks = new WorkerLocks();
    inboxes = new Map();

    runtime = new AgentRuntime(
      db, audit, locks, model, tools, safety, toolContext, defaultLimits, inboxes,
    );
    runtime.attachChannel(channel);

    // First message triggers confirmation
    await channel.inject(makeEnvelope({ text: 'First' }));
    await flushMicrotasks();

    expect(channel.sentConfirmations).toHaveLength(1);
    expect(model.callCount).toBe(1);

    // Second message — should start a new worker because the lock was
    // released in the finally block (confirmation does not hold the lock).
    model = new FakeModel();
    model.setResponse({ kind: 'message', content: 'Next turn' });

    runtime = new AgentRuntime(
      db, audit, locks, // same locks — should be free
      model, tools, safety, toolContext, defaultLimits, inboxes,
    );
    channel = new FakeChannel();
    runtime.attachChannel(channel);

    await channel.inject(makeEnvelope({ text: 'Second' }));
    await flushMicrotasks();

    expect(model.callCount).toBe(1);   // new worker ran
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toBe('Next turn');
  });

  // ── Test: system prompt is included as the first message ─────

  it('includes system prompt as the first message when calling model', async () => {
    db = new SQL.Database();
    migrate(db);
    upsertAgent(db, { agentId: 'agent-1', modelId: 'test-model', workspaceRoot: toolContext.workspaceRoot });
    const runtime = new AgentRuntime(db, audit, locks, model, tools, safety, toolContext, defaultLimits, inboxes);
    runtime.attachChannel(channel);

    await channel.inject(makeEnvelope({ text: 'Hello' }));
    await flushMicrotasks();

    expect(model.completions.length).toBeGreaterThan(0);
    const messages = model.completions[0].messages;
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('gangdann');
  });

  // ── Test: token usage is tracked and returned ─────────────────

  it('returns token usage from completed turn', async () => {
    db = new SQL.Database();
    migrate(db);
    upsertAgent(db, { agentId: 'agent-1', modelId: 'test-model', workspaceRoot: toolContext.workspaceRoot });
    const runtime = new AgentRuntime(db, audit, locks, model, tools, safety, toolContext, defaultLimits, inboxes);
    runtime.attachChannel(channel);

    model.setResponse({ kind: 'message', content: 'OK', usage: { prompt: 50, completion: 20, total: 70 } });

    await channel.inject(makeEnvelope({ text: 'Hello' }));
    await flushMicrotasks();

    // Verify token usage was logged
    const logContent = readFileSync(join(auditDir, 'logs', 'daemon.log'), 'utf-8');
    expect(logContent).toContain('[token_usage]');
    expect(logContent).toContain('70 tokens');
  });
});

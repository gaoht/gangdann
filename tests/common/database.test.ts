import { describe, expect, it, beforeAll } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import {
  upsertAgent,
  createOrGetSession,
  appendMessage,
  listMessages,
  createConfirmation,
  resolveConfirmation,
  replaceMemoryChunks,
  searchMemory,
} from '../../src/common/database.js';

describe('database (sql.js state store)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;
  let db: Database;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  function freshDb(): Database {
    const d = new SQL.Database();
    migrate(d);
    return d;
  }

  // ── Schema: required tables exist ────────────────────────

  it('migrate creates agents, sessions, messages, confirmations, memory_chunks tables', () => {
    db = freshDb();

    const tables = db
      .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")[0]
      ?.values.map((r: unknown[]) => r[0] as string) ?? [];

    expect(tables).toContain('agents');
    expect(tables).toContain('sessions');
    expect(tables).toContain('messages');
    expect(tables).toContain('confirmations');
    expect(tables).toContain('memory_chunks');

    // FTS virtual table
    expect(tables).toContain('memory_chunks_fts');
  });

  // ── Schema: forbidden tables ─────────────────────────────

  it('migrate does NOT create turns, workers, settings, tool_calls', () => {
    db = freshDb();

    const tables = db
      .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")[0]
      ?.values.map((r: unknown[]) => r[0] as string) ?? [];

    expect(tables).not.toContain('turns');
    expect(tables).not.toContain('workers');
    expect(tables).not.toContain('settings');
    expect(tables).not.toContain('tool_calls');
  });

  // ── upsertAgent ──────────────────────────────────────────

  it('upsertAgent inserts a new agent', () => {
    db = freshDb();

    upsertAgent(db, {
      agentId: 'a1',
      modelId: 'gpt-4',
      workspaceRoot: '/tmp/a1',
    });

    const rows = db.exec("SELECT agent_id, feishu_app_id, model_id, workspace_root FROM agents WHERE agent_id = 'a1'");
    expect(rows).toHaveLength(1);
    const vals = rows[0].values[0];
    expect(vals[0]).toBe('a1');
    expect(vals[1]).toBeNull();
    expect(vals[2]).toBe('gpt-4');
    expect(vals[3]).toBe('/tmp/a1');
  });

  it('upsertAgent updates an existing agent', () => {
    db = freshDb();

    upsertAgent(db, {
      agentId: 'a1',
      modelId: 'gpt-4',
      workspaceRoot: '/tmp/a1',
    });

    upsertAgent(db, {
      agentId: 'a1',
      feishuAppId: 'feishu-123',
      modelId: 'gpt-4o',
      workspaceRoot: '/tmp/a1-new',
    });

    const rows = db.exec("SELECT agent_id, feishu_app_id, model_id, workspace_root FROM agents WHERE agent_id = 'a1'");
    const vals = rows[0].values[0];
    expect(vals[0]).toBe('a1');
    expect(vals[1]).toBe('feishu-123');
    expect(vals[2]).toBe('gpt-4o');
    expect(vals[3]).toBe('/tmp/a1-new');
  });

  // ── createOrGetSession ───────────────────────────────────

  it('createOrGetSession creates a new session', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });

    const session = createOrGetSession(db, {
      agentId: 'a1',
      channel: 'feishu',
      externalId: 'chat-001',
    });

    expect(session.id).toBeTypeOf('string');
    expect(session.agentId).toBe('a1');
    expect(session.channel).toBe('feishu');
    expect(session.externalId).toBe('chat-001');
  });

  it('createOrGetSession is idempotent for same agent_id + channel + external_id', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });

    const s1 = createOrGetSession(db, {
      agentId: 'a1',
      channel: 'feishu',
      externalId: 'chat-001',
    });

    const s2 = createOrGetSession(db, {
      agentId: 'a1',
      channel: 'feishu',
      externalId: 'chat-001',
    });

    expect(s2.id).toBe(s1.id);
    expect(s2.agentId).toBe(s1.agentId);
    expect(s2.channel).toBe(s1.channel);
    expect(s2.externalId).toBe(s1.externalId);
  });

  it('createOrGetSession creates distinct sessions for different channels', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });

    const s1 = createOrGetSession(db, {
      agentId: 'a1',
      channel: 'feishu',
      externalId: 'chat-001',
    });

    const s2 = createOrGetSession(db, {
      agentId: 'a1',
      channel: 'web',
      externalId: 'chat-001',
    });

    expect(s2.id).not.toBe(s1.id);
  });

  // ── appendMessage + listMessages ─────────────────────────

  it('appendMessage saves and listMessages retrieves messages', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });

    appendMessage(db, {
      agentId: 'a1',
      sessionId: session.id,
      role: 'user',
      content: 'Hello',
    });

    appendMessage(db, {
      agentId: 'a1',
      sessionId: session.id,
      role: 'assistant',
      content: 'Hi there!',
    });

    const msgs = listMessages(db, 'a1', session.id, 10);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toBe('Hello');
    expect(msgs[1].role).toBe('assistant');
    expect(msgs[1].content).toBe('Hi there!');
  });

  it('listMessages respects limit', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });

    for (let i = 0; i < 5; i++) {
      appendMessage(db, {
        agentId: 'a1',
        sessionId: session.id,
        role: 'user',
        content: `msg ${i}`,
      });
    }

    const msgs = listMessages(db, 'a1', session.id, 3);
    expect(msgs).toHaveLength(3);
  });

  it('tool message saves tool_call_id and tool_name', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });

    appendMessage(db, {
      agentId: 'a1',
      sessionId: session.id,
      role: 'tool',
      content: 'result data',
      toolCallId: 'tc_123',
      toolName: 'search',
    });

    const msgs = listMessages(db, 'a1', session.id, 1);
    expect(msgs[0].toolCallId).toBe('tc_123');
    expect(msgs[0].toolName).toBe('search');
  });

  // ── agent_id isolation: messages ─────────────────────────

  it('messages are isolated by agent_id', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    upsertAgent(db, { agentId: 'a2', modelId: 'm2', workspaceRoot: '/tmp/a2' });

    const s1 = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });
    const s2 = createOrGetSession(db, { agentId: 'a2', channel: 'feishu', externalId: 'chat-001' });

    appendMessage(db, { agentId: 'a1', sessionId: s1.id, role: 'user', content: 'a1 msg' });
    appendMessage(db, { agentId: 'a2', sessionId: s2.id, role: 'user', content: 'a2 msg' });

    const a1Msgs = listMessages(db, 'a1', s1.id, 10);
    const a2Msgs = listMessages(db, 'a2', s2.id, 10);

    expect(a1Msgs).toHaveLength(1);
    expect(a1Msgs[0].content).toBe('a1 msg');
    expect(a2Msgs).toHaveLength(1);
    expect(a2Msgs[0].content).toBe('a2 msg');
  });

  // ── createConfirmation ───────────────────────────────────

  it('createConfirmation creates a pending confirmation', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });

    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const conf = createConfirmation(db, {
      agentId: 'a1',
      sessionId: session.id,
      toolCallId: 'tc_123',
      toolName: 'bash',
      parameters: JSON.stringify({ cmd: 'rm -rf /' }),
      message: 'Confirm running rm -rf /?',
      expiresAt,
    });

    expect(conf.id).toBeTypeOf('string');
    expect(conf.agentId).toBe('a1');
    expect(conf.sessionId).toBe(session.id);
    expect(conf.toolCallId).toBe('tc_123');
    expect(conf.toolName).toBe('bash');
    expect(conf.message).toBe('Confirm running rm -rf /?');
    expect(conf.status).toBe('pending');
    expect(conf.expiresAt).toBe(expiresAt);
  });

  // ── resolveConfirmation ──────────────────────────────────

  it('resolveConfirmation updates status to approved', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });

    const conf = createConfirmation(db, {
      agentId: 'a1',
      sessionId: session.id,
      toolCallId: 'tc_123',
      toolName: 'bash',
      parameters: '{}',
      message: 'Run?',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const resolved = resolveConfirmation(db, {
      confirmationId: conf.id,
      status: 'approved',
      approverUserId: 'user-1',
    });

    expect(resolved.id).toBe(conf.id);
    expect(resolved.status).toBe('approved');
    expect(resolved.approverUserId).toBe('user-1');
    expect(resolved.resolvedAt).toBeTypeOf('string');
  });

  // ── confirmation isolation by agent_id ───────────────────

  it('confirmations are isolated by agent_id', () => {
    db = freshDb();

    upsertAgent(db, { agentId: 'a1', modelId: 'm1', workspaceRoot: '/tmp/a1' });
    upsertAgent(db, { agentId: 'a2', modelId: 'm2', workspaceRoot: '/tmp/a2' });

    const s1 = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-001' });
    const s2 = createOrGetSession(db, { agentId: 'a2', channel: 'feishu', externalId: 'chat-001' });

    createConfirmation(db, {
      agentId: 'a1',
      sessionId: s1.id,
      toolCallId: 'tc_1',
      toolName: 'bash',
      parameters: '{}',
      message: 'a1 confirm',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    createConfirmation(db, {
      agentId: 'a2',
      sessionId: s2.id,
      toolCallId: 'tc_2',
      toolName: 'bash',
      parameters: '{}',
      message: 'a2 confirm',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    // resolve a1's confirmation
    const a1Rows = db.exec("SELECT id, message FROM confirmations WHERE agent_id = 'a1'");
    const a2Rows = db.exec("SELECT id, message FROM confirmations WHERE agent_id = 'a2'");

    expect(a1Rows[0].values).toHaveLength(1);
    expect(a1Rows[0].values[0][1]).toBe('a1 confirm');
    expect(a2Rows[0].values).toHaveLength(1);
    expect(a2Rows[0].values[0][1]).toBe('a2 confirm');
  });

  // ── replaceMemoryChunks ──────────────────────────────────

  it('replaceMemoryChunks stores and replaces chunks', () => {
    db = freshDb();

    replaceMemoryChunks(db, 'a1', [
      { chunkId: 'chunk-1', content: 'User prefers dark mode', source: 'chat' },
      { chunkId: 'chunk-2', content: 'Project uses TypeScript', source: 'config' },
    ]);

    const rows = db.exec("SELECT chunk_id, content, source FROM memory_chunks WHERE agent_id = 'a1' ORDER BY chunk_id");
    expect(rows[0].values).toHaveLength(2);
    expect(rows[0].values[0][0]).toBe('chunk-1');
    expect(rows[0].values[0][1]).toBe('User prefers dark mode');
    expect(rows[0].values[1][0]).toBe('chunk-2');

    // Replace
    replaceMemoryChunks(db, 'a1', [
      { chunkId: 'chunk-1', content: 'User prefers light mode', source: 'chat' },
      { chunkId: 'chunk-3', content: 'Deployed on K8s', source: 'config' },
    ]);

    const rows2 = db.exec("SELECT chunk_id, content FROM memory_chunks WHERE agent_id = 'a1' ORDER BY chunk_id");
    expect(rows2[0].values).toHaveLength(2);
    expect(rows2[0].values[0][1]).toBe('User prefers light mode'); // updated
    expect(rows2[0].values[1][0]).toBe('chunk-3'); // new
    // chunk-2 is gone
  });

  // ── FTS searchMemory ─────────────────────────────────────

  it('searchMemory searches via FTS within agent scope', () => {
    db = freshDb();

    replaceMemoryChunks(db, 'a1', [
      { chunkId: 'c1', content: 'User prefers dark mode for coding', source: 'chat' },
      { chunkId: 'c2', content: 'Project uses TypeScript strict mode', source: 'config' },
    ]);

    const results = searchMemory(db, 'a1', 'dark mode', 5);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].chunkId).toBe('c1');
    expect(results[0].content).toContain('dark mode');
  });

  it('searchMemory respects agent_id isolation', () => {
    db = freshDb();

    replaceMemoryChunks(db, 'a1', [
      { chunkId: 'c1', content: 'a1 secret for dark mode', source: 'chat' },
    ]);
    replaceMemoryChunks(db, 'a2', [
      { chunkId: 'c2', content: 'a2 secret for dark mode', source: 'chat' },
    ]);

    const results = searchMemory(db, 'a1', 'dark mode', 5);
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.every((r) => r.agentId === 'a1')).toBe(true);
    expect(results.some((r) => r.chunkId === 'c2')).toBe(false);
  });

  it('searchMemory returns empty array for unmatched query', () => {
    db = freshDb();

    replaceMemoryChunks(db, 'a1', [
      { chunkId: 'c1', content: 'User prefers dark mode', source: 'chat' },
    ]);

    const results = searchMemory(db, 'a1', 'nonexistent query zzz', 5);
    expect(results).toHaveLength(0);
  });

  it('searchMemory respects limit parameter', () => {
    db = freshDb();

    const chunks = [];
    for (let i = 0; i < 10; i++) {
      chunks.push({ chunkId: `c${i}`, content: `memory item ${i}`, source: 'test' });
    }
    replaceMemoryChunks(db, 'a1', chunks);

    const results = searchMemory(db, 'a1', 'memory item', 3);
    expect(results.length).toBeLessThanOrEqual(3);
  });
});

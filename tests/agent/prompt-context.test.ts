import { describe, expect, it, beforeAll } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import {
  upsertAgent,
  createOrGetSession,
  appendMessage,
  replaceMemoryChunks,
} from '../../src/common/database.js';
import { loadMessages, loadMemorySnippets } from '../../src/agent/context.js';
import { buildSystemPrompt } from '../../src/agent/prompt.js';
import type {
  AgentMessage,
  AgentMessageRole,
  ToolCallRequest,
  ModelTurnOutput,
} from '../../src/agent/protocol.js';

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ── Test helpers ────────────────────────────────────────────────

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

function freshDb(): Database {
  const d = new SQL.Database();
  migrate(d);
  return d;
}

function seedAgent(db: Database, agentId: string, modelId = 'm1', workspaceRoot = '/tmp'): void {
  upsertAgent(db, { agentId, modelId, workspaceRoot });
}

function seedMemory(db: Database, agentId: string, chunks: { chunkId: string; content: string; source: string }[]): void {
  replaceMemoryChunks(db, agentId, chunks);
}

// ── Setup ───────────────────────────────────────────────────────

beforeAll(async () => {
  SQL = await initSqlJs();
});

// ── Protocol types ──────────────────────────────────────────────

describe('AgentMessage', () => {
  it('has required role and content fields', () => {
    const msg: AgentMessage = { role: 'user', content: 'hello' };
    expect(msg.role).toBe('user');
    expect(msg.content).toBe('hello');
  });

  it('allows optional name for tool messages', () => {
    const msg: AgentMessage = { role: 'tool', content: 'result', name: 'bash', toolCallId: 'tc_1' };
    expect(msg.name).toBe('bash');
    expect(msg.toolCallId).toBe('tc_1');
  });

  it('role is AgentMessageRole (system | user | assistant | tool)', () => {
    const roles: AgentMessageRole[] = ['system', 'user', 'assistant', 'tool'];
    for (const role of roles) {
      const msg: AgentMessage = { role, content: 'test' };
      expect(msg.role).toBe(role);
    }
  });
});

describe('ToolCallRequest', () => {
  it('has id, name, and arguments fields', () => {
    const req: ToolCallRequest = { id: 'tc_1', name: 'search', arguments: { query: 'test' } };
    expect(req.id).toBe('tc_1');
    expect(req.name).toBe('search');
    expect(req.arguments).toEqual({ query: 'test' });
  });
});

describe('ModelTurnOutput', () => {
  it('discriminates message kind', () => {
    const out: ModelTurnOutput = { kind: 'message', content: 'hello world' };
    expect(out.kind).toBe('message');
    if (out.kind === 'message') {
      expect(out.content).toBe('hello world');
    }
  });

  it('discriminates tool_calls kind with calls array', () => {
    const calls: ToolCallRequest[] = [
      { id: 'tc_1', name: 'bash', arguments: { cmd: 'ls' } },
      { id: 'tc_2', name: 'search', arguments: { query: 'test' } },
    ];
    const out: ModelTurnOutput = { kind: 'tool_calls', calls };
    expect(out.kind).toBe('tool_calls');
    if (out.kind === 'tool_calls') {
      expect(out.calls).toHaveLength(2);
      expect(out.calls[0].name).toBe('bash');
      expect(out.calls[1].name).toBe('search');
    }
  });

  it('tool_calls kind allows optional content field', () => {
    const out: ModelTurnOutput = {
      kind: 'tool_calls',
      content: 'Calling tools...',
      calls: [{ id: 'tc_1', name: 'read', arguments: { path: '/f.txt' } }],
    };
    expect(out.kind).toBe('tool_calls');
    if (out.kind === 'tool_calls') {
      expect(out.content).toBe('Calling tools...');
    }
  });
});

// ── context.ts: loadMessages ────────────────────────────────────

describe('loadMessages', () => {
  it('returns AgentMessage[] for a session', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });

    appendMessage(db, { agentId: 'a1', sessionId: session.id, role: 'user', content: 'Hello' });
    appendMessage(db, { agentId: 'a1', sessionId: session.id, role: 'assistant', content: 'Hi!' });

    const msgs = loadMessages(db, 'a1', session.id, 10);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ role: 'user', content: 'Hello' });
    expect(msgs[1]).toMatchObject({ role: 'assistant', content: 'Hi!' });
  });

  it('maps tool_call_id and tool_name to AgentMessage optional fields', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });

    appendMessage(db, {
      agentId: 'a1',
      sessionId: session.id,
      role: 'tool',
      content: 'file contents',
      toolCallId: 'tc_123',
      toolName: 'file.read',
    });

    const msgs = loadMessages(db, 'a1', session.id, 1);
    expect(msgs[0].toolCallId).toBe('tc_123');
    expect(msgs[0].name).toBe('file.read');
  });

  it('respects agent isolation (does not return other agent messages)', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    seedAgent(db, 'a2');
    const s1 = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });
    const s2 = createOrGetSession(db, { agentId: 'a2', channel: 'feishu', externalId: 'chat-1' });

    appendMessage(db, { agentId: 'a1', sessionId: s1.id, role: 'user', content: 'a1-msg' });
    appendMessage(db, { agentId: 'a2', sessionId: s2.id, role: 'user', content: 'a2-msg' });

    const msgs = loadMessages(db, 'a1', s1.id, 10);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('a1-msg');
  });
});

// ── context.ts: loadMemorySnippets ──────────────────────────────

describe('loadMemorySnippets', () => {
  it('returns memory chunks for an agent', () => {
    const db = freshDb();
    seedMemory(db, 'a1', [
      { chunkId: 'c1', content: 'User prefers dark mode', source: 'chat' },
      { chunkId: 'c2', content: 'Uses TypeScript strict mode', source: 'config' },
    ]);

    const snippets = loadMemorySnippets(db, 'a1', 10);
    expect(snippets).toHaveLength(2);
    expect(snippets.map((s) => s.chunkId).sort()).toEqual(['c1', 'c2']);
  });

  it('does NOT include other agent memory (agent isolation)', () => {
    const db = freshDb();
    seedMemory(db, 'a1', [
      { chunkId: 'c1', content: 'a1 secret', source: 'chat' },
    ]);
    seedMemory(db, 'a2', [
      { chunkId: 'c2', content: 'a2 secret', source: 'chat' },
    ]);

    const snippets = loadMemorySnippets(db, 'a1', 10);
    expect(snippets).toHaveLength(1);
    expect(snippets[0].chunkId).toBe('c1');
    expect(snippets.every((s) => s.agentId === 'a1')).toBe(true);
  });

  it('respects limit parameter', () => {
    const db = freshDb();
    const chunks = [];
    for (let i = 0; i < 5; i++) {
      chunks.push({ chunkId: `c${i}`, content: `memory ${i}`, source: 'test' });
    }
    seedMemory(db, 'a1', chunks);

    const snippets = loadMemorySnippets(db, 'a1', 3);
    expect(snippets.length).toBeLessThanOrEqual(3);
  });

  it('returns empty array when agent has no memory', () => {
    const db = freshDb();
    const snippets = loadMemorySnippets(db, 'no-such-agent', 10);
    expect(snippets).toEqual([]);
  });
});

// ── prompt.ts: buildSystemPrompt ────────────────────────────────

describe('buildSystemPrompt', () => {
  function createTempWorkspace(agentId: string): string {
    const dir = join(tmpdir(), `gangdann-test-${agentId}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeAgentMd(dir: string, content: string): void {
    writeFileSync(join(dir, 'agent.md'), content, 'utf-8');
  }

  it('includes built-in rules', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });
    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('gangdann');
      expect(prompt).toContain('AI agent');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('includes agent.md content when file exists', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });
    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n\nThis agent handles support tickets.');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('Agent a1');
      expect(prompt).toContain('support tickets');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does not crash when agent.md is missing', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });
    const ws = createTempWorkspace('a1');
    // Don't write agent.md

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('gangdann');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('includes recent session messages as context', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });

    appendMessage(db, { agentId: 'a1', sessionId: session.id, role: 'user', content: 'What is the weather?' });
    appendMessage(db, { agentId: 'a1', sessionId: session.id, role: 'assistant', content: 'It is sunny.' });

    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('What is the weather?');
      expect(prompt).toContain('It is sunny.');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('includes memory snippets', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });

    seedMemory(db, 'a1', [
      { chunkId: 'c1', content: 'User prefers concise answers', source: 'chat' },
      { chunkId: 'c2', content: 'Project uses TypeScript', source: 'config' },
    ]);

    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('User prefers concise answers');
      expect(prompt).toContain('Project uses TypeScript');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does NOT include other agent memory', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    seedAgent(db, 'a2');
    const session = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });

    seedMemory(db, 'a1', [
      { chunkId: 'c1', content: 'a1 preferred language: zh-CN', source: 'chat' },
    ]);
    seedMemory(db, 'a2', [
      { chunkId: 'c2', content: 'a2 secret key: xyz', source: 'chat' },
    ]);

    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: session.id });
      expect(prompt).toContain('preferred language');
      expect(prompt).not.toContain('xyz');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('does NOT include other agent messages', () => {
    const db = freshDb();
    seedAgent(db, 'a1');
    seedAgent(db, 'a2');
    const s1 = createOrGetSession(db, { agentId: 'a1', channel: 'feishu', externalId: 'chat-1' });
    const s2 = createOrGetSession(db, { agentId: 'a2', channel: 'feishu', externalId: 'chat-1' });

    appendMessage(db, { agentId: 'a1', sessionId: s1.id, role: 'user', content: 'a1 question' });
    appendMessage(db, { agentId: 'a2', sessionId: s2.id, role: 'user', content: 'a2 secret question' });

    const ws = createTempWorkspace('a1');
    writeAgentMd(ws, '# Agent a1\n');

    try {
      const prompt = buildSystemPrompt({ agentId: 'a1', workspaceRoot: ws, db, sessionId: s1.id });
      expect(prompt).toContain('a1 question');
      expect(prompt).not.toContain('a2 secret question');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

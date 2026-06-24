import { describe, it, expect, beforeAll } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import { upsertAgent } from '../../src/common/database.js';
import type { InboundEnvelope } from '../../src/runtime/channel.js';
import { resolveSessionForInbound } from '../../src/runtime/sessions.js';
import { SessionInbox } from '../../src/runtime/inbox.js';
import { WorkerLocks } from '../../src/runtime/worker-locks.js';

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

beforeAll(async () => {
  SQL = await initSqlJs();
});

function makeEnvelope(
  overrides: Partial<InboundEnvelope> = {},
): InboundEnvelope {
  return {
    agentId: 'agent-1',
    channel: 'local_repl',
    externalSessionId: 'ext-session-1',
    externalMessageId: 'ext-msg-1',
    text: 'hello',
    ...overrides,
  };
}

function setupDb(): Database {
  const db = new SQL.Database();
  migrate(db);
  upsertAgent(db, {
    agentId: 'agent-1',
    modelId: 'gpt-4o',
    workspaceRoot: '/tmp/ws',
  });
  return db;
}

// ── resolveSessionForInbound ─────────────────────────────────

describe('resolveSessionForInbound', () => {
  it('creates a session when none exists', () => {
    const db = setupDb();
    const env = makeEnvelope();
    const session = resolveSessionForInbound(db, env);

    expect(session.agentId).toBe('agent-1');
    expect(session.channel).toBe('local_repl');
    expect(session.externalId).toBe('ext-session-1');
    expect(session.id).toBeTruthy();
    expect(session.createdAt).toBeTruthy();
  });

  it('returns the same session when called again with same keys', () => {
    const db = setupDb();
    const env = makeEnvelope();
    const s1 = resolveSessionForInbound(db, env);
    const s2 = resolveSessionForInbound(db, env);
    expect(s2.id).toBe(s1.id);
  });

  it('creates distinct sessions for different agentId', () => {
    const db = setupDb();
    upsertAgent(db, {
      agentId: 'agent-2',
      modelId: 'gpt-4o',
      workspaceRoot: '/tmp/ws2',
    });
    const s1 = resolveSessionForInbound(
      db,
      makeEnvelope({ agentId: 'agent-1' }),
    );
    const s2 = resolveSessionForInbound(
      db,
      makeEnvelope({ agentId: 'agent-2' }),
    );
    expect(s2.id).not.toBe(s1.id);
  });

  it('creates distinct sessions for different channel', () => {
    const db = setupDb();
    const s1 = resolveSessionForInbound(
      db,
      makeEnvelope({ channel: 'local_repl' }),
    );
    const s2 = resolveSessionForInbound(
      db,
      makeEnvelope({ channel: 'feishu_dm' }),
    );
    expect(s2.id).not.toBe(s1.id);
  });

  it('creates distinct sessions for different externalSessionId', () => {
    const db = setupDb();
    const s1 = resolveSessionForInbound(
      db,
      makeEnvelope({ externalSessionId: 'ext-a' }),
    );
    const s2 = resolveSessionForInbound(
      db,
      makeEnvelope({ externalSessionId: 'ext-b' }),
    );
    expect(s2.id).not.toBe(s1.id);
  });

  it('idempotent: same (agentId, channel, externalSessionId) gives same session', () => {
    const db = setupDb();
    const base = makeEnvelope({ channel: 'feishu_dm', externalSessionId: 'chat-42' });
    const s1 = resolveSessionForInbound(db, base);
    const s2 = resolveSessionForInbound(db, base);
    const s3 = resolveSessionForInbound(
      db,
      makeEnvelope({ channel: 'feishu_dm', externalSessionId: 'chat-42' }),
    );
    expect(s2.id).toBe(s1.id);
    expect(s3.id).toBe(s1.id);
  });
});

// ── SessionInbox ─────────────────────────────────────────────

describe('SessionInbox', () => {
  it('starts empty', () => {
    const inbox = new SessionInbox();
    expect(inbox.size()).toBe(0);
  });

  it('enqueue adds messages and size reflects count', () => {
    const inbox = new SessionInbox();
    inbox.enqueue(makeEnvelope());
    expect(inbox.size()).toBe(1);
    inbox.enqueue(makeEnvelope({ text: 'follow-up' }));
    expect(inbox.size()).toBe(2);
  });

  it('drain returns all queued messages and clears the queue', () => {
    const inbox = new SessionInbox();
    inbox.enqueue(makeEnvelope({ text: 'msg-1' }));
    inbox.enqueue(makeEnvelope({ text: 'msg-2' }));

    const drained = inbox.drain();
    expect(drained).toHaveLength(2);
    expect(drained[0].text).toBe('msg-1');
    expect(drained[1].text).toBe('msg-2');
    expect(inbox.size()).toBe(0);
  });

  it('drain returns empty array when queue is empty', () => {
    const inbox = new SessionInbox();
    expect(inbox.drain()).toEqual([]);
  });

  it('orders messages FIFO', () => {
    const inbox = new SessionInbox();
    const msgs = Array.from({ length: 5 }, (_, i) =>
      makeEnvelope({ text: `msg-${i}` }),
    );
    for (const msg of msgs) inbox.enqueue(msg);

    const drained = inbox.drain();
    expect(drained.map((m) => m.text)).toEqual([
      'msg-0',
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
    ]);
  });
});

// ── WorkerLocks ──────────────────────────────────────────────

describe('WorkerLocks', () => {
  it('acquire returns a handle when no lock exists', () => {
    const locks = new WorkerLocks();
    const handle = locks.acquire('agent-1', 'session-1');
    expect(handle).toBeTruthy();
  });

  it('acquire returns null when lock is already held', () => {
    const locks = new WorkerLocks();
    const h1 = locks.acquire('agent-1', 'session-1');
    expect(h1).toBeTruthy();
    const h2 = locks.acquire('agent-1', 'session-1');
    expect(h2).toBeNull();
  });

  it('release frees the lock so acquire can succeed again', () => {
    const locks = new WorkerLocks();
    const h1 = locks.acquire('agent-1', 'session-1');
    expect(h1).toBeTruthy();
    locks.release(h1!);

    const h2 = locks.acquire('agent-1', 'session-1');
    expect(h2).toBeTruthy();
  });

  it('different sessions do not block each other', () => {
    const locks = new WorkerLocks();
    const h1 = locks.acquire('agent-1', 'session-1');
    const h2 = locks.acquire('agent-1', 'session-2');
    expect(h1).toBeTruthy();
    expect(h2).toBeTruthy();
  });

  it('different agents on same session do not block each other', () => {
    const locks = new WorkerLocks();
    const h1 = locks.acquire('agent-1', 'session-1');
    const h2 = locks.acquire('agent-2', 'session-1');
    expect(h1).toBeTruthy();
    expect(h2).toBeTruthy();
  });

  it('release is idempotent (no error on double release)', () => {
    const locks = new WorkerLocks();
    const h = locks.acquire('agent-1', 'session-1');
    locks.release(h!);
    // Should not throw
    expect(() => locks.release(h!)).not.toThrow();
  });

  it('release with unknown handle does not throw', () => {
    const locks = new WorkerLocks();
    expect(() => locks.release({ agentId: 'x', sessionId: 'y' })).not.toThrow();
  });
});

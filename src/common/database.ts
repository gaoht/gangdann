import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from './schema.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ── Record types ───────────────────────────────────────────

export interface SessionRecord {
  id: string;
  agentId: string;
  channel: string;
  externalId: string;
  createdAt: string;
  updatedAt: string;
}

export interface MessageRecord {
  id: number;
  agentId: string;
  sessionId: string;
  role: string;
  content: string;
  toolCallId: string | null;
  toolName: string | null;
  externalMessageId: string | null;
  createdAt: string;
}

export interface ConfirmationRecord {
  id: string;
  agentId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  parameters: string;
  message: string;
  status: string;
  approverUserId: string | null;
  resolvedAt: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface MemoryChunkInput {
  chunkId: string;
  content: string;
  source: string;
}

export interface MemoryChunkRecord {
  agentId: string;
  chunkId: string;
  content: string;
  source: string;
  createdAt: string;
}

// ── openStateDatabase ──────────────────────────────────────

let _dbPath: string | null = null;
let _db: Database | null = null;

export async function openStateDatabase(path: string): Promise<Database> {
  const SQL = await initSqlJs();
  if (existsSync(path)) {
    try {
      const buffer = readFileSync(path);
      _db = new SQL.Database(new Uint8Array(buffer));
    } catch {
      // 文件损坏，从内存重建
      _db = new SQL.Database();
    }
  } else {
    mkdirSync(dirname(path), { recursive: true });
    _db = new SQL.Database();
  }
  _dbPath = path;
  migrate(_db);
  return _db;
}

export function saveDatabase(): void {
  if (_db && _dbPath) {
    writeFileSync(_dbPath, Buffer.from(_db.export()));
  }
}

export function closeDatabase(): void {
  _db?.close();
  _db = null;
  _dbPath = null;
}

// ── upsertAgent ────────────────────────────────────────────

export function upsertAgent(
  db: Database,
  input: { agentId: string; feishuAppId?: string; modelId: string; workspaceRoot: string },
): void {
  db.run(
    `INSERT INTO agents (agent_id, feishu_app_id, model_id, workspace_root, created_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(agent_id) DO UPDATE SET
       feishu_app_id  = excluded.feishu_app_id,
       model_id       = excluded.model_id,
       workspace_root = excluded.workspace_root,
       updated_at     = datetime('now')`,
    [input.agentId, input.feishuAppId ?? null, input.modelId, input.workspaceRoot],
  );
  saveDatabase();
}

// ── createOrGetSession ─────────────────────────────────────

export function createOrGetSession(
  db: Database,
  input: { agentId: string; channel: string; externalId: string },
): SessionRecord {
  const id = randomUUID();

  db.run(
    `INSERT OR IGNORE INTO sessions (id, agent_id, channel, external_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
    [id, input.agentId, input.channel, input.externalId],
  );
  saveDatabase();

  const stmt = db.prepare(
    `SELECT id, agent_id, channel, external_id, created_at, updated_at
     FROM sessions
     WHERE agent_id = ? AND channel = ? AND external_id = ?`,
  );
  stmt.bind([input.agentId, input.channel, input.externalId]);
  stmt.step();
  const row = stmt.getAsObject();
  stmt.free();

  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    channel: row.channel as string,
    externalId: row.external_id as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

// ── appendMessage ──────────────────────────────────────────

export function appendMessage(
  db: Database,
  input: {
    agentId: string;
    sessionId: string;
    role: string;
    content: string;
    toolCallId?: string;
    toolName?: string;
    externalMessageId?: string;
  },
): MessageRecord {
  db.run(
    `INSERT INTO messages (agent_id, session_id, role, content, tool_call_id, tool_name, external_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    [
      input.agentId,
      input.sessionId,
      input.role,
      input.content,
      input.toolCallId ?? null,
      input.toolName ?? null,
      input.externalMessageId ?? null,
    ],
  );
  saveDatabase();

  const stmt = db.prepare(
    `SELECT id, agent_id, session_id, role, content, tool_call_id, tool_name, external_message_id, created_at
     FROM messages
     WHERE id = last_insert_rowid()`,
  );
  stmt.step();
  const row = stmt.getAsObject();
  stmt.free();

  return rowToMessage(row);
}

// ── listMessages ───────────────────────────────────────────

export function listMessages(
  db: Database,
  agentId: string,
  sessionId: string,
  limit: number,
): MessageRecord[] {
  const stmt = db.prepare(
    `SELECT id, agent_id, session_id, role, content, tool_call_id, tool_name, external_message_id, created_at
     FROM messages
     WHERE agent_id = ? AND session_id = ?
     ORDER BY id ASC
     LIMIT ?`,
  );
  stmt.bind([agentId, sessionId, limit]);

  const results: MessageRecord[] = [];
  while (stmt.step()) {
    results.push(rowToMessage(stmt.getAsObject() as Record<string, unknown>));
  }
  stmt.free();
  return results;
}

// ── createConfirmation ─────────────────────────────────────

export function createConfirmation(
  db: Database,
  input: {
    agentId: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    parameters: string;
    message: string;
    expiresAt: string;
  },
): ConfirmationRecord {
  const id = randomUUID();

  db.run(
    `INSERT INTO confirmations (id, agent_id, session_id, tool_call_id, tool_name, parameters, message, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, datetime('now'))`,
    [
      id,
      input.agentId,
      input.sessionId,
      input.toolCallId,
      input.toolName,
      input.parameters,
      input.message,
      input.expiresAt,
    ],
  );
  saveDatabase();

  const stmt = db.prepare(
    `SELECT id, agent_id, session_id, tool_call_id, tool_name, parameters, message, status, approver_user_id, resolved_at, expires_at, created_at
     FROM confirmations
     WHERE id = ?`,
  );
  stmt.bind([id]);
  stmt.step();
  const row = stmt.getAsObject();
  stmt.free();

  return rowToConfirmation(row);
}

// ── resolveConfirmation ────────────────────────────────────

export function resolveConfirmation(
  db: Database,
  input: {
    confirmationId: string;
    status: 'approved' | 'rejected' | 'expired';
    approverUserId?: string;
  },
): ConfirmationRecord {
  db.run(
    `UPDATE confirmations
     SET status = ?, approver_user_id = ?, resolved_at = datetime('now')
     WHERE id = ?`,
    [input.status, input.approverUserId ?? null, input.confirmationId],
  );
  saveDatabase();

  const stmt = db.prepare(
    `SELECT id, agent_id, session_id, tool_call_id, tool_name, parameters, message, status, approver_user_id, resolved_at, expires_at, created_at
     FROM confirmations
     WHERE id = ?`,
  );
  stmt.bind([input.confirmationId]);
  stmt.step();
  const row = stmt.getAsObject();
  stmt.free();

  return rowToConfirmation(row);
}

// ── replaceMemoryChunks ────────────────────────────────────

export function replaceMemoryChunks(
  db: Database,
  agentId: string,
  chunks: MemoryChunkInput[],
): void {
  // Delete existing chunks for this agent
  db.run('DELETE FROM memory_chunks WHERE agent_id = ?', [agentId]);

  // Insert new chunks
  const now = new Date().toISOString();
  for (const chunk of chunks) {
    db.run(
      `INSERT INTO memory_chunks (agent_id, chunk_id, content, source, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [agentId, chunk.chunkId, chunk.content, chunk.source, now],
    );
  }

  // Rebuild FTS index to stay in sync
  db.exec("INSERT INTO memory_chunks_fts(memory_chunks_fts) VALUES('rebuild')");
  saveDatabase();
}

// ── searchMemory ───────────────────────────────────────────

export function searchMemory(
  db: Database,
  agentId: string,
  query: string,
  limit: number,
): MemoryChunkRecord[] {
  // Escape FTS5 query — wrap each term in double-quotes for exact matching
  const terms = query
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' ');

  if (terms.length === 0) return [];

  const stmt = db.prepare(
    `SELECT mc.agent_id, mc.chunk_id, mc.content, mc.source, mc.created_at
     FROM memory_chunks AS mc
     JOIN memory_chunks_fts ON memory_chunks_fts.rowid = mc.id
     WHERE memory_chunks_fts MATCH ? AND mc.agent_id = ?
     ORDER BY rank
     LIMIT ?`,
  );
  stmt.bind([terms, agentId, limit]);

  const results: MemoryChunkRecord[] = [];
  while (stmt.step()) {
    const row = stmt.getAsObject() as Record<string, unknown>;
    results.push({
      agentId: row.agent_id as string,
      chunkId: row.chunk_id as string,
      content: row.content as string,
      source: row.source as string,
      createdAt: row.created_at as string,
    });
  }
  stmt.free();

  return results;
}

// ── Helpers ────────────────────────────────────────────────

function rowToMessage(row: Record<string, unknown>): MessageRecord {
  return {
    id: row.id as number,
    agentId: row.agent_id as string,
    sessionId: row.session_id as string,
    role: row.role as string,
    content: row.content as string,
    toolCallId: (row.tool_call_id as string) ?? null,
    toolName: (row.tool_name as string) ?? null,
    externalMessageId: (row.external_message_id as string) ?? null,
    createdAt: row.created_at as string,
  };
}

function rowToConfirmation(row: Record<string, unknown>): ConfirmationRecord {
  return {
    id: row.id as string,
    agentId: row.agent_id as string,
    sessionId: row.session_id as string,
    toolCallId: row.tool_call_id as string,
    toolName: row.tool_name as string,
    parameters: row.parameters as string,
    message: row.message as string,
    status: row.status as string,
    approverUserId: (row.approver_user_id as string) ?? null,
    resolvedAt: (row.resolved_at as string) ?? null,
    expiresAt: row.expires_at as string,
    createdAt: row.created_at as string,
  };
}

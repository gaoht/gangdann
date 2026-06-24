import type { Database } from 'sql.js';
import { listMessages } from '../common/database.js';
import type { MessageRecord, MemoryChunkRecord } from '../common/database.js';
import type { AgentMessage, AgentMessageRole } from './protocol.js';

/**
 * Loads recent messages for a session and converts them to AgentMessage format.
 */
export function loadMessages(
  db: Database,
  agentId: string,
  sessionId: string,
  limit: number,
): AgentMessage[] {
  const records = listMessages(db, agentId, sessionId, limit);
  return records.map(toAgentMessage);
}

/**
 * Loads memory snippets for an agent.
 */
export function loadMemorySnippets(
  db: Database,
  agentId: string,
  limit: number,
): MemoryChunkRecord[] {
  const stmt = db.prepare(
    `SELECT agent_id, chunk_id, content, source, created_at
     FROM memory_chunks
     WHERE agent_id = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  );
  stmt.bind([agentId, limit]);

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

// ── Helpers ────────────────────────────────────────────────────

function toAgentMessage(record: MessageRecord): AgentMessage {
  const msg: AgentMessage = {
    role: record.role as AgentMessageRole,
    content: record.content,
  };
  if (record.toolCallId) {
    msg.toolCallId = record.toolCallId;
  }
  if (record.toolName) {
    msg.name = record.toolName;
  }
  return msg;
}

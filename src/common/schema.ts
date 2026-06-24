import type { Database } from 'sql.js';

export function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      agent_id       TEXT PRIMARY KEY,
      feishu_app_id  TEXT,
      model_id       TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id            TEXT PRIMARY KEY,
      agent_id      TEXT NOT NULL REFERENCES agents(agent_id),
      channel       TEXT NOT NULL,
      external_id   TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(agent_id, channel, external_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id            TEXT NOT NULL,
      session_id          TEXT NOT NULL REFERENCES sessions(id),
      role                TEXT NOT NULL,
      content             TEXT NOT NULL,
      tool_call_id        TEXT,
      tool_name           TEXT,
      external_message_id TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS confirmations (
      id               TEXT PRIMARY KEY,
      agent_id         TEXT NOT NULL,
      session_id       TEXT NOT NULL REFERENCES sessions(id),
      tool_call_id     TEXT NOT NULL,
      tool_name        TEXT NOT NULL,
      parameters       TEXT NOT NULL,
      message          TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'pending',
      approver_user_id TEXT,
      resolved_at      TEXT,
      expires_at       TEXT NOT NULL,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS memory_chunks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id   TEXT NOT NULL,
      chunk_id   TEXT NOT NULL UNIQUE,
      content    TEXT NOT NULL,
      source     TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
      content,
      source,
      content='memory_chunks',
      content_rowid='id'
    );
  `);
}

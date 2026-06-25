import type { Database } from 'sql.js';
import type { ConfirmationRecord } from '../common/database.js';
import { createConfirmation, resolveConfirmation } from '../common/database.js';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Creates a pending tool confirmation.
 * Persists the tool call details and waits for an approver to resolve it.
 */
export function requestToolConfirmation(input: {
  db: Database;
  agentId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  requesterUserId?: string;
  expiresAt: string;
}): ConfirmationRecord {
  const argsJson = JSON.stringify(input.args);
  const message = `Confirm execution of tool "${input.toolName}"?`;

  return createConfirmation(input.db, {
    agentId: input.agentId,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    parameters: argsJson,
    message,
    expiresAt: input.expiresAt,
  });
}

/**
 * Resolves a pending tool confirmation.
 *
 * Rules:
 * - Only Agent-configured approverUserIds can approve/reject.
 * - Non-approvers always result in rejection.
 * - Expired confirmations cannot be approved.
 * - Both approve and reject write JSONL trace events.
 */
export function resolveToolConfirmation(input: {
  db: Database;
  confirmationId: string;
  decision: 'approved' | 'rejected';
  resolverUserId: string;
  approverUserIds: string[];
  workspaceRoot?: string;
}): ConfirmationRecord {
  // Fetch the current confirmation to check state
  const stmt = input.db.prepare(
    `SELECT id, agent_id, session_id, tool_call_id, tool_name, parameters, message, status, approver_user_id, resolved_at, expires_at, created_at
     FROM confirmations
     WHERE id = ?`,
  );
  stmt.bind([input.confirmationId]);

  if (!stmt.step()) {
    stmt.free();
    throw new Error(`Confirmation not found: ${input.confirmationId}`);
  }

  const row = stmt.getAsObject();
  stmt.free();

  const sessionId = row.session_id as string;
  const agentId = row.agent_id as string;
  const expiresAt = row.expires_at as string;

  // Determine actual resolution status
  let status: 'approved' | 'rejected' | 'expired';
  let reason: string;

  if (!input.approverUserIds.includes(input.resolverUserId)) {
    // Non-approvers are always rejected
    status = 'rejected';
    reason = `User ${input.resolverUserId} is not an approver. Approvers: ${input.approverUserIds.join(', ')}`;
  } else if (new Date(expiresAt) < new Date()) {
    // Expired confirmations cannot be approved
    status = 'expired';
    reason = `Confirmation expired at ${expiresAt}`;
  } else {
    status = input.decision;
    reason = status === 'approved'
      ? `Approved by ${input.resolverUserId}`
      : `Rejected by ${input.resolverUserId}`;
  }

  // Persist the resolution
  const resolved = resolveConfirmation(input.db, {
    confirmationId: input.confirmationId,
    status,
    approverUserId: input.resolverUserId,
  });

  // Write plain-text trace event
  if (input.workspaceRoot) {
    writeTraceEvent(input.workspaceRoot, {
      ts: new Date().toISOString(),
      eventType: 'confirmation_resolved',
      level: status === 'approved' ? 'info' : 'warn',
      agentId,
      sessionId,
      data: {
        confirmationId: input.confirmationId,
        toolCallId: resolved.toolCallId,
        toolName: resolved.toolName,
        decision: status,
        reason,
        resolverUserId: input.resolverUserId,
      },
    });
  }

  return resolved;
}

function localTs(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function writeTraceEvent(
  workspaceRoot: string,
  event: { ts: string; eventType: string; level?: string; agentId: string; sessionId?: string; data?: Record<string, unknown> },
): void {
  const logDir = join(workspaceRoot, 'logs');
  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true });
  }
  const ts = localTs();
  const level = (event.level ?? 'debug').toUpperCase();
  const parts = [`[${ts}]`, `[${level}]`, `[${event.eventType}]`, `agent=${event.agentId}`];
  if (event.sessionId) parts.push(`session=${event.sessionId}`);
  if (event.data) parts.push(JSON.stringify(event.data));
  appendFileSync(join(logDir, 'daemon.log'), parts.join(' ') + '\n', 'utf-8');
}

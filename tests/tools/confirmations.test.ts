import { describe, expect, it, beforeAll, beforeEach, vi } from 'vitest';
import type { Database } from 'sql.js';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import { upsertAgent, createOrGetSession } from '../../src/common/database.js';
import { requestToolConfirmation, resolveToolConfirmation } from '../../src/tools/confirmations.js';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('confirmations (tool confirmation flow)', () => {
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;
  let traceDir: string;

  beforeAll(async () => {
    SQL = await initSqlJs();
  });

  beforeEach(() => {
    traceDir = mkdtempSync(join(tmpdir(), 'gangdann-confirm-'));
  });

  function freshDb(): Database {
    const d = new SQL.Database();
    migrate(d);
    return d;
  }

  function setupAgentAndSession(db: Database): { agentId: string; sessionId: string } {
    const agentId = 'a1';
    upsertAgent(db, { agentId, modelId: 'gpt-4', workspaceRoot: '/tmp/a1' });
    const session = createOrGetSession(db, { agentId, channel: 'feishu', externalId: 'chat-001' });
    return { agentId, sessionId: session.id };
  }

  // ── requestToolConfirmation ────────────────────────────────

  describe('requestToolConfirmation', () => {
    it('creates a pending confirmation with tool_call_id, tool_name, args_json, and expires_at', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_001',
        toolName: 'bash',
        args: { cmd: 'ls -la', cwd: '/tmp' },
        requesterUserId: 'user-requester',
        expiresAt,
      });

      expect(conf.id).toBeTypeOf('string');
      expect(conf.agentId).toBe(agentId);
      expect(conf.sessionId).toBe(sessionId);
      expect(conf.toolCallId).toBe('tc_001');
      expect(conf.toolName).toBe('bash');
      expect(conf.status).toBe('pending');
      expect(conf.expiresAt).toBe(expiresAt);

      // args should be serialized to JSON string in parameters column
      const params = JSON.parse(conf.parameters);
      expect(params).toEqual({ cmd: 'ls -la', cwd: '/tmp' });
    });

    it('uses empty object args when args is not provided', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_002',
        toolName: 'file.read',
        args: {},
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      expect(JSON.parse(conf.parameters)).toEqual({});
    });
  });

  // ── resolveToolConfirmation ────────────────────────────────

  describe('resolveToolConfirmation', () => {
    it('approves when resolverUserId is in approverUserIds', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_003',
        toolName: 'bash',
        args: { cmd: 'ls' },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      const resolved = resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-approver-1',
        approverUserIds: ['user-approver-1', 'user-approver-2'],
        workspaceRoot: traceDir,
      });

      expect(resolved.id).toBe(conf.id);
      expect(resolved.status).toBe('approved');
      expect(resolved.approverUserId).toBe('user-approver-1');
      expect(resolved.resolvedAt).toBeTypeOf('string');
    });

    it('rejects when resolverUserId is NOT in approverUserIds', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_004',
        toolName: 'bash',
        args: { cmd: 'rm -rf /' },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      const resolved = resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-random',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      // Non-approvers get rejected regardless of their decision
      expect(resolved.status).toBe('rejected');
    });

    it('cannot approve an expired confirmation', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      // Create with an expiration in the past
      const pastExpiry = new Date(Date.now() - 60_000).toISOString();
      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_005',
        toolName: 'bash',
        args: { cmd: 'ls' },
        expiresAt: pastExpiry,
      });

      const resolved = resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-approver-1',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      // Expired confirmations are resolved as expired, not approved
      expect(resolved.status).toBe('expired');
    });

    it('writes JSONL trace event on approve', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_006',
        toolName: 'bash',
        args: { cmd: 'ls' },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-approver-1',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      // Should have written a JSONL trace file
      const tracePath = join(traceDir, 'logs', `session-${sessionId}.jsonl`);
      expect(existsSync(tracePath)).toBe(true);

      const lines = readFileSync(tracePath, 'utf-8').trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(1);

      const event = JSON.parse(lines[lines.length - 1]);
      expect(event.category).toBe('trace');
      expect(event.eventType).toBe('confirmation_resolved');
      expect(event.data.decision).toBe('approved');
      expect(event.data.confirmationId).toBe(conf.id);
    });

    it('writes JSONL trace event on reject', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_007',
        toolName: 'file.write',
        args: { path: '/etc/hosts' },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'rejected',
        resolverUserId: 'user-approver-1',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      const tracePath = join(traceDir, 'logs', `session-${sessionId}.jsonl`);
      expect(existsSync(tracePath)).toBe(true);

      const lines = readFileSync(tracePath, 'utf-8').trim().split('\n');

      const event = JSON.parse(lines[lines.length - 1]);
      expect(event.category).toBe('trace');
      expect(event.eventType).toBe('confirmation_resolved');
      expect(event.data.decision).toBe('rejected');
    });

    it('writes JSONL trace when non-approver attempts to resolve (auto-rejected)', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_008',
        toolName: 'bash',
        args: { cmd: 'ls' },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-random',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      const tracePath = join(traceDir, 'logs', `session-${sessionId}.jsonl`);
      expect(existsSync(tracePath)).toBe(true);

      const lines = readFileSync(tracePath, 'utf-8').trim().split('\n');
      const event = JSON.parse(lines[lines.length - 1]);
      expect(event.eventType).toBe('confirmation_resolved');
      expect(event.data.decision).toBe('rejected');
      expect(event.data.reason).toContain('not an approver');
    });

    it('writes JSONL trace when resolving an expired confirmation', () => {
      const db = freshDb();
      const { agentId, sessionId } = setupAgentAndSession(db);

      const conf = requestToolConfirmation({
        db,
        agentId,
        sessionId,
        toolCallId: 'tc_009',
        toolName: 'bash',
        args: { cmd: 'ls' },
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });

      resolveToolConfirmation({
        db,
        confirmationId: conf.id,
        decision: 'approved',
        resolverUserId: 'user-approver-1',
        approverUserIds: ['user-approver-1'],
        workspaceRoot: traceDir,
      });

      const tracePath = join(traceDir, 'logs', `session-${sessionId}.jsonl`);
      expect(existsSync(tracePath)).toBe(true);

      const lines = readFileSync(tracePath, 'utf-8').trim().split('\n');
      const event = JSON.parse(lines[lines.length - 1]);
      expect(event.eventType).toBe('confirmation_resolved');
      expect(event.data.decision).toBe('expired');
    });
  });
});

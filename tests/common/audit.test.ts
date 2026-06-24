import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/common/audit.js';

describe('audit log', () => {
  it('writes jsonl to <workspace>/logs/session-<sessionId>.jsonl', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'conversation',
      eventType: 'message.received',
      agentId: 'main',
      sessionId: 'sess-1',
      summary: '用户发送消息',
    });
    const filePath = join(root, 'logs', 'session-sess-1.jsonl');
    expect(existsSync(filePath)).toBe(true);
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines.length).toBe(1);
    const event = JSON.parse(lines[0]);
    expect(event.category).toBe('conversation');
    expect(event.eventType).toBe('message.received');
  });

  it('readConversation() returns only conversation events', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'conversation',
      eventType: 'msg1',
      agentId: 'main',
      sessionId: 'sess-2',
      summary: 'conv event',
    });
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'tool.call',
      agentId: 'main',
      sessionId: 'sess-2',
      summary: 'trace event',
    });
    audit.append({
      ts: new Date().toISOString(),
      category: 'conversation',
      eventType: 'msg2',
      agentId: 'main',
      sessionId: 'sess-2',
      summary: 'conv event 2',
    });
    const conv = audit.readConversation('sess-2');
    expect(conv.length).toBe(2);
    expect(conv.every((e) => e.category === 'conversation')).toBe(true);
  });

  it('readTrace() returns all events (conversation + trace)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'conversation',
      eventType: 'msg',
      agentId: 'main',
      sessionId: 'sess-3',
      summary: 'conv event',
    });
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'tool.call',
      agentId: 'main',
      sessionId: 'sess-3',
      summary: 'trace event',
    });
    const trace = audit.readTrace('sess-3');
    expect(trace.length).toBe(2);
    expect(trace.map((e) => e.category).sort()).toEqual(['conversation', 'trace']);
  });

  it('supports traceId and parentTraceId for worker/subagent correlation', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'agent.run.start',
      agentId: 'main',
      sessionId: 'sess-4',
      traceId: 'trace-1',
      summary: '主 agent 启动',
    });
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'subagent.start',
      agentId: 'worker-1',
      sessionId: 'sess-4',
      traceId: 'trace-2',
      parentTraceId: 'trace-1',
      summary: '子 agent 启动',
    });
    const events = audit.readTrace('sess-4');
    expect(events.length).toBe(2);
    expect(events[0].traceId).toBe('trace-1');
    expect(events[1].parentTraceId).toBe('trace-1');
    expect(events[1].traceId).toBe('trace-2');
  });

  it('redacts API key from data', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'api.call',
      agentId: 'main',
      sessionId: 'sess-5',
      summary: 'API 调用',
      data: { apiKey: 'sk-secret-123', safeField: 'visible' },
    });
    const filePath = join(root, 'logs', 'session-sess-5.jsonl');
    const content = readFileSync(filePath, 'utf-8');
    expect(content).not.toContain('sk-secret-123');
    expect(content).toContain('[REDACTED]');
    expect(content).toContain('visible');
  });

  it('redacts feishu app secret from data', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'feishu.call',
      agentId: 'main',
      sessionId: 'sess-6',
      summary: '飞书调用',
      data: { appSecret: 'feishu-secret-abc', safeField: 'visible' },
    });
    const filePath = join(root, 'logs', 'session-sess-6.jsonl');
    const content = readFileSync(filePath, 'utf-8');
    expect(content).not.toContain('feishu-secret-abc');
    expect(content).toContain('[REDACTED]');
  });

  it('redacts full Authorization header', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'http.call',
      agentId: 'main',
      sessionId: 'sess-7',
      summary: 'HTTP 调用',
      data: { headers: { Authorization: 'Bearer sk-token-secret', 'Content-Type': 'application/json' } },
    });
    const filePath = join(root, 'logs', 'session-sess-7.jsonl');
    const content = readFileSync(filePath, 'utf-8');
    expect(content).not.toContain('sk-token-secret');
    expect(content).toContain('[REDACTED]');
  });

  it('redacts lowercase authorization header', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({
      ts: new Date().toISOString(),
      category: 'trace',
      eventType: 'http.call',
      agentId: 'main',
      sessionId: 'sess-8',
      summary: 'HTTP 调用',
      data: { headers: { authorization: 'Bearer sk-lowercase-secret', 'Content-Type': 'application/json' } },
    });
    const filePath = join(root, 'logs', 'session-sess-8.jsonl');
    const content = readFileSync(filePath, 'utf-8');
    expect(content).not.toContain('sk-lowercase-secret');
    expect(content).toContain('[REDACTED]');
  });

  it('returns empty array for non-existent session', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    expect(audit.readConversation('nonexistent')).toEqual([]);
    expect(audit.readTrace('nonexistent')).toEqual([]);
  });
});

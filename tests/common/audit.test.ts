import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/common/audit.js';

describe('audit log', () => {
  it('writes conversation events to sessions/<sessionId>.jsonl', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'conversation', eventType: 'message.received', agentId: 'main', sessionId: 'sess-1', summary: '用户发送消息' });
    const filePath = join(root, 'sessions', 'sess-1.jsonl');
    expect(existsSync(filePath)).toBe(true);
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines.length).toBe(1);
  });

  it('writes trace events to logs/daemon.log as plain text', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'tool.call', agentId: 'main', sessionId: 'sess-2', summary: 'trace event' });
    const content = readFileSync(join(root, 'logs', 'daemon.log'), 'utf-8');
    expect(content).toContain('[tool.call]');
    expect(content).toContain('agent=main');
    expect(content).toContain('session=sess-2');
    expect(content).toContain('trace event');
  });

  it('readConversation() returns only conversation events from sessions dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'conversation', eventType: 'msg1', agentId: 'main', sessionId: 'sess-3', summary: 'conv event' });
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'tool.call', agentId: 'main', sessionId: 'sess-3', summary: 'trace event' });
    audit.append({ ts: new Date().toISOString(), category: 'conversation', eventType: 'msg2', agentId: 'main', sessionId: 'sess-3', summary: 'conv event 2' });
    const conv = audit.readConversation('sess-3');
    expect(conv.length).toBe(2);
    expect(conv.every((e) => e.category === 'conversation')).toBe(true);
  });

  it('trace log is plain text readable with grep', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'turn.start', agentId: 'main', sessionId: 'sess-4', traceId: 'abc12345', summary: 'iteration=1' });
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'turn.end', agentId: 'main', sessionId: 'sess-5', summary: 'completed' });
    const content = readFileSync(join(root, 'logs', 'daemon.log'), 'utf-8');
    expect(content).toContain('[turn.start]');
    expect(content).toContain('trace=abc12345');
    expect(content).toContain('[turn.end]');
  });

  it('redacts API key from trace data', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'api.call', agentId: 'main', sessionId: 'sess-6', summary: 'call', data: { apiKey: 'sk-secret-123', safeField: 'visible' } });
    const content = readFileSync(join(root, 'logs', 'daemon.log'), 'utf-8');
    expect(content).not.toContain('sk-secret-123');
    expect(content).toContain('visible');
  });

  it('redacts feishu app secret from trace data', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'feishu.call', agentId: 'main', sessionId: 'sess-7', summary: 'call', data: { appSecret: 'feishu-secret-abc', safeField: 'visible' } });
    const content = readFileSync(join(root, 'logs', 'daemon.log'), 'utf-8');
    expect(content).not.toContain('feishu-secret-abc');
    expect(content).toContain('visible');
  });

  it('redacts Authorization header from trace data', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    const audit = new AuditLog(root);
    audit.append({ ts: new Date().toISOString(), category: 'trace', eventType: 'http.call', agentId: 'main', sessionId: 'sess-8', summary: 'call', data: { headers: { Authorization: 'Bearer sk-secret' } } });
    const content = readFileSync(join(root, 'logs', 'daemon.log'), 'utf-8');
    expect(content).not.toContain('sk-secret');
  });

  it('readConversation returns empty for non-existent session', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-audit-'));
    expect(new AuditLog(root).readConversation('nonexistent')).toEqual([]);
  });
});

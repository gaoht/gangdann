import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type AuditCategory = 'conversation' | 'trace';

export interface AuditEvent {
  ts: string;
  category: AuditCategory;
  eventType: string;
  agentId: string;
  sessionId?: string;
  traceId?: string;
  parentTraceId?: string;
  summary: string;
  data?: Record<string, unknown>;
}

/** Keys that may carry secrets and must be redacted. */
const SENSITIVE_KEY = /^(api[_-]?key|apikey|app[_-]?secret|appsecret)$/i;

/** Full Authorization / authorization header values containing Bearer tokens. */
const BEARER_VALUE = /^Bearer\s+\S.*$/i;

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (BEARER_VALUE.test(value)) {
      return 'Bearer [REDACTED]';
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(val);
      }
    }
    return out;
  }
  return value;
}

export class AuditLog {
  private readonly logDir: string;

  constructor(workspaceRoot: string) {
    this.logDir = join(workspaceRoot, 'logs');
    mkdirSync(this.logDir, { recursive: true });
  }

  /** Appends a redacted JSONL line to the session log file. */
  append(event: AuditEvent): void {
    const sessionId = event.sessionId ?? 'default';
    const filePath = join(this.logDir, `session-${sessionId}.jsonl`);

    const redacted: AuditEvent = {
      ...event,
      data: event.data ? (redactValue(event.data) as Record<string, unknown>) : undefined,
    };

    appendFileSync(filePath, JSON.stringify(redacted) + '\n', 'utf-8');
  }

  /** Returns only conversation-category events for the given session. */
  readConversation(sessionId: string): AuditEvent[] {
    return this.readAll(sessionId).filter((e) => e.category === 'conversation');
  }

  /** Returns all events (conversation + trace) for the given session. */
  readTrace(sessionId: string): AuditEvent[] {
    return this.readAll(sessionId);
  }

  private readAll(sessionId: string): AuditEvent[] {
    const filePath = join(this.logDir, `session-${sessionId}.jsonl`);
    if (!existsSync(filePath)) {
      return [];
    }
    const raw = readFileSync(filePath, 'utf-8').trim();
    if (raw.length === 0) {
      return [];
    }
    return raw.split('\n').map((line) => JSON.parse(line) as AuditEvent);
  }
}

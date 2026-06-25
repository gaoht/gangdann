import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function localTs(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export type AuditCategory = 'conversation' | 'trace';
export type AuditLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AuditEvent {
  ts: string;
  category: AuditCategory;
  level?: AuditLevel;
  eventType: string;
  agentId: string;
  sessionId?: string;
  traceId?: string;
  parentTraceId?: string;
  summary: string;
  data?: Record<string, unknown>;
}

const LEVEL_LABEL: Record<AuditLevel, string> = {
  debug: 'DEBUG',
  info:  'INFO',
  warn:  'WARN',
  error: 'ERROR',
};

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
  private readonly sessionDir: string;
  private readonly logDir: string;

  constructor(workspaceRoot: string) {
    this.sessionDir = join(workspaceRoot, 'sessions');
    this.logDir = join(workspaceRoot, 'logs');
    mkdirSync(this.sessionDir, { recursive: true });
    mkdirSync(this.logDir, { recursive: true });
  }

  /** Appends conversation events as JSONL to sessions/<id>.jsonl,
   *  trace events as leveled plain text to logs/daemon.log. */
  append(event: AuditEvent): void {
    if (event.category === 'conversation') {
      const redacted: AuditEvent = {
        ...event,
        ts: localTs(),
        data: event.data ? (redactValue(event.data) as Record<string, unknown>) : undefined,
      };
      const sessionId = event.sessionId ?? 'default';
      appendFileSync(join(this.sessionDir, `${sessionId}.jsonl`), JSON.stringify(redacted) + '\n', 'utf-8');
    } else {
      const ts = localTs();
      const level = LEVEL_LABEL[event.level ?? 'debug'];
      const parts = [`[${ts}]`, `[${level}]`, `[${event.eventType}]`, `agent=${event.agentId}`];
      if (event.sessionId) parts.push(`session=${event.sessionId}`);
      if (event.traceId) parts.push(`trace=${event.traceId.slice(0, 8)}`);
      if (event.parentTraceId) parts.push(`parent=${event.parentTraceId.slice(0, 8)}`);
      parts.push(event.summary);
      if (event.data) parts.push(JSON.stringify(redactValue(event.data as Record<string, unknown>)));
      appendFileSync(join(this.logDir, 'daemon.log'), parts.join(' ') + '\n', 'utf-8');
    }
  }

  /** 返回 sessions/<id>.jsonl 中的会话对话事件。 */
  readConversation(sessionId: string): AuditEvent[] {
    const filePath = join(this.sessionDir, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) return [];
    return readLines(filePath);
  }

  getSessionDir(): string { return this.sessionDir; }
  getLogDir(): string { return this.logDir; }
}

function readLines(filePath: string): AuditEvent[] {
  const raw = readFileSync(filePath, 'utf-8').trim();
  if (raw.length === 0) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as AuditEvent);
}

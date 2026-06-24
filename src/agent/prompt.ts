import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'sql.js';
import { loadMessages, loadMemorySnippets } from './context.js';

// ── Constants ──────────────────────────────────────────────────

const BUILT_IN_RULES = [
  '# System',
  '',
  'You are an AI agent running in the gangdann multi-agent runtime.',
  'You have access to tools to interact with the system — use them as needed.',
  'Always respond in a helpful, accurate, and concise manner.',
  '',
].join('\n');

// ── Public API ─────────────────────────────────────────────────

export interface BuildSystemPromptInput {
  agentId: string;
  workspaceRoot: string;
  db: Database;
  sessionId: string;
  messageLimit?: number;
  memoryLimit?: number;
}

/**
 * Builds the full system prompt combining:
 * 1. Built-in rules
 * 2. Agent identity from agent.md (if present)
 * 3. Long-term memory snippets
 * 4. Recent session messages as context
 */
export function buildSystemPrompt(input: BuildSystemPromptInput): string {
  const parts: string[] = [];

  // 1. Built-in rules
  parts.push(BUILT_IN_RULES);

  // 2. Agent identity from agent.md
  const agentMdPath = join(input.workspaceRoot, 'agent.md');
  try {
    const agentMd = readFileSync(agentMdPath, 'utf-8');
    parts.push('# Agent Identity');
    parts.push('');
    parts.push(agentMd.trimEnd());
    parts.push('');
  } catch {
    // agent.md not found — skip identity section
  }

  // 3. Memory snippets
  const memories = loadMemorySnippets(input.db, input.agentId, input.memoryLimit ?? 10);
  if (memories.length > 0) {
    parts.push('# Memory');
    parts.push('');
    parts.push('Relevant long-term memory:');
    for (const m of memories) {
      parts.push(`- [${m.source}] ${m.content}`);
    }
    parts.push('');
  }

  // 4. Session context (recent messages)
  const messages = loadMessages(input.db, input.agentId, input.sessionId, input.messageLimit ?? 20);
  if (messages.length > 0) {
    parts.push('# Session Context');
    parts.push('');
    for (const msg of messages) {
      const label = msg.name ? `${msg.role} (${msg.name})` : msg.role;
      parts.push(`${label}: ${msg.content}`);
    }
    parts.push('');
  }

  return parts.join('\n').trimEnd() + '\n';
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'sql.js';
import { loadMemorySnippets } from './context.js';
import { discoverSkills, formatSkillListing } from './skills.js';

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

  // 0. Current date context — model training cutoff may predate today
  const today = new Date();
  const dateStr = today.toISOString().slice(0, 10); // YYYY-MM-DD
  parts.push(`<system-reminder>\nToday's date is ${dateStr}. When searching for current information or recent events, use this year.\n</system-reminder>\n`);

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

  // 3. Skills listing (only names + descriptions, full content loaded by Skill tool)
  const skillsDir = join(input.workspaceRoot, 'skills');
  const skills = discoverSkills(skillsDir);
  if (skills.length > 0) {
    parts.push(formatSkillListing(skills));
    parts.push('');
  }

  // 4. Memory snippets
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

  return parts.join('\n').trimEnd() + '\n';
}

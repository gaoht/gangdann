import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** Parsed skill from workspace/skills/<name>/SKILL.md */
export interface SkillEntry {
  name: string;
  description: string;
  /** Full SKILL.md content (loaded only on invoke, not injected into system prompt) */
  content?: string;
}

/**
 * Discover available skills under workspace/skills/.
 * Each skill is a subdirectory containing SKILL.md.
 */
export function discoverSkills(skillsDir: string): SkillEntry[] {
  if (!existsSync(skillsDir)) return [];

  try {
    return readdirSync(skillsDir)
      .filter(d => {
        const full = join(skillsDir, d);
        return statSync(full).isDirectory() && existsSync(join(full, 'SKILL.md'));
      })
      .map(name => {
        const mdPath = join(skillsDir, name, 'SKILL.md');
        const raw = readFileSync(mdPath, 'utf-8');
        const desc = extractDescription(raw);
        return { name, description: desc || '(无描述)' };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/** Load full SKILL.md content for invocation. */
export function loadSkillContent(skillsDir: string, skillName: string): string | null {
  const mdPath = join(skillsDir, skillName, 'SKILL.md');
  if (!existsSync(mdPath)) return null;
  return readFileSync(mdPath, 'utf-8');
}

/** Format the skill listing for system prompt. */
export function formatSkillListing(skills: SkillEntry[]): string {
  if (skills.length === 0) return '';
  const lines = ['# Available Skills', ''];
  for (const s of skills) {
    lines.push(`- **${s.name}**: ${s.description}`);
  }
  lines.push('');
  lines.push('When a skill matches the user\'s request, invoke the `Skill` tool with the skill name BEFORE generating any other response.\n');
  return lines.join('\n');
}

// ── Helpers ──────────────────────────────────────────────────────────

/** Max chars for auto-extracted descriptions (not frontmatter). Claude Code uses 250. */
const MAX_DESC_LENGTH = 250;

function extractDescription(markdown: string): string {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const descMatch = fm.match(/^description:\s*(.+)$/m);
    if (descMatch) {
      const captured = descMatch[1].trim();
      // YAML block scalar indicators (|, |-, >, >-) — extract indented block
      if (/^\|[\-+]?$|^>[\-+]?$/.test(captured)) {
        const block = extractYamlBlock(fm, 'description:');
        if (block) return block;
      }
      // Frontmatter description is author-curated — no truncation
      return captured;
    }
    const content = fmMatch[2].trimStart();
    return extractFirstNonHeading(content);
  }
  return extractFirstNonHeading(markdown);
}

/** Pull the indented content that follows a YAML block-scalar key. */
function extractYamlBlock(fm: string, key: string): string | null {
  const lines = fm.split(/\r?\n/);
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(key)) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return null;
  const block: string[] = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const s = lines[i];
    if (s.startsWith('  ') || s.startsWith('\t')) {
      block.push(s.trimStart());
    } else if (s.trim() === '' && block.length > 0) {
      block.push('');
    } else {
      break;
    }
  }
  return block.join(' ').replace(/\s+/g, ' ').trim();
}

function extractFirstNonHeading(text: string): string {
  const lines = text.split('\n');
  const descLines: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t || t.startsWith('#')) {
      if (descLines.length) break;
      continue;
    }
    descLines.push(t);
    const cur = descLines.join(' ');
    if (cur.length > MAX_DESC_LENGTH) {
      return cur.slice(0, MAX_DESC_LENGTH - 1) + '…';
    }
  }
  return descLines.join(' ') || '(无描述)';
}

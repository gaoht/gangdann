import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'sql.js';
import { replaceMemoryChunks, searchMemory } from '../common/database.js';
import type { ToolDefinition } from './tools.js';

// ── Types ─────────────────────────────────────────────────────────

export interface MemoryChunk {
  chunkId: string;
  content: string;
  source: string;
}

// ── Helpers ───────────────────────────────────────────────────────

/** Simple slug: lowercase, replace non-alphanum with dash, collapse, trim. */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

// ── parseMemoryMarkdown ───────────────────────────────────────────

/**
 * Splits markdown text into chunks by heading boundaries.
 *
 * - Content before the first heading becomes a "preamble" chunk.
 * - Each `#`..`######` heading and its body becomes a chunk.
 * - Empty / whitespace-only input returns an empty array.
 * - Chunk IDs are deterministic slugs derived from heading text
 *   (disambiguated with a suffix for duplicate headings).
 */
export function parseMemoryMarkdown(md: string): MemoryChunk[] {
  const trimmed = md.trim();
  if (!trimmed) return [];

  // Locate all headings
  const headingRegex = /^(#{1,6})\s+(.+)$/gm;
  interface HeadingPos {
    index: number;
    level: number;
    text: string;
  }
  const headings: HeadingPos[] = [];
  let m: RegExpExecArray | null;
  headingRegex.lastIndex = 0;
  while ((m = headingRegex.exec(trimmed)) !== null) {
    headings.push({ index: m.index, level: m[1].length, text: m[2].trim() });
  }

  if (headings.length === 0) {
    return [
      {
        chunkId: 'preamble',
        content: trimmed,
        source: 'memory.md',
      },
    ];
  }

  const chunks: MemoryChunk[] = [];

  // Preamble before first heading
  if (headings[0].index > 0) {
    const preamble = trimmed.slice(0, headings[0].index).trim();
    if (preamble) {
      chunks.push({ chunkId: 'preamble', content: preamble, source: 'memory.md' });
    }
  }

  for (let i = 0; i < headings.length; i++) {
    const start = headings[i].index;
    const end = i + 1 < headings.length ? headings[i + 1].index : trimmed.length;
    const content = trimmed.slice(start, end).trim();
    const slug = slugify(headings[i].text) || `section-${i}`;

    // Deduplicate chunkIds for repeated headings
    let chunkId = slug;
    let dup = 1;
    while (chunks.some((c) => c.chunkId === chunkId)) {
      chunkId = `${slug}-${dup}`;
      dup++;
    }

    const source = `memory.md#${slug}`;

    chunks.push({ chunkId, content, source });
  }

  return chunks;
}

// ── reindexMemory ─────────────────────────────────────────────────

/**
 * Reads a markdown file from disk, parses it into MemoryChunks, and
 * replaces the SQLite FTS index for the given agent.
 *
 * Returns the number of chunks indexed (0 if the file is missing or empty).
 *
 * `memory.md` remains the SOURCE OF TRUTH; SQLite is the index cache.
 */
export function reindexMemory(
  db: Database,
  agentId: string,
  memoryFile: string,
): number {
  let md: string;
  try {
    md = readFileSync(memoryFile, 'utf-8');
  } catch {
    return 0;
  }

  if (!md.trim()) return 0;

  const chunks = parseMemoryMarkdown(md);
  replaceMemoryChunks(db, agentId, chunks);
  return chunks.length;
}

// ── Tool factories ────────────────────────────────────────────────

const MEMORY_SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Search query to find relevant memory chunks',
    },
    limit: {
      type: 'number',
      description: 'Maximum number of results to return (default 5)',
    },
  },
  required: ['query'],
};

const MEMORY_WRITE_PARAMS = {
  type: 'object',
  properties: {
    content: {
      type: 'string',
      description:
        'Memory entry to append. Prefer starting with a markdown heading (e.g. ## Topic).',
    },
  },
  required: ['content'],
};

const MEMORY_REINDEX_PARAMS = {
  type: 'object',
  properties: {},
  required: [],
};

/**
 * Creates a tool that searches the agent's long-term memory via the
 * SQLite FTS index. Results are scoped to the invoking agent only.
 */
export function createMemorySearchTool(db: Database): ToolDefinition {
  return {
    name: 'memory.search',
    description:
      'Search the agent\'s long-term memory for information relevant to the current task.',
    category: 'readonly',
    parameters: MEMORY_SEARCH_PARAMS,
    executor: async (args, ctx) => {
      if (typeof args.query !== 'string' || args.query.trim().length === 0) {
        return { content: 'Error: Missing required parameter: query' };
      }

      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 5;
      const results = searchMemory(db, ctx.agentId, args.query, limit);

      if (results.length === 0) {
        return { content: 'No results found in memory.' };
      }

      const lines = results.map(
        (r) => `[${r.chunkId}] (${r.source})\n${r.content}`,
      );
      return { content: lines.join('\n\n---\n\n') };
    },
  };
}

/**
 * Creates a tool that appends a new entry to `memory.md` and
 * immediately reindexes. `memory.md` is at the workspace root.
 */
export function createMemoryWriteTool(
  db: Database,
  workspaceRoot: string,
): ToolDefinition {
  const memoryPath = join(workspaceRoot, 'memory.md');

  return {
    name: 'memory.write',
    description:
      'Append a new entry to long-term memory. The memory file lives at the workspace root as memory.md.',
    category: 'write',
    parameters: MEMORY_WRITE_PARAMS,
    executor: async (args, ctx) => {
      if (typeof args.content !== 'string' || args.content.trim().length === 0) {
        return { content: 'Error: Missing required parameter: content' };
      }

      // Ensure the file starts on a new line when appending
      let prefix = '\n\n';
      if (!existsSync(memoryPath)) {
        prefix = '';
      }

      appendFileSync(memoryPath, `${prefix}${args.content}`, 'utf-8');

      // Reindex to keep the FTS cache in sync with source of truth
      const count = reindexMemory(db, ctx.agentId, memoryPath);
      return {
        content: `Memory updated and reindexed (${count} total chunks).`,
      };
    },
  };
}

/**
 * Creates a tool that rebuilds the memory FTS index from `memory.md`.
 * It never modifies the source file — only the SQLite index.
 */
export function createMemoryReindexTool(
  db: Database,
  workspaceRoot: string,
): ToolDefinition {
  const memoryPath = join(workspaceRoot, 'memory.md');

  return {
    name: 'memory.reindex',
    description:
      'Rebuild the memory search index from memory.md. Does not modify the source file.',
    category: 'readonly',
    parameters: MEMORY_REINDEX_PARAMS,
    executor: async (_args, ctx) => {
      if (!existsSync(memoryPath)) {
        return { content: 'No memory.md found. Nothing to reindex.' };
      }

      const count = reindexMemory(db, ctx.agentId, memoryPath);
      return {
        content: `Memory index rebuilt (${count} chunks reindexed).`,
      };
    },
  };
}

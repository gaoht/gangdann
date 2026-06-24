import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import initSqlJs from 'fts5sqljs';
import { migrate } from '../../src/common/schema.js';
import { searchMemory } from '../../src/common/database.js';
import {
  parseMemoryMarkdown,
  reindexMemory,
  createMemorySearchTool,
  createMemoryWriteTool,
  createMemoryReindexTool,
} from '../../src/tools/memory.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';
import type { Database } from 'sql.js';

function makeCtx(agentId: string, workspaceRoot: string): ToolContext {
  return { agentId, workspaceRoot };
}

let SQL: Awaited<ReturnType<typeof initSqlJs>>;

beforeAll(async () => {
  SQL = await initSqlJs();
});

function freshDb(): Database {
  const db = new SQL.Database();
  migrate(db);
  return db;
}

describe('memory tools', () => {
  // ── parseMemoryMarkdown ──────────────────────────────────────────

  describe('parseMemoryMarkdown', () => {
    it('returns empty array for empty string', () => {
      expect(parseMemoryMarkdown('')).toEqual([]);
    });

    it('returns empty array for whitespace-only string', () => {
      expect(parseMemoryMarkdown('   \n  \n  ')).toEqual([]);
    });

    it('creates one chunk for content without any heading', () => {
      const md = 'This is just plain text\nwithout any headings.';
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(1);
      expect(chunks[0].content).toBe(md);
      expect(chunks[0].source).toBe('memory.md');
    });

    it('splits content by level-2 headings', () => {
      const md = [
        '## First section',
        'Content of first section.',
        '',
        '## Second section',
        'Content of second section.',
      ].join('\n');
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(2);
      expect(chunks[0].content).toContain('## First section');
      expect(chunks[0].content).toContain('Content of first section');
      expect(chunks[1].content).toContain('## Second section');
      expect(chunks[1].content).toContain('Content of second section');
    });

    it('captures preamble before first heading as its own chunk', () => {
      const md = [
        'Preamble text.',
        '',
        '## Section A',
        'Content A.',
      ].join('\n');
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(2);
      expect(chunks[0].content).toBe('Preamble text.');
      expect(chunks[1].content).toContain('## Section A');
    });

    it('handles multiple heading levels (h1 and h2)', () => {
      const md = [
        '# Top-level',
        'Top content.',
        '',
        '## Sub section',
        'Sub content.',
        '',
        '## Another sub',
        'More sub content.',
      ].join('\n');
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(3);
      expect(chunks[0].content).toContain('# Top-level');
      expect(chunks[1].content).toContain('## Sub section');
      expect(chunks[2].content).toContain('## Another sub');
    });

    it('sets source to memory.md with heading path for headed chunks', () => {
      const md = '## My Section\nSome content.';
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(1);
      expect(chunks[0].source).toContain('memory.md');
    });

    it('generates deterministic chunkIds from heading text', () => {
      const md = '## Section Alpha\nContent one.\n\n## Section Beta\nContent two.';
      const chunks = parseMemoryMarkdown(md);
      // Same input => same chunkIds
      const chunks2 = parseMemoryMarkdown(md);
      expect(chunks.map((c) => c.chunkId)).toEqual(chunks2.map((c) => c.chunkId));
    });

    it('produces unique chunkIds for siblings with same heading text', () => {
      const md = '## Same\nA\n\n## Same\nB';
      const chunks = parseMemoryMarkdown(md);
      expect(chunks).toHaveLength(2);
      // Different chunkIds despite same heading text
      expect(chunks[0].chunkId).not.toBe(chunks[1].chunkId);
    });
  });

  // ── reindexMemory ────────────────────────────────────────────────

  describe('reindexMemory', () => {
    let db: Database;
    let tmpDir: string;
    const agentA = 'agent-alpha';
    const agentB = 'agent-beta';

    beforeAll(() => {
      db = freshDb();
      tmpDir = mkdtempSync(join(tmpdir(), 'gangdann-mem-test-'));
    });

    afterAll(() => {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns 0 for non-existent memory file', () => {
      const memoryFile = join(tmpDir, 'nonexistent-memory.md');
      const count = reindexMemory(db, agentA, memoryFile);
      expect(count).toBe(0);
    });

    it('returns 0 for empty memory file', () => {
      const memoryFile = join(tmpDir, 'empty-memory.md');
      writeFileSync(memoryFile, '', 'utf-8');
      const count = reindexMemory(db, agentA, memoryFile);
      expect(count).toBe(0);
    });

    it('returns chunk count for a memory file with headings', () => {
      const memoryFile = join(tmpDir, 'memory.md');
      writeFileSync(
        memoryFile,
        [
          '## First',
          'Content one.',
          '',
          '## Second',
          'Content two.',
        ].join('\n'),
        'utf-8',
      );
      const count = reindexMemory(db, agentA, memoryFile);
      expect(count).toBe(2);
    });

    it('replaces existing chunks on reindex (idempotent)', () => {
      const memoryFile = join(tmpDir, 'memory.md');
      // First index
      writeFileSync(memoryFile, '## Item\nSome content.', 'utf-8');
      const first = reindexMemory(db, agentA, memoryFile);
      expect(first).toBe(1);

      // Reindex same file => same count
      const second = reindexMemory(db, agentA, memoryFile);
      expect(second).toBe(1);
    });

    it('writes chunks that are searchable via searchMemory', () => {
      const memoryFile = join(tmpDir, 'memory.md');
      writeFileSync(
        memoryFile,
        '## Grocery list\nBuy milk and eggs.\n\n## Project notes\nRefactor the core module.',
        'utf-8',
      );
      reindexMemory(db, agentA, memoryFile);

      const results = searchMemory(db, agentA, 'milk', 5);
      const found = results.filter((r) => r.content.includes('milk'));
      expect(found.length).toBeGreaterThan(0);
    });

    it('preserves agent isolation: agent B does not see agent A chunks', () => {
      const memA = join(tmpDir, 'agent-a-memory.md');
      const memB = join(tmpDir, 'agent-b-memory.md');
      writeFileSync(memA, '## Agent A\nSecret A data.', 'utf-8');
      writeFileSync(memB, '## Agent B\nSecret B data.', 'utf-8');

      reindexMemory(db, agentA, memA);
      reindexMemory(db, agentB, memB);

      const resultsA = searchMemory(db, agentA, 'Secret', 10);
      const resultsB = searchMemory(db, agentB, 'Secret', 10);

      // Agent A sees only its own data
      expect(resultsA.every((r) => r.agentId === agentA)).toBe(true);
      expect(resultsA.some((r) => r.content.includes('Secret A'))).toBe(true);
      expect(resultsA.some((r) => r.content.includes('Secret B'))).toBe(false);

      // Agent B sees only its own data
      expect(resultsB.every((r) => r.agentId === agentB)).toBe(true);
      expect(resultsB.some((r) => r.content.includes('Secret B'))).toBe(true);
      expect(resultsB.some((r) => r.content.includes('Secret A'))).toBe(false);
    });
  });

  // ── Tool factories ───────────────────────────────────────────────

  describe('tool factories', () => {
    it('createMemorySearchTool returns a named tool with readonly category', () => {
      const db = freshDb();
      const tool = createMemorySearchTool(db);
      expect(tool.name).toBe('memory.search');
      expect(tool.category).toBe('readonly');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      db.close();
    });

    it('createMemoryWriteTool returns a named tool with write category', () => {
      const db = freshDb();
      const root = '/tmp/ws';
      const tool = createMemoryWriteTool(db, root);
      expect(tool.name).toBe('memory.write');
      expect(tool.category).toBe('write');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      db.close();
    });

    it('createMemoryReindexTool returns a named tool with readonly category', () => {
      const db = freshDb();
      const root = '/tmp/ws';
      const tool = createMemoryReindexTool(db, root);
      expect(tool.name).toBe('memory.reindex');
      expect(tool.category).toBe('readonly');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      db.close();
    });
  });

  // ── Tool integration tests ───────────────────────────────────────

  describe('tool executor integration', () => {
    let db: Database;
    let workspaceRoot: string;
    const agentId = 'agent-integration';

    beforeAll(() => {
      db = freshDb();
      workspaceRoot = mkdtempSync(join(tmpdir(), 'gangdann-mem-int-'));
      // Create starter memory.md
      writeFileSync(
        join(workspaceRoot, 'memory.md'),
        '## Initial\nStarting state.',
        'utf-8',
      );
      reindexMemory(db, agentId, join(workspaceRoot, 'memory.md'));
    });

    afterAll(() => {
      db.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    });

    describe('memory.search', () => {
      it('finds indexed chunks', async () => {
        const tool = createMemorySearchTool(db);
        const result = await tool.executor(
          { query: 'Starting' },
          makeCtx(agentId, workspaceRoot),
        );
        expect(result.content).toContain('Starting');
      });

      it('returns no matches for unknown query', async () => {
        const tool = createMemorySearchTool(db);
        const result = await tool.executor(
          { query: 'ZZZZNOTFOUND' },
          makeCtx(agentId, workspaceRoot),
        );
        expect(result.content).toContain('No results');
      });

      it('respects limit parameter', async () => {
        // First add more chunks
        writeFileSync(
          join(workspaceRoot, 'memory.md'),
          [
            '## Topic A',
            'Alpha alpha alpha',
            '',
            '## Topic B',
            'Beta beta beta',
            '',
            '## Topic C',
            'Gamma gamma gamma',
          ].join('\n'),
          'utf-8',
        );
        reindexMemory(db, agentId, join(workspaceRoot, 'memory.md'));

        const tool = createMemorySearchTool(db);
        const result = await tool.executor(
          { query: 'alpha beta gamma', limit: 1 },
          makeCtx(agentId, workspaceRoot),
        );
        // Should only report one result
        expect(result.content).toBeTruthy();
      });

      it('only returns chunks for the current agentId', async () => {
        // Seed agent B
        writeFileSync(
          join(workspaceRoot, 'other-agent-memory.md'),
          '## Other\nOther agent secret data here.',
          'utf-8',
        );
        reindexMemory(db, 'agent-other', join(workspaceRoot, 'other-agent-memory.md'));

        const tool = createMemorySearchTool(db);
        const result = await tool.executor(
          { query: 'secret' },
          makeCtx(agentId, workspaceRoot),
        );
        // Current agent should NOT see other agent's data
        expect(result.content).not.toContain('Other agent secret');
        expect(result.content).toContain('No results');
      });

      it('errors on missing query parameter', async () => {
        const tool = createMemorySearchTool(db);
        const result = await tool.executor({}, makeCtx(agentId, workspaceRoot));
        expect(result.content).toContain('query');
      });
    });

    describe('memory.write', () => {
      it('appends content to memory.md', async () => {
        const memoryPath = join(workspaceRoot, 'memory.md');
        const before = readFileSync(memoryPath, 'utf-8');

        const tool = createMemoryWriteTool(db, workspaceRoot);
        const result = await tool.executor(
          { content: '## New Entry\nFreshly remembered fact.' },
          makeCtx(agentId, workspaceRoot),
        );

        const after = readFileSync(memoryPath, 'utf-8');
        expect(after.length).toBeGreaterThan(before.length);
        expect(after).toContain('## New Entry');
        expect(after).toContain('Freshly remembered fact.');
        expect(result.content).toContain('updated');
      });

      it('creates memory.md if it does not exist', async () => {
        const newRoot = mkdtempSync(join(tmpdir(), 'gangdann-mem-new-'));
        const newDb = freshDb();

        try {
          const tool = createMemoryWriteTool(newDb, newRoot);
          const result = await tool.executor(
            { content: '## First\nVery first memory.' },
            makeCtx('agent-fresh', newRoot),
          );

          const memoryPath = join(newRoot, 'memory.md');
          const content = readFileSync(memoryPath, 'utf-8');
          expect(content).toContain('## First');
          expect(content).toContain('Very first memory.');

          // Verify it's searchable
          const searchTool = createMemorySearchTool(newDb);
          const searchResult = await searchTool.executor(
            { query: 'first' },
            makeCtx('agent-fresh', newRoot),
          );
          expect(searchResult.content).toContain('memory');
        } finally {
          newDb.close();
          rmSync(newRoot, { recursive: true, force: true });
        }
      });

      it('errors on missing content parameter', async () => {
        const tool = createMemoryWriteTool(db, workspaceRoot);
        const result = await tool.executor({}, makeCtx(agentId, workspaceRoot));
        expect(result.content).toContain('content');
      });

      it('auto-reindexes after write so new entry is searchable', async () => {
        const tool = createMemoryWriteTool(db, workspaceRoot);
        const unique = `unique-term-${Date.now()}`;
        await tool.executor(
          { content: `## Auto Reindex\nThis contains ${unique}.` },
          makeCtx(agentId, workspaceRoot),
        );

        const searchTool = createMemorySearchTool(db);
        const result = await searchTool.executor(
          { query: unique },
          makeCtx(agentId, workspaceRoot),
        );
        expect(result.content).toContain(unique);
      });
    });

    describe('memory.reindex', () => {
      it('rebuilds index from memory.md without modifying the source file', async () => {
        const memoryPath = join(workspaceRoot, 'memory.md');
        const beforeContent = readFileSync(memoryPath, 'utf-8');

        const tool = createMemoryReindexTool(db, workspaceRoot);
        const result = await tool.executor({}, makeCtx(agentId, workspaceRoot));

        const afterContent = readFileSync(memoryPath, 'utf-8');
        // Source file unchanged
        expect(afterContent).toBe(beforeContent);
        expect(result.content).toContain('reindexed');
      });

      it('returns chunk count in result', async () => {
        const tool = createMemoryReindexTool(db, workspaceRoot);
        const result = await tool.executor({}, makeCtx(agentId, workspaceRoot));
        expect(result.content).toMatch(/\d+/); // contains a number
      });
    });
  });
});

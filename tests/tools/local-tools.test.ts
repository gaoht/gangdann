import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceSandbox } from '../../src/common/sandbox.js';
import { createLocalWorkspaceTools } from '../../src/tools/local-tools.js';
import type { ToolDefinition, ToolContext } from '../../src/tools/tools.js';

function makeCtx(workspaceRoot: string): ToolContext {
  return { agentId: 'test-agent', workspaceRoot };
}

function findTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool;
}

describe('createLocalWorkspaceTools', () => {
  let workspaceRoot: string;
  let sandbox: WorkspaceSandbox;

  beforeAll(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'gangdann-test-'));
    // Create test files
    writeFileSync(join(workspaceRoot, 'hello.txt'), 'Hello, World!');
    writeFileSync(join(workspaceRoot, 'data.json'), '{"key":"value"}');
    writeFileSync(join(workspaceRoot, 'searchable.md'), 'TODO: finish implementation\nFIXME: edge case handling\nTODO: write tests');
    mkdirSync(join(workspaceRoot, 'subdir'));
    writeFileSync(join(workspaceRoot, 'subdir', 'nested.txt'), 'Nested content here.');
    // Create a ~30KB file for stdout truncation test
    const largeChunk = 'x'.repeat(100) + '\n';
    const largeContent = largeChunk.repeat(300); // 30KB
    writeFileSync(join(workspaceRoot, 'large.txt'), largeContent);
    sandbox = new WorkspaceSandbox(workspaceRoot);
  });

  afterAll(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('returns exactly 4 tools', () => {
    const tools = createLocalWorkspaceTools(sandbox);
    expect(tools).toHaveLength(4);
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(['bash', 'file.read', 'file.write', 'search']);
  });

  // ── file.read ──────────────────────────────────────────────────

  describe('file.read', () => {
    it('has category readonly', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      expect(tool.category).toBe('readonly');
    });

    it('has description and parameters', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      expect((tool.parameters as Record<string, unknown>).type).toBe('object');
    });

    it('reads a file in workspace root', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({ path: 'hello.txt' }, makeCtx(workspaceRoot));
      expect(result.content).toBe('Hello, World!');
    });

    it('reads a file in a subdirectory', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({ path: 'subdir/nested.txt' }, makeCtx(workspaceRoot));
      expect(result.content).toBe('Nested content here.');
    });

    it('blocks traversal via ..', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({ path: '../etc/passwd' }, makeCtx(workspaceRoot));
      expect(result.content).toContain('outside workspace');
    });

    it('blocks absolute paths outside workspace', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({ path: '/etc/passwd' }, makeCtx(workspaceRoot));
      expect(result.content).toContain('outside workspace');
    });

    it('returns error for non-existent file', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({ path: 'nonexistent.txt' }, makeCtx(workspaceRoot));
      expect(result.content).toContain('Error');
    });

    it('blocks missing path argument', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.read');
      const result = await tool.executor({}, makeCtx(workspaceRoot));
      expect(result.content).toContain('path');
    });
  });

  // ── file.write ─────────────────────────────────────────────────

  describe('file.write', () => {
    it('has category write', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');
      expect(tool.category).toBe('write');
    });

    it('has description and parameters', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
    });

    it('writes a new file in workspace root', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');
      const filePath = join(workspaceRoot, 'new-file.txt');

      const result = await tool.executor(
        { path: 'new-file.txt', content: 'fresh content' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('written');
      expect(readFileSync(filePath, 'utf-8')).toBe('fresh content');
    });

    it('writes a file in a subdirectory', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');
      const filePath = join(workspaceRoot, 'subdir', 'new-nested.txt');

      const result = await tool.executor(
        { path: 'subdir/new-nested.txt', content: 'nested write' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('written');
      expect(readFileSync(filePath, 'utf-8')).toBe('nested write');
    });

    it('overwrites an existing file', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');
      const filePath = join(workspaceRoot, 'hello.txt');

      const result = await tool.executor(
        { path: 'hello.txt', content: 'overwritten' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('written');
      expect(readFileSync(filePath, 'utf-8')).toBe('overwritten');
    });

    it('blocks traversal via ..', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');

      const result = await tool.executor(
        { path: '../../etc/malicious.sh', content: 'bad' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('outside workspace');
    });

    it('blocks absolute paths outside workspace', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');

      const result = await tool.executor(
        { path: '/tmp/hack.sh', content: 'bad' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('outside workspace');
    });

    it('blocks missing path argument', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');

      const result = await tool.executor(
        { content: 'no path' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('path');
    });

    it('blocks missing content argument', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'file.write');

      const result = await tool.executor(
        { path: 'some-file.txt' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('content');
    });
  });

  // ── search ──────────────────────────────────────────────────────

  describe('search', () => {
    it('has category readonly', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');
      expect(tool.category).toBe('readonly');
    });

    it('has description and parameters', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
    });

    it('finds matches in workspace files', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({ pattern: 'TODO' }, makeCtx(workspaceRoot));

      expect(result.content).toContain('TODO');
      expect(result.content).toContain('searchable.md');
    });

    it('returns empty for no matches', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({ pattern: 'ZZZZNOTFOUNDZZZZ' }, makeCtx(workspaceRoot));

      expect(result.content).toContain('No matches');
    });

    it('handles regex patterns', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({ pattern: 'TODO|FIXME' }, makeCtx(workspaceRoot));

      expect(result.content).toContain('TODO');
      expect(result.content).toContain('FIXME');
    });

    it('blocks invalid regex', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({ pattern: '[invalid' }, makeCtx(workspaceRoot));

      expect(result.content).toContain('Invalid');
    });

    it('blocks missing pattern argument', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({}, makeCtx(workspaceRoot));

      expect(result.content).toContain('pattern');
    });

    it('searches nested directories recursively', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'search');

      const result = await tool.executor({ pattern: 'Nested' }, makeCtx(workspaceRoot));

      expect(result.content).toContain('subdir/nested.txt');
      expect(result.content).toContain('Nested content here.');
    });
  });

  // ── bash ────────────────────────────────────────────────────────

  describe('bash', () => {
    it('has category high_risk', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');
      expect(tool.category).toBe('high_risk');
    });

    it('has description, parameters, and timeoutMs', () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');
      expect(tool.description).toBeTruthy();
      expect(tool.parameters).toBeDefined();
      expect(tool.timeoutMs).toBe(60000);
    });

    it('executes a simple command', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');
      const isWindows = process.platform === 'win32';

      const cmd = isWindows ? 'echo hello from bash' : 'echo hello from bash';
      const result = await tool.executor({ command: cmd }, makeCtx(workspaceRoot));

      // On Windows, cmd.exe echo includes the command itself in output sometimes
      expect(result.content.toLowerCase()).toContain('hello');
    });

    it('lists workspace contents', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');
      const isWindows = process.platform === 'win32';

      const cmd = isWindows ? 'dir /b' : 'ls -1';
      const result = await tool.executor({ command: cmd }, makeCtx(workspaceRoot));

      expect(result.content).toContain('hello.txt');
    });

    it('blocks command with .. traversal', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');

      const result = await tool.executor(
        { command: 'cat ../etc/passwd' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('blocked');
    });

    it('blocks command accessing /etc', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');

      const result = await tool.executor(
        { command: 'cat /etc/passwd' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('blocked');
    });

    it('blocks command with cd to root', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');

      const result = await tool.executor(
        { command: 'cd / && ls' },
        makeCtx(workspaceRoot),
      );

      expect(result.content).toContain('blocked');
    });

    it('truncates large stdout to 20KB', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');
      const isWindows = process.platform === 'win32';

      // Read a ~30KB file to trigger truncation at 20KB
      const cmd = isWindows ? 'type large.txt' : 'cat large.txt';
      const result = await tool.executor({ command: cmd }, makeCtx(workspaceRoot));

      // The output should be truncated to no more than ~20480 bytes (20KB)
      expect(result.content.length).toBeLessThanOrEqual(22000); // allow some overhead
      expect(result.content).toContain('truncated');
    }, 15000);

    it('blocks missing command argument', async () => {
      const tools = createLocalWorkspaceTools(sandbox);
      const tool = findTool(tools, 'bash');

      const result = await tool.executor({}, makeCtx(workspaceRoot));

      expect(result.content).toContain('command');
    });
  });
});

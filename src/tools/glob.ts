import { globSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import type { ToolDefinition, ToolContext } from './tools.js';
import type { WorkspaceSandbox } from '../common/sandbox.js';

/**
 * Glob tool — fast file pattern matching within workspace.
 * Mirrors Claude Code's Glob tool.
 */
export function createGlobTool(sandbox: WorkspaceSandbox): ToolDefinition {
  return {
    name: 'glob',
    description: `- Fast file pattern matching tool that works with any codebase size
- Supports glob patterns like "**/*.js" or "src/**/*.ts"
- Returns matching file paths sorted by modification time
- Use this tool when you need to find files by name patterns`,
    category: 'readonly',
    timeoutMs: 10000,
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The glob pattern to match files against' },
        path: { type: 'string', description: '搜索起始目录，默认为 workspace 根目录' },
      },
      required: ['pattern'],
    },
    executor: async (params, _ctx) => {
      const dirPath = (params.path as string) || '.';
      const resolved = sandbox.resolve(dirPath);
      if (!resolved.ok) return { content: `错误: ${resolved.reason}` };

      const pattern = params.pattern as string;
      try {
        const cwd = process.cwd();
        process.chdir(resolved.path);
        const files = globSync(pattern, {
          nodir: true,
          ignore: ['**/node_modules/**', '**/.git/**'],
          absolute: false,
        });
        process.chdir(cwd);

        if (files.length === 0) return { content: '未找到匹配文件' };
        // Sort by modification time (newest first)
        files.sort((a, b) => {
          try {
            const sa = require('node:fs').statSync(join(resolved.path, a));
            const sb = require('node:fs').statSync(join(resolved.path, b));
            return sb.mtimeMs - sa.mtimeMs;
          } catch { return 0; }
        });
        return { content: files.slice(0, 100).join('\n') };
      } catch (e: any) {
        return { content: `搜索错误: ${e.message}` };
      }
    },
  };
}

import { readFileSync, writeFileSync } from 'node:fs';
import type { ToolDefinition, ToolContext } from './tools.js';
import type { WorkspaceSandbox } from '../common/sandbox.js';

/**
 * FileEdit tool — exact string replacement in workspace files.
 * Mirrors Claude Code's Edit tool behavior.
 */
export function createFileEditTool(sandbox: WorkspaceSandbox): ToolDefinition {
  return {
    name: 'file_edit',
    description: `Performs exact string replacements in files.

Usage:
- You must use file_read at least once before editing. This tool will error if you attempt an edit without reading the file.
- ALWAYS prefer editing existing files. NEVER write new files unless explicitly required.
- The edit will FAIL if old_string is not unique in the file. Either provide a larger string with more surrounding context to make it unique or use replace_all to change every instance of old_string.`,
    category: 'write',
    timeoutMs: 10000,
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'The absolute path to the file to modify' },
        old_string: { type: 'string', description: 'The text to replace' },
        new_string: { type: 'string', description: 'The text to replace it with (must be different from old_string)' },
        replace_all: { type: 'boolean', description: 'Replace all occurrences (default false)', default: false },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    executor: async (params, _ctx) => {
      const resolved = sandbox.resolve(params.file_path as string);
      if (!resolved.ok) return { content: `错误: ${resolved.reason}` };

      const oldStr = params.old_string as string;
      const newStr = params.new_string as string;
      const replaceAll = (params.replace_all as boolean) ?? false;

      if (oldStr === newStr) return { content: '错误: old_string 和 new_string 不能相同' };

      const content = readFileSync(resolved.path, 'utf-8');
      const count = (content.match(new RegExp(oldStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;

      if (count === 0) return { content: '错误: 文件中未找到 old_string' };
      if (count > 1 && !replaceAll) {
        return { content: `错误: old_string 在文件中出现了 ${count} 次，不唯一。请提供更多上下文使 old_string 唯一，或使用 replace_all 替换所有出现。` };
      }

      const newContent = replaceAll
        ? content.replaceAll(oldStr, newStr)
        : content.replace(oldStr, newStr);

      writeFileSync(resolved.path, newContent, 'utf-8');
      return { content: `已替换${replaceAll ? ` ${count} 处` : ''}: ${params.file_path}` };
    },
  };
}

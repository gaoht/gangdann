import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve as pathResolve } from 'node:path';

export interface EnsureAgentWorkspaceOptions {
  agentId: string;
  root?: string;
}

/**
 * Creates the agent workspace directory and seed files.
 * Default root is ~/.gangdann/workspaces/<agentId>.
 * Returns the resolved absolute workspace path.
 */
export function ensureAgentWorkspace(options: EnsureAgentWorkspaceOptions): string {
  const root = options.root ?? join(homedir(), '.gangdann', 'workspaces', options.agentId);
  const abs = pathResolve(root);

  // Create directory tree
  mkdirSync(abs, { recursive: true });
  mkdirSync(join(abs, 'sessions'), { recursive: true });
  mkdirSync(join(abs, 'logs'), { recursive: true });

  // skills/ directory for Claude Code-compatible skill folders
  const skillsDir = join(abs, 'skills');
  mkdirSync(skillsDir, { recursive: true });

  // Create seed files (only if they don't already exist)
  const agentMd = join(abs, 'agent.md');
  if (!existsSync(agentMd)) {
    writeFileSync(
      agentMd,
      [
        `# Agent: ${options.agentId}`,
        '',
        `This workspace is managed by gangdann.`,
        `Agent ID: ${options.agentId}`,
        '',
      ].join('\n'),
      'utf-8',
    );
  }

  const memoryMd = join(abs, 'memory.md');
  if (!existsSync(memoryMd)) {
    writeFileSync(
      memoryMd,
      ['# Memory', '', '## 用户偏好', '', '<!-- 用户偏好和长期记忆 -->', '', '## 长期笔记', '', '<!-- 持久化笔记 -->', ''].join('\n'),
      'utf-8',
    );
  }

  return abs;
}

/**
 * Resolves a relative path against the workspace root, performing
 * realpath checks to block traversal and symlink escapes.
 * Returns { ok: true, resolvedPath: string } or { ok: false }.
 */
export function resolveWorkspacePath(workspaceRoot: string, relativePath: string): { ok: false } | { ok: true; resolvedPath: string } {
  // Resolve the raw path
  const raw = pathResolve(workspaceRoot, relativePath);
  const normalizedRoot = pathResolve(workspaceRoot);

  // If the file/dir doesn't exist, we can't realpath it -- check raw path boundaries
  if (!existsSync(raw)) {
    // Block traversal via .. that would escape root
    if (!raw.startsWith(normalizedRoot + '\\') && !raw.startsWith(normalizedRoot + '/') && raw !== normalizedRoot) {
      return { ok: false };
    }
    return { ok: true, resolvedPath: raw };
  }

  // Resolve through realpath to catch symlink escapes
  let real: string;
  try {
    real = realpathSync(raw);
  } catch {
    return { ok: false };
  }

  // Verify the real path is still within the workspace
  if (
    !real.startsWith(normalizedRoot + '\\') &&
    !real.startsWith(normalizedRoot + '/') &&
    real !== normalizedRoot
  ) {
    return { ok: false };
  }

  return { ok: true, resolvedPath: raw };
}

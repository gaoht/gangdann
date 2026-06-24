import { resolveWorkspacePath } from './workspace.js';

export type ResolveResult =
  | { ok: true; resolvedPath: string }
  | { ok: false };

/**
 * A WorkspaceSandbox wraps a workspace root directory and provides
 * a resolve() method that validates paths stay within the workspace,
 * blocking directory traversal and symlink escapes.
 */
export class WorkspaceSandbox {
  readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  /**
   * Resolves a relative path against the workspace root.
   * Blocks `..` traversal and symlink escapes.
   */
  resolve(relativePath: string): ResolveResult {
    return resolveWorkspacePath(this.workspaceRoot, relativePath);
  }
}

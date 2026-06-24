import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, relative } from 'node:path';
import type { WorkspaceSandbox } from '../common/sandbox.js';
import type { ToolDefinition } from './tools.js';

// ── Constants ─────────────────────────────────────────────────────

const MAX_OUTPUT_BYTES = 20 * 1024; // 20KB
const BASH_TIMEOUT_MS = 60_000; // 60s

// ── Path helpers ──────────────────────────────────────────────────

function resolvePath(
  sandbox: WorkspaceSandbox,
  path: unknown,
): { resolved: string } | { error: string } {
  if (typeof path !== 'string' || path.trim().length === 0) {
    return { error: 'Missing required parameter: path' };
  }
  const result = sandbox.resolve(path);
  if (!result.ok) {
    return { error: 'Path is outside workspace' };
  }
  return { resolved: result.resolvedPath };
}

// ── Bash escape detection ─────────────────────────────────────────

/**
 * Heuristic check for obvious filesystem escape attempts in a shell command.
 * This is NOT a security boundary -- the real protection comes from
 * the SafetyEvaluator (high_risk category requires approvers).
 */
function hasObviousEscape(command: string): boolean {
  // Parent directory traversal in path context
  if (/(?:^|\s)\.\.[\/\\]/.test(command)) return true;
  if (/\.[\/\\]\.\.[\/\\]/.test(command)) return true;

  // cd to filesystem root
  if (/\bcd\s+["']?[\/\\]["']?/.test(command)) return true;

  // Absolute paths to root-level or sensitive system locations
  const sensitive = [
    // Unix: /etc/, /home/, /root/, etc.
    /\/(?:etc|home|root|var|usr|dev|proc|sys|tmp|opt|boot|srv|mnt|media|run|sbin|bin|lib|lib64|lost\+found)(?:\/|$)/,
    // Windows: C:\Windows, C:\Program Files, etc.
    /[A-Za-z]:\\(?:Windows|Program Files|ProgramData|Users|PerfLogs|System Volume Information|Recovery)(?:\\|$)/i,
  ];
  return sensitive.some((p) => p.test(command));
}

// ── Search helpers ────────────────────────────────────────────────

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.js', '.ts', '.tsx', '.jsx',
  '.css', '.html', '.xml', '.yaml', '.yml', '.toml', '.ini',
  '.cfg', '.conf', '.log', '.csv', '.sh', '.bash', '.zsh',
  '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp',
  '.hpp', '.sql', '.graphql', '.env', '.gitignore',
]);

function isTextFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  // Check extension
  const dot = lower.lastIndexOf('.');
  if (dot !== -1) {
    const ext = lower.slice(dot);
    if (TEXT_EXTENSIONS.has(ext)) return true;
  }
  // Check for known text files without extensions
  const basename = lower.slice(Math.max(lower.lastIndexOf('/'), lower.lastIndexOf('\\')) + 1);
  const textBasenames = new Set([
    'makefile', 'dockerfile', 'license', 'readme', 'changelog',
    'cmakelists.txt',
  ]);
  if (textBasenames.has(basename)) return true;

  return false;
}

function collectTextFiles(dir: string, baseDir: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    let st;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }

    if (st.isDirectory()) {
      // Skip hidden dirs and common non-source dirs
      if (entry.startsWith('.') || entry === 'node_modules') continue;
      results.push(...collectTextFiles(fullPath, baseDir));
    } else if (st.isFile() && isTextFile(entry)) {
      results.push(fullPath);
    }
  }

  return results;
}

interface SearchMatch {
  file: string;
  line: number;
  content: string;
}

function searchWorkspace(workspaceRoot: string, pattern: string): SearchMatch[] {
  const files = collectTextFiles(workspaceRoot, workspaceRoot);
  const matches: SearchMatch[] = [];
  let regex: RegExp;

  try {
    regex = new RegExp(pattern, 'gi');
  } catch {
    return matches;
  }

  for (const filePath of files) {
    let content: string;
    try {
      content = readFileSync(filePath, 'utf-8');
    } catch {
      continue;
    }

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        // Reset lastIndex since we're using 'g' flag
        regex.lastIndex = 0;
        const relPath = relative(workspaceRoot, filePath);
        matches.push({
          file: relPath.replace(/\\/g, '/'),
          line: i + 1,
          content: lines[i].trim(),
        });
      }
    }
  }

  return matches;
}

// ── Bash execution ────────────────────────────────────────────────

function executeBash(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32';
    const child = spawn(command, {
      cwd,
      shell: isWindows ? 'cmd.exe' : true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (!killed) {
        killed = true;
        child.kill('SIGTERM');
        // Force kill after 2s if still alive
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 2000);
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function formatBashOutput(stdout: string, stderr: string, timedOut: boolean): string {
  let result = '';

  if (timedOut) {
    result += '[Command timed out]\n';
  }

  let combined = '';
  if (stdout) combined += stdout;
  if (stderr) {
    if (combined) combined += '\n';
    combined += stderr;
  }

  if (combined.length > MAX_OUTPUT_BYTES) {
    combined = combined.slice(0, MAX_OUTPUT_BYTES);
    combined += `\n\n[Output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
  }

  result += combined;

  if (!combined && !timedOut) {
    result = '(no output)';
  }

  return result;
}

// ── Tool definitions ──────────────────────────────────────────────

const FILE_READ_PARAMS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Path to the file relative to workspace root' },
  },
  required: ['path'],
};

const FILE_WRITE_PARAMS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Path to the file relative to workspace root' },
    content: { type: 'string', description: 'Content to write to the file' },
  },
  required: ['path', 'content'],
};

const SEARCH_PARAMS = {
  type: 'object',
  properties: {
    pattern: { type: 'string', description: 'Regex pattern to search for in workspace files' },
  },
  required: ['pattern'],
};

const BASH_PARAMS = {
  type: 'object',
  properties: {
    command: { type: 'string', description: 'Shell command to execute in the workspace' },
  },
  required: ['command'],
};

// ── Factory ───────────────────────────────────────────────────────

/**
 * Creates the four local workspace tools bound to the given sandbox.
 *
 * - file.read  (readonly)  — reads workspace files, blocks escape
 * - file.write (write)     — writes workspace files, blocks escape
 * - search     (readonly)  — grep workspace, returns matches
 * - bash       (high_risk) — spawns command in workspace, blocks obvious escape
 */
export function createLocalWorkspaceTools(sandbox: WorkspaceSandbox): ToolDefinition[] {
  const workspaceRoot = sandbox.workspaceRoot;

  return [
    // ── file.read ──────────────────────────────────────────────
    {
      name: 'file.read',
      description: 'Read the contents of a file within the agent workspace',
      category: 'readonly',
      parameters: FILE_READ_PARAMS,
      executor: async (args) => {
        const resolved = resolvePath(sandbox, args.path);
        if ('error' in resolved) {
          return { content: `Error: ${resolved.error}` };
        }

        try {
          const content = readFileSync(resolved.resolved, 'utf-8');
          return { content };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: `Error reading file: ${message}` };
        }
      },
    },

    // ── file.write ─────────────────────────────────────────────
    {
      name: 'file.write',
      description: 'Write content to a file within the agent workspace',
      category: 'write',
      parameters: FILE_WRITE_PARAMS,
      executor: async (args) => {
        const resolved = resolvePath(sandbox, args.path);
        if ('error' in resolved) {
          return { content: `Error: ${resolved.error}` };
        }

        if (typeof args.content !== 'string') {
          return { content: 'Error: Missing required parameter: content' };
        }

        try {
          writeFileSync(resolved.resolved, args.content, 'utf-8');
          return { content: `File written: ${args.path}` };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: `Error writing file: ${message}` };
        }
      },
    },

    // ── search ─────────────────────────────────────────────────
    {
      name: 'search',
      description: 'Search for a regex pattern in all text files within the agent workspace',
      category: 'readonly',
      parameters: SEARCH_PARAMS,
      executor: async (args) => {
        if (typeof args.pattern !== 'string' || args.pattern.trim().length === 0) {
          return { content: 'Error: Missing required parameter: pattern' };
        }

        // Validate regex before searching
        try {
          new RegExp(args.pattern);
        } catch {
          return { content: `Error: Invalid regex pattern: ${args.pattern}` };
        }

        const matches = searchWorkspace(workspaceRoot, args.pattern);

        if (matches.length === 0) {
          return { content: `No matches found for pattern: ${args.pattern}` };
        }

        // Format output
        const lines = matches.map((m) => `${m.file}:${m.line}: ${m.content}`);
        return { content: lines.join('\n') };
      },
    },

    // ── bash ───────────────────────────────────────────────────
    {
      name: 'bash',
      description: 'Execute a shell command in the agent workspace directory',
      category: 'high_risk',
      parameters: BASH_PARAMS,
      timeoutMs: BASH_TIMEOUT_MS,
      executor: async (args) => {
        if (typeof args.command !== 'string' || args.command.trim().length === 0) {
          return { content: 'Error: Missing required parameter: command' };
        }

        if (hasObviousEscape(args.command)) {
          return { content: `Command blocked: contains filesystem escape pattern` };
        }

        try {
          const { stdout, stderr, timedOut } = await executeBash(
            args.command,
            workspaceRoot,
            BASH_TIMEOUT_MS,
          );
          return { content: formatBashOutput(stdout, stderr, timedOut) };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { content: `Error executing command: ${message}` };
        }
      },
    },
  ];
}

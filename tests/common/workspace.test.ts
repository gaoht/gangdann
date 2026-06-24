import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureAgentWorkspace } from '../../src/common/workspace.js';
import { WorkspaceSandbox } from '../../src/common/sandbox.js';

describe('agent workspace boundary', () => {
  it('creates the spec-defined workspace files and folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'gangdann-ws-'));
    const workspace = ensureAgentWorkspace({ agentId: 'main', root });
    expect(readFileSync(join(workspace, 'agent.md'), 'utf-8')).toContain('gangdann');
    expect(readFileSync(join(workspace, 'memory.md'), 'utf-8')).toContain('# Memory');
    expect(readFileSync(join(workspace, 'memory.md'), 'utf-8')).toContain('## 用户偏好');
  });

  it('blocks traversal and symlink escapes on platforms that allow symlink creation', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'gangdann-safe-'));
    const outside = mkdtempSync(join(tmpdir(), 'gangdann-out-'));
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    const sandbox = new WorkspaceSandbox(workspace);
    expect(sandbox.resolve('note.txt').ok).toBe(true);
    expect(sandbox.resolve('../outside.txt').ok).toBe(false);

    if (process.platform === 'win32') return;
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'secret-link.txt'));
    expect(sandbox.resolve('secret-link.txt').ok).toBe(false);
  });
});

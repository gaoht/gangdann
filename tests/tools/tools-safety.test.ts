import { describe, expect, it, vi } from 'vitest';
import { SafetyEvaluator, type SafetyDecision } from '../../src/tools/safety.js';
import { ToolRegistry, runToolWithSafety, type ToolDefinition, type ToolContext } from '../../src/tools/tools.js';

// ── Helpers ────────────────────────────────────────────────────

function makeTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'test.tool',
    description: 'A test tool',
    category: 'readonly',
    executor: vi.fn().mockResolvedValue({ content: 'ok' }),
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'test-agent',
    workspaceRoot: '/tmp/test',
    ...overrides,
  };
}

// ── SafetyEvaluator ─────────────────────────────────────────────

describe('SafetyEvaluator', () => {
  it('returns allow for a readonly tool in the allowlist', () => {
    const evaluator = new SafetyEvaluator(['file_read'], []);
    const tool = makeTool({ name: 'file_read', category: 'readonly' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('allow');
  });

  it('returns confirm for a write tool when approvers are configured', () => {
    const evaluator = new SafetyEvaluator(['file_write'], ['ou_1']);
    const tool = makeTool({ name: 'file_write', category: 'write' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('confirm');
    if (decision.action === 'confirm') {
      expect(decision.reason).toBeTruthy();
      expect(decision.preview).toBeTruthy();
    }
  });

  it('returns deny for a write tool when no approvers are configured', () => {
    const evaluator = new SafetyEvaluator(['file_write'], []);
    const tool = makeTool({ name: 'file_write', category: 'write' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('deny');
  });

  it('returns confirm for a high_risk tool when approvers are configured', () => {
    const evaluator = new SafetyEvaluator(['bash'], ['ou_1']);
    const tool = makeTool({ name: 'bash', category: 'high_risk' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('confirm');
  });

  it('returns deny for a high_risk tool when no approvers are configured', () => {
    const evaluator = new SafetyEvaluator(['bash'], []);
    const tool = makeTool({ name: 'bash', category: 'high_risk' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('deny');
  });

  it('returns deny for a tool not in the allowlist', () => {
    const evaluator = new SafetyEvaluator(['file_read'], ['ou_1']);
    const tool = makeTool({ name: 'search', category: 'readonly' });
    const decision = evaluator.evaluate(tool);
    expect(decision.action).toBe('deny');
  });
});

// ── ToolRegistry ────────────────────────────────────────────────

describe('ToolRegistry', () => {
  it('only exposes allowlisted tools to the model', () => {
    const evaluator = new SafetyEvaluator(['file_read', 'bash'], ['ou_1']);
    const registry = new ToolRegistry(evaluator);

    registry.register(makeTool({ name: 'file_read', category: 'readonly' }));
    registry.register(makeTool({ name: 'file_write', category: 'write' }));
    registry.register(makeTool({ name: 'bash', category: 'high_risk' }));
    registry.register(makeTool({ name: 'search', category: 'readonly' }));

    const agentTools = ['file_read', 'bash']; // allowlist

    const modelTools = registry.getModelTools(agentTools);
    const names = modelTools.map((t) => t.name);
    expect(names).toEqual(['file_read', 'bash']);

    // search is registered but not in agent allowlist
    expect(names).not.toContain('search');
  });

  it('evaluates safety for a given tool name', () => {
    const evaluator = new SafetyEvaluator(['file_read', 'file_write'], ['ou_1']);
    const registry = new ToolRegistry(evaluator);
    registry.register(makeTool({ name: 'file_read', category: 'readonly' }));
    registry.register(makeTool({ name: 'file_write', category: 'write' }));

    const readDecision = registry.evaluateSafety('file_read', ['file_read', 'file_write']);
    expect(readDecision.action).toBe('allow');

    const writeDecision = registry.evaluateSafety('file_write', ['file_read', 'file_write']);
    expect(writeDecision.action).toBe('confirm');
  });

  it('throws when evaluating safety for an unregistered tool', () => {
    const evaluator = new SafetyEvaluator(['file_read'], []);
    const registry = new ToolRegistry(evaluator);
    expect(() => registry.evaluateSafety('nonexistent', ['file_read'])).toThrow();
  });
});

// ── runToolWithSafety ───────────────────────────────────────────

describe('runToolWithSafety', () => {
  it('does not call executor when decision is deny', async () => {
    const executor = vi.fn().mockResolvedValue({ content: 'ok' });
    const tool = makeTool({ name: 'file_write', category: 'write', executor });
    const ctx = makeContext();
    const decision: SafetyDecision = { action: 'deny', reason: 'No approvers configured' };

    const result = await runToolWithSafety(tool, {}, ctx, decision, 60);
    expect(executor).not.toHaveBeenCalled();
    expect(result.content).toContain('denied');
  });

  it('does not call executor when decision is confirm', async () => {
    const executor = vi.fn().mockResolvedValue({ content: 'ok' });
    const tool = makeTool({ name: 'file_write', category: 'write', executor });
    const ctx = makeContext();
    const decision: SafetyDecision = {
      action: 'confirm',
      reason: 'Write operation requires approval',
      preview: 'Will write to /tmp/test.txt',
    };

    const result = await runToolWithSafety(tool, {}, ctx, decision, 60);
    expect(executor).not.toHaveBeenCalled();
    expect(result.content).toContain('confirmation');
  });

  it('calls executor when decision is allow', async () => {
    const executor = vi.fn().mockResolvedValue({ content: 'file contents read' });
    const tool = makeTool({ name: 'file_read', category: 'readonly', executor });
    const ctx = makeContext();
    const decision: SafetyDecision = { action: 'allow', reason: 'Readonly tool is safe' };

    const result = await runToolWithSafety(tool, { path: '/tmp/test.txt' }, ctx, decision, 60);
    expect(executor).toHaveBeenCalledWith({ path: '/tmp/test.txt' }, ctx);
    expect(result.content).toBe('file contents read');
  });

  it('returns timeout result when tool execution exceeds timeoutMs on ToolDefinition', async () => {
    // A slow executor that never resolves within the timeout
    const executor = vi.fn().mockImplementation(
      () => new Promise<{ content: string }>((resolve) => setTimeout(() => resolve({ content: 'late' }), 5000)),
    );
    const tool = makeTool({ name: 'slow.tool', category: 'readonly', timeoutMs: 50, executor });
    const ctx = makeContext();
    const decision: SafetyDecision = { action: 'allow', reason: 'ok' };

    const result = await runToolWithSafety(tool, {}, ctx, decision, 60);
    expect(result.content).toContain('timed out');
  });

  it('returns timeout result when tool execution exceeds global timeout', async () => {
    const executor = vi.fn().mockImplementation(
      () => new Promise<{ content: string }>((resolve) => setTimeout(() => resolve({ content: 'late' }), 5000)),
    );
    const tool = makeTool({ name: 'slow.tool', category: 'readonly', executor });
    const ctx = makeContext();
    const decision: SafetyDecision = { action: 'allow', reason: 'ok' };

    // globalTimeoutMs of 50ms should trigger before the 5000ms executor
    const result = await runToolWithSafety(tool, {}, ctx, decision, 50);
    expect(result.content).toContain('timed out');
  });
});

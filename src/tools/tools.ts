import type { SafetyDecision } from './safety.js';
import { SafetyEvaluator } from './safety.js';

// ── Types ───────────────────────────────────────────────────────

export type ToolCategory = 'readonly' | 'write' | 'high_risk';

export interface ToolDefinition {
  name: string;
  description: string;
  category: ToolCategory;
  /** JSON Schema for the tool's input parameters. */
  parameters?: Record<string, unknown>;
  /**
   * Per-tool timeout override in milliseconds.
   * When set, this overrides the global toolTimeoutSeconds.
   */
  timeoutMs?: number;
  executor: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export interface ToolContext {
  agentId: string;
  workspaceRoot: string;
  /** Agent-configured skill names, passed to prompt builder */
  skills?: string[];
}

export interface ToolResult {
  content: string;
  data?: unknown;
}

// ── ToolRegistry ────────────────────────────────────────────────

/**
 * ToolRegistry holds all registered tool definitions and controls
 * which tools are exposed to the model based on the agent's allowlist.
 *
 * Only tools in the agent's allowlist are returned via getModelTools().
 * Safety evaluation is delegated to SafetyEvaluator (the single policy entry point).
 */
export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  constructor(private readonly safetyEvaluator: SafetyEvaluator) {}

  /** Register a tool definition. Overwrites any existing tool with the same name. */
  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  /**
   * Returns only the tools that are in the agent's allowlist,
   * formatted for the model (name, description, parameters).
   */
  getModelTools(agentTools: string[]): Array<{
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  }> {
    const results: Array<{
      name: string;
      description: string;
      parameters?: Record<string, unknown>;
    }> = [];

    for (const name of agentTools) {
      const tool = this.tools.get(name);
      if (tool) {
        results.push({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        });
      }
    }

    return results;
  }

  /** Evaluate safety for a named tool using the configured SafetyEvaluator. */
  evaluateSafety(toolName: string, agentTools: string[]): SafetyDecision {
    const tool = this.tools.get(toolName);
    if (!tool) {
      throw new Error(`Tool not registered: ${toolName}`);
    }
    return this.safetyEvaluator.evaluate(tool);
  }

  /** Get a tool by name. Returns undefined if not registered. */
  get(toolName: string): ToolDefinition | undefined {
    return this.tools.get(toolName);
  }
}

// ── runToolWithSafety ───────────────────────────────────────────

/**
 * Executes a tool with a pre-computed safety decision.
 *
 * - deny / confirm: returns a textual result WITHOUT calling the executor.
 * - allow: calls the executor with timeout protection.
 *
 * @param tool - The tool definition to execute.
 * @param args - Arguments to pass to the executor.
 * @param ctx - Tool execution context.
 * @param decision - Pre-computed safety decision from SafetyEvaluator.
 * @param globalTimeoutMs - Fallback timeout in milliseconds (used when tool has no timeoutMs).
 */
export async function runToolWithSafety(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  decision: SafetyDecision,
  globalTimeoutMs: number,
): Promise<ToolResult> {
  if (decision.action === 'deny') {
    return {
      content: `Tool "${tool.name}" execution denied: ${decision.reason}`,
    };
  }

  if (decision.action === 'confirm') {
    return {
      content: `Tool "${tool.name}" requires confirmation: ${decision.reason}`,
    };
  }

  // action === 'allow': execute with timeout
  const timeoutMs = tool.timeoutMs ?? globalTimeoutMs;

  try {
    const result = await withTimeout(tool.executor(args, ctx), timeoutMs);
    return result;
  } catch (err) {
    if (isTimeoutError(err)) {
      return {
        content: `Tool "${tool.name}" timed out after ${timeoutMs}ms`,
      };
    }
    throw err;
  }
}

// ── Helpers ─────────────────────────────────────────────────────

const TIMEOUT_SENTINEL = Symbol('tool-timeout');

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  const timer = new Promise<never>((_resolve, reject) =>
    setTimeout(() => reject(TIMEOUT_SENTINEL), ms),
  );
  return Promise.race([promise, timer]);
}

function isTimeoutError(err: unknown): boolean {
  return err === TIMEOUT_SENTINEL;
}

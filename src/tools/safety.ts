import type { ToolDefinition } from './tools.js';

// ── SafetyDecision ──────────────────────────────────────────────

export type SafetyDecision =
  | { action: 'allow'; reason: string }
  | { action: 'deny'; reason: string }
  | { action: 'confirm'; reason: string; preview: string };

// ── SafetyEvaluator ─────────────────────────────────────────────

/**
 * SafetyEvaluator is the single entry point for tool safety policy.
 * Tools carry only resource-boundary protection in their executors;
 * they do NOT decide who approves them or whether they are allowed.
 *
 * Rules (in evaluation order):
 * 1. System tools (Skill, memory, agent_run) → skip allowlist, go risk-based
 * 2. Tool not in the agent's allowlist → deny
 * 3. Tool is readonly → allow
 * 4. Tool is write or high_risk with approvers → confirm
 * 5. Tool is write or high_risk without approvers → deny
 */

const SYSTEM_TOOLS = new Set([
  'Skill',
  'memory_search',
  'memory_write',
  'memory_reindex',
  'agent_run',
]);

export class SafetyEvaluator {
  constructor(
    private readonly allowlist: string[],
    private readonly approverUserIds: string[],
  ) {}

  evaluate(tool: ToolDefinition): SafetyDecision {
    // Rule 0: System tools bypass allowlist, then go through risk rules
    const inAllowlist = this.allowlist.includes(tool.name) || SYSTEM_TOOLS.has(tool.name);

    // Rule 1: Not in allowlist
    if (!inAllowlist) {
      return {
        action: 'deny',
        reason: `Tool "${tool.name}" is not in the agent allowlist`,
      };
    }

    // Rule 2: Readonly tools are always allowed
    if (tool.category === 'readonly') {
      return {
        action: 'allow',
        reason: `Readonly tool "${tool.name}" is safe to execute`,
      };
    }

    // Rule 3: Write or high_risk with approvers → confirm
    if (
      (tool.category === 'write' || tool.category === 'high_risk') &&
      this.approverUserIds.length > 0
    ) {
      return {
        action: 'confirm',
        reason: `Tool "${tool.name}" (${tool.category}) requires approval from: ${this.approverUserIds.join(', ')}`,
        preview: `Executing ${tool.name} — ${tool.description}`,
      };
    }

    // Rule 4: Write or high_risk without approvers → deny
    return {
      action: 'deny',
      reason: `Tool "${tool.name}" (${tool.category}) has no approvers configured`,
    };
  }
}

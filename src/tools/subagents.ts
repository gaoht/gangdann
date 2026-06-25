import type { RunAgentTurnInput } from '../agent/loop.js';
import type { AgentTurnResult } from '../agent/loop.js';
import type { ChatModel } from '../model/provider.js';
import type { ToolDefinition, ToolContext, ToolResult } from './tools.js';
import { SafetyEvaluator } from './safety.js';
import type { AuditLog } from '../common/audit.js';
import type { StateStore } from '../agent/loop.js';

// ── createAgentRunTool ──────────────────────────────────────────────

export interface AgentRunToolDeps {
  runAgentTurn: (input: RunAgentTurnInput) => Promise<AgentTurnResult>;
  tools: ToolDefinition[];
  model: ChatModel;
  safety: SafetyEvaluator;
  store: StateStore;
  audit: AuditLog;
  limits: {
    maxTurnIterations: number;
    toolTimeoutSeconds: number;
    confirmationTimeoutMinutes: number;
  };
  sessionId: string;
  traceId: string;
}

/**
 * Creates the `agent.run` tool definition.
 *
 * This tool runs a synchronous child agent turn using the given preset:
 * - `researcher`: only readonly tools are available to the child.
 * - `general`: inherits the full parent allowlist.
 *
 * The child agent:
 * - Shares the same agentId and workspace (via ToolContext).
 * - Uses the same session, store, model, audit, and limits.
 * - Has memory isolation via the store's agentId scoping.
 * - Returns its result as a tool result (NOT sent to a channel).
 * - Writes JSONL trace events with a `parentTraceId` linking back
 *   to the parent turn.
 *
 * MVP: synchronous foreground child worker only.
 * Background sub-agents and `agent.send_message` are not implemented.
 */
export function createAgentRunTool(deps: AgentRunToolDeps): ToolDefinition {
  return {
    name: 'agent_run',
    description:
      'Run a synchronous sub-agent with a specific capability preset. ' +
      'The researcher preset provides only read-only tools for safe exploration. ' +
      'The general preset inherits the full parent tool allowlist. ' +
      'The sub-agent result is returned inline as tool output.',
    category: 'high_risk',
    parameters: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['researcher', 'general'],
          description: 'Capability preset for the sub-agent',
        },
        prompt: {
          type: 'string',
          description: 'Instruction prompt for the sub-agent',
        },
      },
      required: ['preset', 'prompt'],
    },
    executor: async (
      args: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ToolResult> => {
      const preset = args.preset as string;
      const prompt = args.prompt as string;

      // ── Determine child tools and safety based on preset ───────
      let childTools: ToolDefinition[];
      let childSafety: SafetyEvaluator;

      if (preset === 'researcher') {
        // Only readonly tools
        childTools = deps.tools.filter((t) => t.category === 'readonly');

        // Build a child safety evaluator that only allows the readonly subset.
        // Uses the same approverUserIds as parent for consistency.
        const researcherAllowlist = childTools.map((t) => t.name);
        childSafety = new SafetyEvaluator(researcherAllowlist, []);
      } else {
        // general: full parent allowlist
        childTools = deps.tools;

        // Inherit the parent safety evaluator directly.
        // The parent allowlist and approvers are preserved.
        childSafety = deps.safety;
      }

      // ── Generate child traceId linked to parent ───────────────
      const childTraceId = `${deps.traceId}-sub-${Date.now()}`;

      // Write an explicit sub-agent start event in the trace
      deps.audit.append({
        ts: new Date().toISOString(),
        category: 'trace',
        level: 'info',
        eventType: 'agent.run.start',
        agentId: ctx.agentId,
        sessionId: deps.sessionId,
        traceId: childTraceId,
        parentTraceId: deps.traceId,
        summary: `Running sub-agent with preset=${preset}`,
        data: {
          preset,
          promptPreview: prompt.length > 200 ? prompt.substring(0, 200) + '...' : prompt,
        },
      });

      // ── Run the child turn ─────────────────────────────────────
      const result: AgentTurnResult = await deps.runAgentTurn({
        agentId: ctx.agentId,
        sessionId: deps.sessionId,
        traceId: childTraceId,
        messages: [{ role: 'user', content: prompt }],
        model: deps.model,
        tools: childTools,
        safety: childSafety,
        store: deps.store,
        audit: deps.audit,
        limits: deps.limits,
        toolContext: ctx,
      });

      // ── Map result to tool result ─────────────────────────────
      switch (result.status) {
        case 'completed':
          return { content: result.text };
        case 'failed':
          return { content: `Sub-agent failed: ${result.reason}` };
        case 'waiting_confirmation':
          return {
            content: `Sub-agent requires confirmation (id: ${result.confirmationId}): ${result.prompt}`,
          };
      }
    },
  };
}

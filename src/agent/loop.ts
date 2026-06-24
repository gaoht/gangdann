import type { AgentMessage, ModelTurnOutput, ToolCallRequest } from './protocol.js';
import type { ChatModel, ModelTimeoutError } from '../model/provider.js';
import { ModelCallError } from '../model/provider.js';
import type { ToolDefinition, ToolContext, ToolResult } from '../tools/tools.js';
import type { SafetyEvaluator, SafetyDecision } from '../tools/safety.js';
import type { AuditLog } from '../common/audit.js';
import type { MessageRecord, ConfirmationRecord } from '../common/database.js';

// ── StateStore ─────────────────────────────────────────────────────

/**
 * Abstraction over persistent state storage for the agent loop.
 * The loop persists assistant messages and pending confirmations through this interface.
 */
export interface StateStore {
  appendMessage(input: {
    agentId: string;
    sessionId: string;
    role: string;
    content: string;
    toolCallId?: string;
    toolName?: string;
  }): MessageRecord;

  createConfirmation(input: {
    agentId: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    parameters: string;
    message: string;
    expiresAt: string;
  }): ConfirmationRecord;
}

// ── AgentTurnResult ───────────────────────────────────────────────

export type AgentTurnResult =
  | { status: 'completed'; text: string }
  | { status: 'waiting_confirmation'; confirmationId: string; prompt: string }
  | { status: 'failed'; reason: string };

// ── runAgentTurnInput ─────────────────────────────────────────────

export interface RunAgentTurnInput {
  agentId: string;
  sessionId: string;
  traceId: string;
  messages: AgentMessage[];
  model: ChatModel;
  tools: ToolDefinition[];
  safety: SafetyEvaluator;
  store: StateStore;
  audit: AuditLog;
  limits: {
    maxTurnIterations: number;
    toolTimeoutSeconds: number;
    confirmationTimeoutMinutes: number;
  };
  toolContext: ToolContext;
}

// ── Helpers ───────────────────────────────────────────────────────

const TIMEOUT_SENTINEL = Symbol('tool-timeout');

function isTimeoutError(err: unknown): boolean {
  return err === TIMEOUT_SENTINEL;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  const timer = new Promise<never>((_resolve, reject) =>
    setTimeout(() => reject(TIMEOUT_SENTINEL), ms),
  );
  return Promise.race([promise, timer]);
}

function makeModelTools(tools: ToolDefinition[]): Array<{
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}> {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

function findTool(tools: ToolDefinition[], name: string): ToolDefinition | undefined {
  return tools.find((t) => t.name === name);
}

function writeTrace(
  audit: AuditLog,
  input: RunAgentTurnInput,
  eventType: string,
  summary: string,
  data?: Record<string, unknown>,
): void {
  audit.append({
    ts: new Date().toISOString(),
    category: 'trace',
    eventType,
    agentId: input.agentId,
    sessionId: input.sessionId,
    traceId: input.traceId,
    summary,
    data,
  });
}

// ── executeTool ────────────────────────────────────────────────────

/**
 * Executes a tool with the given safety decision.
 *
 * - deny: returns a textual result without calling the executor.
 * - allow: calls the executor with timeout protection.
 *   Returns the result text, or a timeout text if execution exceeds the limit.
 *   On executor error, returns error text.
 *
 * Returns an object with the tool result text and an optional 'outcome' for tracing.
 */
async function executeTool(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
  decision: SafetyDecision,
  timeoutMs: number,
): Promise<{ text: string; outcome: 'executed' | 'denied' | 'timeout' | 'error' }> {
  if (decision.action === 'deny') {
    return {
      text: `Tool "${tool.name}" execution denied: ${decision.reason}`,
      outcome: 'denied',
    };
  }

  // action === 'allow': execute with timeout
  const effectiveTimeoutMs = tool.timeoutMs ?? timeoutMs;

  try {
    const result = await withTimeout(tool.executor(args, ctx), effectiveTimeoutMs);
    return { text: result.content, outcome: 'executed' };
  } catch (err) {
    if (isTimeoutError(err)) {
      return {
        text: `Tool "${tool.name}" timed out after ${effectiveTimeoutMs}ms`,
        outcome: 'timeout',
      };
    }
    // Tool executor threw an error
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      text: `Tool "${tool.name}" error: ${errorMessage}`,
      outcome: 'error',
    };
  }
}

// ── isModelTimeoutError ────────────────────────────────────────────

function isModelTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'ModelTimeoutError';
}

// ── runAgentTurn ──────────────────────────────────────────────────

/**
 * Runs the agent tool-calling loop for a single turn.
 *
 * The loop:
 * 1. Calls the model with the current messages.
 * 2. If the model returns a plain message → completed.
 * 3. If the model returns tool calls:
 *    a. For each tool call, evaluate safety.
 *    b. If safety is 'deny', add a tool result with deny info.
 *    c. If safety is 'confirm', create a confirmation and return waiting_confirmation.
 *    d. If safety is 'allow', execute the tool with timeout, add the tool result.
 *    e. Continue to the next iteration (step 1) with updated messages.
 * 4. If maxTurnIterations is exceeded → failed.
 * 5. If model times out or fails → failed with trace.
 */
export async function runAgentTurn(input: RunAgentTurnInput): Promise<AgentTurnResult> {
  const { agentId, sessionId, traceId, model, tools, safety, store, audit, limits, toolContext } = input;

  // Working copy of messages that grows with tool results across iterations
  const currentMessages: AgentMessage[] = [...input.messages];
  const modelTools = makeModelTools(tools);
  const toolTimeoutMs = limits.toolTimeoutSeconds * 1000;

  let iteration = 0;

  while (iteration < limits.maxTurnIterations) {
    iteration++;

    // Write turn summary trace
    writeTrace(
      audit,
      input,
      'turn_summary',
      `Turn iteration ${iteration}/${limits.maxTurnIterations}`,
      { iteration, messageCount: currentMessages.length },
    );

    // --- Call model ---
    let output: ModelTurnOutput;
    try {
      output = await model.complete({
        messages: currentMessages,
        tools: modelTools.length > 0 ? modelTools : [],
      });
    } catch (err: unknown) {
      if (isModelTimeoutError(err)) {
        writeTrace(
          audit,
          input,
          'model.timeout',
          `Model call timed out on iteration ${iteration}`,
          { iteration, timeoutMs: (err as ModelTimeoutError).timeoutMs },
        );
        return { status: 'failed', reason: 'Model call timed out' };
      }
      if (err instanceof ModelCallError) {
        writeTrace(
          audit,
          input,
          'model.error',
          `Model call failed: ${err.message}`,
          { iteration, code: err.code, status: err.status },
        );
        return { status: 'failed', reason: `Model error: ${err.message}` };
      }
      // Unexpected error — rethrow
      throw err;
    }

    // --- Plain message: done ---
    if (output.kind === 'message') {
      // Persist assistant message
      store.appendMessage({
        agentId,
        sessionId,
        role: 'assistant',
        content: output.content,
      });

      writeTrace(
        audit,
        input,
        'turn_complete',
        `Turn completed in ${iteration} iteration(s)`,
        { iteration, outputKind: 'message' },
      );

      return { status: 'completed', text: output.content };
    }

    // --- Tool calls: process each ---
    const assistantContent = output.content ?? '';

    // Persist assistant message with tool call intent
    store.appendMessage({
      agentId,
      sessionId,
      role: 'assistant',
      content: assistantContent || `[tool calls: ${output.calls.map((c) => c.name).join(', ')}]`,
    });

    for (const call of output.calls) {
      const tool = findTool(tools, call.name);
      if (!tool) {
        // Tool not found — add error result
        const errorText = `Tool "${call.name}" not found in registered tools`;
        currentMessages.push({
          role: 'tool',
          content: errorText,
          toolCallId: call.id,
          name: call.name,
        });
        writeTrace(
          audit,
          input,
          'tool.not_found',
          errorText,
          { toolCallId: call.id, toolName: call.name },
        );
        continue;
      }

      // Evaluate safety
      const decision = safety.evaluate(tool);

      // Handle decision
      if (decision.action === 'confirm') {
        // Create confirmation and return waiting_confirmation
        const expiresAt = new Date(
          Date.now() + limits.confirmationTimeoutMinutes * 60 * 1000,
        ).toISOString();

        const params = JSON.stringify(call.arguments);
        const message = `Confirm execution of tool "${call.name}"?`;

        const conf = store.createConfirmation({
          agentId,
          sessionId,
          toolCallId: call.id,
          toolName: call.name,
          parameters: params,
          message,
          expiresAt,
        });

        writeTrace(
          audit,
          input,
          'tool.confirm',
          `Tool "${call.name}" requires confirmation`,
          {
            toolCallId: call.id,
            toolName: call.name,
            confirmationId: conf.id,
            preview: decision.reason,
          },
        );

        return {
          status: 'waiting_confirmation',
          confirmationId: conf.id,
          prompt: decision.preview,
        };
      }

      // Execute tool (for both 'allow' and 'deny' decisions)
      const result = await executeTool(
        tool,
        call.arguments,
        toolContext,
        decision,
        toolTimeoutMs,
      );

      // Add tool result to messages for next model turn
      currentMessages.push({
        role: 'tool',
        content: result.text,
        toolCallId: call.id,
        name: call.name,
      });

      // Write trace based on outcome
      const traceEventType = `tool.${result.outcome}`;
      writeTrace(
        audit,
        input,
        traceEventType,
        `Tool "${call.name}" ${result.outcome}`,
        {
          toolCallId: call.id,
          toolName: call.name,
        },
      );
    }

    // Continue loop — next iteration will call model with updated messages
  }

  // Exceeded max iterations
  writeTrace(
    audit,
    input,
    'max_iterations_exceeded',
    `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
    { maxTurnIterations: limits.maxTurnIterations, iterations: iteration },
  );

  return {
    status: 'failed',
    reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
  };
}

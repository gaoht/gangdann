import type { AgentMessage, ModelTurnOutput, ToolCallRequest, TokenUsage } from './protocol.js';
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
  | { status: 'completed'; text: string; usage?: TokenUsage }
  | { status: 'waiting_confirmation'; confirmationId: string; prompt: string; usage?: TokenUsage }
  | { status: 'failed'; reason: string; usage?: TokenUsage };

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
  /** Progress callback: sends intermediate tool call/result to the channel */
  sendProgress?: (text: string) => void;
  /** CLI inline confirmation callback. Called when a tool requires confirmation
   * and no approvers are configured (LocalReplChannel). Return true to allow. */
  confirmInline?: (params: { toolName: string; args: Record<string, unknown> }) => Promise<boolean>;
  /** Streaming token callback. Every text_delta from the model fires this. */
  onToken?: (delta: string, kind?: 'thinking') => void;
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

function makeModelTools(tools: ToolDefinition[]) {
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function findTool(tools: ToolDefinition[], name: string): ToolDefinition | undefined {
  return tools.find((t) => t.name === name);
}

function writeTrace(
  audit: AuditLog,
  input: RunAgentTurnInput,
  opts: { eventType: string; summary: string; data?: Record<string, unknown>; level?: 'debug' | 'info' | 'warn' | 'error' },
): void {
  audit.append({
    ts: new Date().toISOString(),
    category: 'trace',
    level: opts.level ?? 'debug',
    eventType: opts.eventType,
    agentId: input.agentId,
    sessionId: input.sessionId,
    traceId: input.traceId,
    summary: opts.summary,
    data: opts.data,
  });
}

/** Write a conversation-level event to the session JSONL. */
function writeConv(
  audit: AuditLog,
  input: RunAgentTurnInput,
  eventType: string,
  summary: string,
): void {
  audit.append({
    ts: new Date().toISOString(),
    category: 'conversation',
    eventType,
    agentId: input.agentId,
    sessionId: input.sessionId,
    summary,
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
  const totalUsage: TokenUsage = { prompt: 0, completion: 0, total: 0, cached: 0 };

  while (iteration < limits.maxTurnIterations) {
    iteration++;

    // Write turn summary trace
    writeTrace(audit, input, { eventType: 'turn_summary', summary: `Turn iteration ${iteration}/${limits.maxTurnIterations}`, data: { iteration, messageCount: currentMessages.length, thinking: 'enabled' } });

    // --- Call model ---
    let output: ModelTurnOutput;
    try {
      output = await model.complete({
        messages: currentMessages,
        tools: modelTools.length > 0 ? modelTools : [],
      });

      // Log thinking/reasoning usage if model returned it
      const thinkingLen = (output as any).reasoning?.length ?? 0;
      if (thinkingLen > 0) {
        writeTrace(audit, input, { eventType: 'model.thinking', summary: `Model thought for ~${thinkingLen} chars`, data: { thinkingChars: thinkingLen }, level: 'debug' });
      }
    } catch (err: unknown) {
      if (isModelTimeoutError(err)) {
        writeTrace(audit, input, { eventType: 'model.timeout', summary: `Model call timed out on iteration ${iteration}`, data: { iteration, timeoutMs: (err as ModelTimeoutError).timeoutMs }, level: 'error' });
        return { status: 'failed', reason: 'Model call timed out', usage: totalUsage };
      }
      if (err instanceof ModelCallError) {
        writeTrace(audit, input, { eventType: 'model.error', summary: `Model call failed: ${err.message}`, data: { iteration, code: err.code, status: err.status }, level: 'error' });
        return { status: 'failed', reason: `Model error: ${err.message}`, usage: totalUsage };
      }
      // Unexpected error — rethrow
      throw err;
    }

    // Accumulate usage
    if (output.usage) {
      totalUsage.prompt += output.usage.prompt;
      totalUsage.completion += output.usage.completion;
      totalUsage.total += output.usage.total;
      totalUsage.cached = (totalUsage.cached ?? 0) + (output.usage.cached ?? 0);
    }

    // --- Plain message: done ---
    if (output.kind === 'message') {
      store.appendMessage({ agentId, sessionId, role: 'assistant', content: output.content });
      writeTrace(audit, input, { eventType: 'turn_complete', summary: `Turn completed in ${iteration} iteration(s)`, data: { iteration, outputKind: 'message' } });
      return { status: 'completed', text: output.content, usage: totalUsage };
    }

    // --- Tool calls: process each ---
    const assistantContent = output.content ?? '';

    // Add assistant message with tool_calls to the conversation (MUST come before tool results)
    currentMessages.push({
      role: 'assistant',
      content: assistantContent || `[tool calls: ${output.calls.map((c) => c.name).join(', ')}]`,
      tool_calls: output.calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    });

    // Persist assistant message
    store.appendMessage({
      agentId,
      sessionId,
      role: 'assistant',
      content: assistantContent || `[tool calls: ${output.calls.map((c) => c.name).join(', ')}]`,
    });

    for (const call of output.calls) {
      const tool = findTool(tools, call.name);
      if (!tool) {
        const errorText = `Tool "${call.name}" not found in registered tools`;
        currentMessages.push({
          role: 'tool',
          content: errorText,
          toolCallId: call.id,
          name: call.name,
        });
        writeTrace(audit, input, { eventType: 'tool.not_found', summary: errorText, data: { toolCallId: call.id, toolName: call.name } });
        writeConv(audit, input, 'tool_call', `🔧 ${call.name}(${JSON.stringify(call.arguments)})`);
        writeConv(audit, input, 'tool_result', `❌ ${errorText}`);
        input.sendProgress?.(`🔧 ${call.name}: ❌ ${errorText}`);
        continue;
      }

      // Evaluate safety
      const decision = safety.evaluate(tool);

      // Log tool call request to conversation
      const callSummary = `🔧 ${call.name}(${JSON.stringify(call.arguments)})`;
      writeConv(audit, input, 'tool_call', callSummary);
      input.sendProgress?.(callSummary);

      // Handle decision
      if (decision.action === 'confirm') {
        // CLI mode: confirm inline without blocking the turn
        if (input.confirmInline) {
          const approved = await input.confirmInline({ toolName: call.name, args: call.arguments as Record<string, unknown> });
          if (approved) {
            writeConv(audit, input, 'tool_result', `✅ ${call.name}: confirmed inline`);
            input.sendProgress?.(`✅ ${call.name}: 已确认`);
          } else {
            const denyText = `Tool "${call.name}" rejected by user`;
            currentMessages.push({
              role: 'tool',
              content: denyText,
              toolCallId: call.id,
              name: call.name,
            });
            writeConv(audit, input, 'tool_result', `🚫 ${call.name}: ${denyText}`);
            input.sendProgress?.(`🚫 ${call.name}: 已拒绝`);
            writeTrace(audit, input, { eventType: 'tool.denied', summary: denyText, data: { toolCallId: call.id, toolName: call.name } });
            continue; // skip execution, continue loop
          }
        } else {
          // Feishu mode: persist confirmation and wait for external resolution
          writeConv(audit, input, 'tool_result', `⏳ 等待确认: ${decision.reason}`);
          input.sendProgress?.(`⏳ ${call.name}: 等待确认`);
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

          writeTrace(audit, input, { eventType: 'tool.confirm', summary: `Tool "${call.name}" requires confirmation`, data: { toolCallId: call.id, toolName: call.name, confirmationId: conf.id, preview: decision.reason }, level: 'info' });

          return { usage: totalUsage,
            status: 'waiting_confirmation',
            confirmationId: conf.id,
            prompt: decision.preview,
          };
        }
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

      // Tool results are ephemeral within a turn. They are NOT persisted to SQLite
      // because the stored assistant message lacks tool_calls metadata, which would
      // cause a "role 'tool' must follow role 'assistant' with 'tool_calls'" error
      // when loaded in the next turn.

      // Write to session JSONL and trace
      const icon = result.outcome === 'executed' ? '✅' : result.outcome === 'denied' ? '🚫' : result.outcome === 'timeout' ? '⏰' : '💥';
      writeConv(audit, input, 'tool_result', `${icon} ${call.name}: ${result.text}`);
      const traceEventType = `tool.${result.outcome}`;
      writeTrace(audit, input, { eventType: traceEventType, summary: `Tool "${call.name}" ${result.outcome}`, data: { toolCallId: call.id, toolName: call.name, resultPreview: result.text.slice(0, 200) }, level: result.outcome === 'error' ? 'error' : result.outcome === 'timeout' ? 'warn' : 'debug' });
      input.sendProgress?.(`${icon} ${call.name}: ${result.outcome === 'executed' ? '完成' : result.outcome}`);
    }

    // --- Wrap-up on last iteration ---
    // Don't let the model call tools on the last turn — force a final answer.
    if (iteration === limits.maxTurnIterations - 1) {
      currentMessages.push({
        role: 'user',
        content: '<system-reminder>You have reached the maximum number of tool call iterations. Do NOT call any more tools. Summarize what you have found so far and provide a complete answer to the user\'s original question based on the information you already have. If you don\'t have enough data, clearly state what is missing.</system-reminder>',
      });
      continue; // loop back — last iteration, no tools this time
    }

    // Last iteration: call model with ZERO tools, forcing a text response
    if (iteration === limits.maxTurnIterations) {
      try {
        writeTrace(audit, input, { eventType: 'turn_summary', summary: `Turn iteration ${iteration}/${limits.maxTurnIterations} (final, no tools)`, data: { iteration } });
        const finalOutput = await model.complete({
          messages: currentMessages,
          tools: [], // no tools — force text response
        });

        if (finalOutput.usage) {
          totalUsage.prompt += finalOutput.usage.prompt;
          totalUsage.completion += finalOutput.usage.completion;
          totalUsage.total += finalOutput.usage.total;
          totalUsage.cached = (totalUsage.cached ?? 0) + (finalOutput.usage.cached ?? 0);
        }

        if (finalOutput.kind === 'message') {
          store.appendMessage({ agentId, sessionId, role: 'assistant', content: finalOutput.content });
          writeTrace(audit, input, { eventType: 'turn_complete', summary: `Turn completed in ${iteration} iteration(s) (wrapped up at limit)`, data: { iteration, outputKind: 'message' } });
          return { status: 'completed', text: finalOutput.content, usage: totalUsage };
        }

        // Even if model tried to call tools on the last turn, use whatever text it produced
        const fallbackText = finalOutput.content ?? '(No response)';
        store.appendMessage({ agentId, sessionId, role: 'assistant', content: fallbackText });
        return { status: 'completed', text: fallbackText, usage: totalUsage };
      } catch (err: unknown) {
        writeTrace(audit, input, { eventType: 'turn_complete', summary: `Last-iteration model call failed after max iterations`, data: { iteration }, level: 'error' });
        return {
          status: 'failed',
          reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations}) — final call failed`, usage: totalUsage,
        };
      }
    }

    // Continue loop — next iteration will call model with updated messages
  }

  // Should not reach here (handled in the loop), but safety net
  writeTrace(audit, input, { eventType: 'max_iterations_exceeded', summary: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`, data: { maxTurnIterations: limits.maxTurnIterations, iterations: iteration }, level: 'warn' });

  return {
    status: 'failed',
    reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`, usage: totalUsage,
  };
}

/**
 * Streaming version of runAgentTurn.
 *
 * Same tool-calling loop as runAgentTurn, but uses model.stream() instead of
 * model.complete(). Every text_delta from every iteration is forwarded to
 * input.onToken so the CLI can render tokens in real time.
 *
 * Tool calls are still accumulated and processed synchronously between
 * stream iterations — streaming is per-model-call, not end-to-end.
 */
export async function runAgentTurnStream(
  input: RunAgentTurnInput & { onToken: (delta: string, kind?: 'thinking') => void },
): Promise<AgentTurnResult> {
  const { agentId, sessionId, traceId, model, tools, safety, store, audit, limits, toolContext, onToken } = input;

  const currentMessages: AgentMessage[] = [...input.messages];
  const modelTools = makeModelTools(tools);
  const toolTimeoutMs = limits.toolTimeoutSeconds * 1000;

  let iteration = 0;
  const totalUsage: TokenUsage = { prompt: 0, completion: 0, total: 0, cached: 0 };

  while (iteration < limits.maxTurnIterations) {
    iteration++;

    writeTrace(audit, input, {
      eventType: 'turn_summary',
      summary: `Turn iteration ${iteration}/${limits.maxTurnIterations}`,
      data: { iteration, messageCount: currentMessages.length, thinking: 'enabled' },
    });

    // ── Stream from model ──────────────────────────────────
    const collectedTexts: string[] = [];
    const collectedCalls: ToolCallRequest[] = [];
    let streamUsage: TokenUsage | undefined;

    try {
      for await (const event of model.stream({
        messages: currentMessages,
        tools: modelTools.length > 0 ? modelTools : [],
      })) {
        if (event.type === 'text_delta') {
          collectedTexts.push(event.delta);
          onToken(event.delta, event.kind);
        }
        if (event.type === 'tool_call') {
          const call = event.call as ToolCallRequest;
          if (call.name) {
            collectedCalls.push(call);
          }
        }
        if (event.type === 'done') {
          streamUsage = event.usage;
        }
      }
    } catch (err: unknown) {
      if (isModelTimeoutError(err)) {
        writeTrace(audit, input, {
          eventType: 'model.timeout',
          summary: `Model call timed out on iteration ${iteration}`,
          data: { iteration, timeoutMs: (err as ModelTimeoutError).timeoutMs },
          level: 'error',
        });
        return { status: 'failed', reason: 'Model call timed out', usage: totalUsage };
      }
      if (err instanceof ModelCallError) {
        writeTrace(audit, input, {
          eventType: 'model.error',
          summary: `Model call failed: ${err.message}`,
          data: { iteration, code: err.code, status: err.status },
          level: 'error',
        });
        return { status: 'failed', reason: `Model error: ${err.message}`, usage: totalUsage };
      }
      throw err;
    }

    if (streamUsage) {
      totalUsage.prompt += streamUsage.prompt;
      totalUsage.completion += streamUsage.completion;
      totalUsage.total += streamUsage.total;
      totalUsage.cached = (totalUsage.cached ?? 0) + (streamUsage.cached ?? 0);
    }

    const outputContent = collectedTexts.join('');

    // ── Plain message: done ─────────────────────────────────
    if (collectedCalls.length === 0) {
      store.appendMessage({ agentId, sessionId, role: 'assistant', content: outputContent });
      writeTrace(audit, input, {
        eventType: 'turn_complete',
        summary: `Turn completed in ${iteration} iteration(s)`,
        data: { iteration, outputKind: 'message' },
      });
      return { status: 'completed', text: outputContent, usage: totalUsage };
    }

    // ── Tool calls: process each ────────────────────────────
    currentMessages.push({
      role: 'assistant',
      content: outputContent || `[tool calls: ${collectedCalls.map((c) => c.name).join(', ')}]`,
      tool_calls: collectedCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    });

    store.appendMessage({
      agentId,
      sessionId,
      role: 'assistant',
      content: outputContent || `[tool calls: ${collectedCalls.map((c) => c.name).join(', ')}]`,
    });

    for (const call of collectedCalls) {
      const tool = findTool(tools, call.name);
      if (!tool) {
        const errorText = `Tool "${call.name}" not found in registered tools`;
        currentMessages.push({
          role: 'tool',
          content: errorText,
          toolCallId: call.id,
          name: call.name,
        });
        writeTrace(audit, input, {
          eventType: 'tool.not_found',
          summary: errorText,
          data: { toolCallId: call.id, toolName: call.name },
        });
        writeConv(audit, input, 'tool_call', `🔧 ${call.name}(${JSON.stringify(call.arguments)})`);
        writeConv(audit, input, 'tool_result', `❌ ${errorText}`);
        input.sendProgress?.(`\n🔧 ${call.name}: ❌ ${errorText}`);
        continue;
      }

      const decision = safety.evaluate(tool);
      const callSummary = `\n🔧 ${call.name}(${JSON.stringify(call.arguments)})`;
      writeConv(audit, input, 'tool_call', callSummary.trim());
      input.sendProgress?.(callSummary);

      if (decision.action === 'confirm') {
        if (input.confirmInline) {
          const approved = await input.confirmInline({ toolName: call.name, args: call.arguments as Record<string, unknown> });
          if (approved) {
            writeConv(audit, input, 'tool_result', `✅ ${call.name}: confirmed inline`);
            input.sendProgress?.(`✅ ${call.name}: 已确认`);
          } else {
            const denyText = `Tool "${call.name}" rejected by user`;
            currentMessages.push({
              role: 'tool',
              content: denyText,
              toolCallId: call.id,
              name: call.name,
            });
            writeConv(audit, input, 'tool_result', `🚫 ${call.name}: ${denyText}`);
            input.sendProgress?.(`🚫 ${call.name}: 已拒绝`);
            writeTrace(audit, input, {
              eventType: 'tool.denied',
              summary: denyText,
              data: { toolCallId: call.id, toolName: call.name },
            });
            continue;
          }
        } else {
          writeConv(audit, input, 'tool_result', `⏳ 等待确认: ${decision.reason}`);
          input.sendProgress?.(`⏳ ${call.name}: 等待确认`);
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

          writeTrace(audit, input, {
            eventType: 'tool.confirm',
            summary: `Tool "${call.name}" requires confirmation`,
            data: { toolCallId: call.id, toolName: call.name, confirmationId: conf.id, preview: decision.reason },
            level: 'info',
          });

          return {
            usage: totalUsage,
            status: 'waiting_confirmation',
            confirmationId: conf.id,
            prompt: decision.preview,
          };
        }
      }

      const result = await executeTool(tool, call.arguments, toolContext, decision, toolTimeoutMs);

      currentMessages.push({
        role: 'tool',
        content: result.text,
        toolCallId: call.id,
        name: call.name,
      });

      const icon = result.outcome === 'executed' ? '✅' : result.outcome === 'denied' ? '🚫' : result.outcome === 'timeout' ? '⏰' : '💥';
      writeConv(audit, input, 'tool_result', `${icon} ${call.name}: ${result.text}`);
      const traceEventType = `tool.${result.outcome}`;
      writeTrace(audit, input, {
        eventType: traceEventType,
        summary: `Tool "${call.name}" ${result.outcome}`,
        data: { toolCallId: call.id, toolName: call.name, resultPreview: result.text.slice(0, 200) },
        level: result.outcome === 'error' ? 'error' : result.outcome === 'timeout' ? 'warn' : 'debug',
      });
      input.sendProgress?.(`${icon} ${call.name}: ${result.outcome === 'executed' ? '完成' : result.outcome}`);
    }

    // ── Wrap-up on last iteration ───────────────────────────
    if (iteration === limits.maxTurnIterations - 1) {
      currentMessages.push({
        role: 'user',
        content: '<system-reminder>You have reached the maximum number of tool call iterations. Do NOT call any more tools. Summarize what you have found so far and provide a complete answer to the user\'s original question based on the information you already have. If you don\'t have enough data, clearly state what is missing.</system-reminder>',
      });
      continue;
    }

    if (iteration === limits.maxTurnIterations) {
      try {
        writeTrace(audit, input, {
          eventType: 'turn_summary',
          summary: `Turn iteration ${iteration}/${limits.maxTurnIterations} (final, no tools)`,
          data: { iteration },
        });
        const finalOutput = await model.complete({
          messages: currentMessages,
          tools: [],
        });

        if (finalOutput.usage) {
          totalUsage.prompt += finalOutput.usage.prompt;
          totalUsage.completion += finalOutput.usage.completion;
          totalUsage.total += finalOutput.usage.total;
          totalUsage.cached = (totalUsage.cached ?? 0) + (finalOutput.usage.cached ?? 0);
        }

        if (finalOutput.kind === 'message') {
          store.appendMessage({ agentId, sessionId, role: 'assistant', content: finalOutput.content });
          writeTrace(audit, input, {
            eventType: 'turn_complete',
            summary: `Turn completed in ${iteration} iteration(s) (wrapped up at limit)`,
            data: { iteration, outputKind: 'message' },
          });
          return { status: 'completed', text: finalOutput.content, usage: totalUsage };
        }

        const fallbackText = finalOutput.content ?? '(No response)';
        store.appendMessage({ agentId, sessionId, role: 'assistant', content: fallbackText });
        return { status: 'completed', text: fallbackText, usage: totalUsage };
      } catch (err: unknown) {
        writeTrace(audit, input, {
          eventType: 'turn_complete',
          summary: `Last-iteration model call failed after max iterations`,
          data: { iteration },
          level: 'error',
        });
        return {
          status: 'failed',
          reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations}) — final call failed`,
          usage: totalUsage,
        };
      }
    }
  }

  writeTrace(audit, input, {
    eventType: 'max_iterations_exceeded',
    summary: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
    data: { maxTurnIterations: limits.maxTurnIterations, iterations: iteration },
    level: 'warn',
  });

  return {
    status: 'failed',
    reason: `Exceeded maximum turn iterations (${limits.maxTurnIterations})`,
    usage: totalUsage,
  };
}

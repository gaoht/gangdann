import type { Database } from 'sql.js';
import { randomUUID } from 'node:crypto';

import type { InboundEnvelope, ChannelPort } from './channel.js';
import { resolveSessionForInbound } from './sessions.js';
import { SessionInbox } from './inbox.js';
import { WorkerLocks, type WorkerHandle } from './worker-locks.js';
import { runAgentTurn, runAgentTurnStream, type AgentTurnResult, type StateStore } from '../agent/loop.js';
import { appendMessage, listMessages, createConfirmation } from '../common/database.js';
import type { AuditLog } from '../common/audit.js';
import { buildSystemPrompt } from '../agent/prompt.js';
import type { AgentMessage } from '../agent/protocol.js';
import type { ChatModel } from '../model/provider.js';
import type { ToolDefinition, ToolContext } from '../tools/tools.js';
import type { SafetyEvaluator } from '../tools/safety.js';
import { LocalReplChannel } from './local-channel.js';

// ── RuntimeLimits ─────────────────────────────────────────────────

export interface RuntimeLimits {
  maxTurnIterations: number;
  toolTimeoutSeconds: number;
  confirmationTimeoutMinutes: number;
}

// ── AgentRuntime ──────────────────────────────────────────────────

/**
 * AgentRuntime orchestrates the agent lifecycle for a single process:
 *
 *   receive inbound
 *     → persist message + audit
 *     → try to acquire per-session worker lock
 *         (acquired) → start one-turn worker (fire-and-forget)
 *         (busy)     → enqueue to session inbox (no concurrent worker)
 *
 * Worker lifecycle:
 *   start → drain inbox batch → runAgentTurn → send reply → release lock
 *
 * Turn result → channel action mapping:
 *   - completed            → channel.sendText()
 *   - waiting_confirmation → channel.sendConfirmation()
 *   - failed               → channel.sendText() with error reason
 *
 * Lock is released in a `finally` block — on complete, fail, or
 * confirmation the slot is freed for the next inbound message.
 */
import type { TokenUsage } from '../agent/protocol.js';

export class AgentRuntime {
  private channel: ChannelPort | null = null;
  private readonly inboxes: Map<string, SessionInbox>;
  private readonly sessionUsage = new Map<string, TokenUsage>();
  private lastResolvedSessionId: string | null = null;

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly locks: WorkerLocks,
    private readonly model: ChatModel,
    private readonly tools: ToolDefinition[],
    private readonly safety: SafetyEvaluator,
    private readonly toolContext: ToolContext,
    private readonly limits: RuntimeLimits = {
      maxTurnIterations: 15,
      toolTimeoutSeconds: 30,
      confirmationTimeoutMinutes: 5,
    },
    inboxes?: Map<string, SessionInbox>,
    /** CLI inline confirmation callback. When provided, confirms via prompt instead of DB+Feishu. */
    private readonly confirmInline?: (params: { toolName: string; args: Record<string, unknown> }) => Promise<boolean>,
    private readonly streamEnabled: boolean = false,
  ) {
    this.inboxes = inboxes ?? new Map();
  }

  // ── Channel binding ──────────────────────────────────────────

  /** Attach a channel: registers the inbound handler and starts the channel. */
  attachChannel(channel: ChannelPort): void {
    this.channel = channel;
    channel.onInbound((envelope) => this.handleInbound(envelope));
  }

  /** Returns cumulative token usage for the last handled session. */
  /** Returns cumulative token usage for the last handled session. */
  getLastSessionUsage(): TokenUsage {
    if (!this.lastResolvedSessionId) return { prompt: 0, completion: 0, total: 0, cached: 0 };
    return this.getSessionUsageById(this.lastResolvedSessionId);
  }

  private getSessionUsageById(id: string): TokenUsage {
    return this.sessionUsage.get(id) ?? { prompt: 0, completion: 0, total: 0, cached: 0 };
  }

  /** Accumulates token usage for a session across turns. */
  private addSessionUsage(sessionId: string, usage: TokenUsage): void {
    const acc = this.getSessionUsageById(sessionId);
    acc.prompt += usage.prompt;
    acc.completion += usage.completion;
    acc.total += usage.total;
    acc.cached = (acc.cached ?? 0) + (usage.cached ?? 0);
    this.sessionUsage.set(sessionId, acc);
  }

  // ── Inbound handling ─────────────────────────────────────────

  /**
   * Handle an inbound message envelope.
   *
   * 1. Resolve (create or reuse) session.
   * 2. Persist the user message to the messages table.
   * 3. Write a conversation audit event.
   * 4. Try to acquire the per-session worker lock:
   *    - Acquired → fire a one-turn worker (do NOT await).
   *    - Busy     → enqueue to the session inbox.
   */
  async handleInbound(envelope: InboundEnvelope): Promise<void> {
    // 1. Resolve session
    const session = resolveSessionForInbound(this.db, envelope);

    // Log session creation when it switches
    if (session.id !== this.lastResolvedSessionId) {
      this.audit.append({
        ts: new Date().toISOString(),
        category: 'conversation',
        eventType: 'session.created',
        agentId: envelope.agentId,
        sessionId: session.id,
        summary: `Session started (external: ${envelope.externalSessionId})`,
      });
    }
    this.lastResolvedSessionId = session.id;

    // 2. Persist message
    appendMessage(this.db, {
      agentId: envelope.agentId,
      sessionId: session.id,
      role: 'user',
      content: envelope.text,
      externalMessageId: envelope.externalMessageId,
    });

    // 3. Audit conversation
    this.audit.append({
      ts: new Date().toISOString(),
      category: 'conversation',
      eventType: 'message.received',
      agentId: envelope.agentId,
      sessionId: session.id,
      summary: `Received: ${envelope.text}`,
    });

    // 4. Acquire or enqueue
    const handle = this.locks.acquire(envelope.agentId, session.id);

    if (handle) {
      this.audit.append({
        ts: new Date().toISOString(), category: 'trace', level: 'info',
        eventType: 'worker_acquired', agentId: envelope.agentId, sessionId: session.id,
        summary: `Worker acquired, starting turn`,
      });
      // No active worker for this session — start one (fire-and-forget)
      this.runWorker(handle, session.id, envelope).catch((err) => {
        this.audit.append({
          ts: new Date().toISOString(), category: 'trace', level: 'error',
          eventType: 'worker_crashed', agentId: envelope.agentId, sessionId: session.id,
          summary: `Worker crashed: ${err instanceof Error ? err.message : String(err)}`,
        });
        console.error('Worker failed:', err);
        this.channel?.sendText({
          agentId: envelope.agentId,
          sessionId: session.id,
          text: `Error: Worker crashed — ${err instanceof Error ? err.message : String(err)}`,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      });
    } else {
      this.audit.append({
        ts: new Date().toISOString(), category: 'trace', level: 'debug',
        eventType: 'message_queued', agentId: envelope.agentId, sessionId: session.id,
        summary: `Worker busy, message queued`,
      });
      // Active worker exists — enqueue to inbox
      let inbox = this.inboxes.get(session.id);
      if (!inbox) {
        inbox = new SessionInbox();
        this.inboxes.set(session.id, inbox);
      }
      inbox.enqueue(envelope);
    }
  }

  // ── Worker ───────────────────────────────────────────────────

  private async runWorker(
    handle: WorkerHandle,
    sessionId: string,
    envelope: InboundEnvelope,
  ): Promise<void> {
    try {
      // 1. Drain inbox (collect any messages that arrived while a previous worker was busy)
      const inbox = this.inboxes.get(sessionId);
      if (inbox) {
        inbox.drain();
      }

      // 2. Build message context
      // 2a. System prompt (built-in rules + agent.md + skills listing + memory)
      const systemPrompt = buildSystemPrompt({
        agentId: envelope.agentId,
        workspaceRoot: this.toolContext.workspaceRoot,
        db: this.db,
        sessionId,
      });

      this.audit.append({
        ts: new Date().toISOString(), category: 'trace', level: 'debug',
        eventType: 'system_prompt', agentId: envelope.agentId, sessionId,
        summary: systemPrompt.slice(0, 500),
      });

      // 2b. Recent messages from the DB
      const messageRecords = listMessages(this.db, envelope.agentId, sessionId, 100);
      const messages: AgentMessage[] = [
        { role: 'system', content: systemPrompt },
        ...messageRecords.map((r) => ({
          role: r.role as AgentMessage['role'],
          content: r.content,
          toolCallId: r.toolCallId ?? undefined,
          name: r.toolName ?? undefined,
        })),
      ];

      // 3. Create StateStore adapter backed by the database
      const store: StateStore = {
        appendMessage: (input) => appendMessage(this.db, input),
        createConfirmation: (input) => createConfirmation(this.db, input),
      };

      // 4. Generate a trace identifier for this turn
      const traceId = randomUUID();

      // 5. Run the agent turn — streaming for local, non-streaming for Feishu
      const isLocal = this.channel instanceof LocalReplChannel;
      const useStream = isLocal && this.streamEnabled;
      let result: AgentTurnResult;
      let firstChunk = true;

      if (useStream) {
        result = await runAgentTurnStream({
          agentId: envelope.agentId,
          sessionId,
          traceId,
          messages,
          model: this.model,
          tools: this.tools,
          safety: this.safety,
          store,
          audit: this.audit,
          limits: this.limits,
          toolContext: this.toolContext,
          sendProgress: (text) => {
            this.channel?.sendProgress?.({
              agentId: envelope.agentId,
              sessionId,
              text,
            });
          },
          confirmInline: this.confirmInline,
          onToken: (delta) => {
            this.channel?.sendTextChunk?.({
              agentId: envelope.agentId,
              sessionId,
              chunk: delta,
              startNewMessage: firstChunk,
            });
            firstChunk = false;
          },
        });
      } else {
        result = await runAgentTurn({
          agentId: envelope.agentId,
          sessionId,
          traceId,
          messages,
          model: this.model,
          tools: this.tools,
          safety: this.safety,
          store,
          audit: this.audit,
          limits: this.limits,
          toolContext: this.toolContext,
          sendProgress: (text) => {
            this.channel?.sendProgress?.({
              agentId: envelope.agentId,
              sessionId,
              text,
            });
          },
          confirmInline: this.confirmInline,
        });
      }

      // 6. Dispatch result to channel
      if (!this.channel) return;

      if (result.status === 'completed') {
        this.audit.append({
          ts: new Date().toISOString(),
          category: 'conversation',
          eventType: 'message.sent',
          agentId: envelope.agentId,
          sessionId,
          summary: `Assistant: ${result.text}`,
        });
        if (result.usage) {
          this.audit.append({
            ts: new Date().toISOString(), category: 'trace', level: 'info',
            eventType: 'token_usage', agentId: envelope.agentId, sessionId,
            summary: `${result.usage.total} tokens (prompt=${result.usage.prompt}, completion=${result.usage.completion}${result.usage.cached ? `, cached=${result.usage.cached}` : ''})`,
          });
          // Accumulate per-session usage
          this.addSessionUsage(sessionId, result.usage);
        }
        // Non-streaming path: deliver full text via sendTextChunk so display is unified
        if (!useStream) {
          await this.channel.sendTextChunk?.({
            agentId: envelope.agentId,
            sessionId,
            chunk: result.text,
            startNewMessage: true,
          });
        }
        // Notify channel that the turn is complete (streaming already printed tokens)
        await this.channel.sendText({
          agentId: envelope.agentId,
          sessionId,
          text: result.text,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      } else if (result.status === 'waiting_confirmation') {
        this.audit.append({
          ts: new Date().toISOString(),
          category: 'conversation',
          eventType: 'confirmation.prompt',
          agentId: envelope.agentId,
          sessionId,
          summary: `Confirmation: ${result.prompt}`,
        });
        await this.channel.sendConfirmation({
          agentId: envelope.agentId,
          sessionId,
          text: result.prompt,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      } else {
        // failed
        this.audit.append({
          ts: new Date().toISOString(),
          category: 'conversation',
          eventType: 'message.error',
          agentId: envelope.agentId,
          sessionId,
          summary: `Error: ${result.reason}`,
        });
        await this.channel.sendText({
          agentId: envelope.agentId,
          sessionId,
          text: `Error: ${result.reason}`,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      }
    } finally {
      // 7. Release the worker lock — always, regardless of outcome
      this.locks.release(handle);
      this.audit.append({
        ts: new Date().toISOString(), category: 'trace', level: 'debug',
        eventType: 'worker_released', agentId: envelope.agentId, sessionId,
        summary: 'Worker lock released',
      });
    }
  }
}

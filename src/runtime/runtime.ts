import type { Database } from 'sql.js';
import { randomUUID } from 'node:crypto';

import type { InboundEnvelope, ChannelPort } from './channel.js';
import { resolveSessionForInbound } from './sessions.js';
import { SessionInbox } from './inbox.js';
import { WorkerLocks, type WorkerHandle } from './worker-locks.js';
import { runAgentTurn, type StateStore } from '../agent/loop.js';
import { appendMessage, listMessages, createConfirmation } from '../common/database.js';
import type { AuditLog } from '../common/audit.js';
import type { AgentMessage } from '../agent/protocol.js';
import type { ChatModel } from '../model/provider.js';
import type { ToolDefinition, ToolContext } from '../tools/tools.js';
import type { SafetyEvaluator } from '../tools/safety.js';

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
export class AgentRuntime {
  private channel: ChannelPort | null = null;
  private readonly inboxes: Map<string, SessionInbox>;

  constructor(
    private readonly db: Database,
    private readonly audit: AuditLog,
    private readonly locks: WorkerLocks,
    private readonly model: ChatModel,
    private readonly tools: ToolDefinition[],
    private readonly safety: SafetyEvaluator,
    private readonly toolContext: ToolContext,
    private readonly limits: RuntimeLimits = {
      maxTurnIterations: 10,
      toolTimeoutSeconds: 30,
      confirmationTimeoutMinutes: 5,
    },
    inboxes?: Map<string, SessionInbox>,
  ) {
    this.inboxes = inboxes ?? new Map();
  }

  // ── Channel binding ──────────────────────────────────────────

  /** Attach a channel: registers the inbound handler and starts the channel. */
  attachChannel(channel: ChannelPort): void {
    this.channel = channel;
    channel.onInbound((envelope) => this.handleInbound(envelope));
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
      summary: `Received: ${envelope.text.slice(0, 100)}`,
    });

    // 4. Acquire or enqueue
    const handle = this.locks.acquire(envelope.agentId, session.id);

    if (handle) {
      // No active worker for this session — start one (fire-and-forget)
      this.runWorker(handle, session.id, envelope).catch((err) => {
        console.error('Worker failed:', err);
      });
    } else {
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

      // 2. Build message context from the DB
      const messageRecords = listMessages(this.db, envelope.agentId, sessionId, 100);
      const messages: AgentMessage[] = messageRecords.map((r) => ({
        role: r.role as AgentMessage['role'],
        content: r.content,
        toolCallId: r.toolCallId ?? undefined,
        name: r.toolName ?? undefined,
      }));

      // 3. Create StateStore adapter backed by the database
      const store: StateStore = {
        appendMessage: (input) => appendMessage(this.db, input),
        createConfirmation: (input) => createConfirmation(this.db, input),
      };

      // 4. Generate a trace identifier for this turn
      const traceId = randomUUID();

      // 5. Run the agent turn
      const result = await runAgentTurn({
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
      });

      // 6. Dispatch result to channel
      if (!this.channel) return;

      if (result.status === 'completed') {
        await this.channel.sendText({
          agentId: envelope.agentId,
          sessionId,
          text: result.text,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      } else if (result.status === 'waiting_confirmation') {
        await this.channel.sendConfirmation({
          agentId: envelope.agentId,
          sessionId,
          text: result.prompt,
          replyToExternalMessageId: envelope.externalMessageId,
        });
      } else {
        // failed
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
    }
  }
}

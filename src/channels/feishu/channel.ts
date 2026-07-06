import type { InboundEnvelope, ChannelPort } from "../../runtime/channel.js";
import type { FeishuAdapter } from "./adapter.js";
import { parseFeishuEvent } from "./events.js";
import { formatFeishuText } from "./messages.js";

/**
 * FeishuChannel wires a FeishuAdapter to the runtime's ChannelPort
 * contract.
 *
 * ## Event routing
 *
 *  - `p2p` messages   → `channel: 'feishu_dm'`
 *  - `group` messages  → `channel: 'feishu_group'` (only when bot is
 *    @mentioned; silently ignored otherwise)
 *
 * ## agentId binding
 *
 * The `agentId` is fixed at construction time.  The channel does **not**
 * inspect the event's `app_id` header — each channel instance belongs
 * to exactly one agent.  Cross-agent routing is performed by the
 * runtime (or a channel manager) mounting a separate channel per agent.
 *
 * ## Deduplication
 *
 * Duplicate `message_id` values are silently dropped.  The dedup set
 * is in-memory; it is reset on `stop()`.
 */
export class FeishuChannel implements ChannelPort {
  private inboundHandler:
    | ((message: InboundEnvelope) => Promise<void>)
    | null = null;

  private seenMessageIds = new Set<string>();
  private started = false;

  /** Maps Feishu message_id to chat_id for outbound routing. */
  private chatByMessageId = new Map<string, string>();

  private readonly agentId: string;
  private readonly appId: string;
  private readonly botOpenId: string;
  private readonly adapter: FeishuAdapter;

  constructor(opts: {
    agentId: string;
    appId: string;
    botOpenId: string;
    adapter: FeishuAdapter;
  }) {
    this.agentId = opts.agentId;
    this.appId = opts.appId;
    this.botOpenId = opts.botOpenId;
    this.adapter = opts.adapter;
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  async start(): Promise<void> {
    await this.adapter.start(async (event: unknown) => {
      await this.handleEvent(event);
    });
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.seenMessageIds.clear();
    this.chatByMessageId.clear();
    await this.adapter.stop();
  }

  // ── Inbound handler registration ───────────────────────────────

  onInbound(handler: (message: InboundEnvelope) => Promise<void>): void {
    this.inboundHandler = handler;
  }

  // ── Event processing ───────────────────────────────────────────

  private async handleEvent(event: unknown): Promise<void> {
    if (!this.started) return;

    const parsed = parseFeishuEvent(event, this.botOpenId);
    if (!parsed) return;

    // Deduplicate by message_id
    if (this.seenMessageIds.has(parsed.messageId)) return;
    this.seenMessageIds.add(parsed.messageId);

    // Store chat_id → message_id mapping for outbound routing
    this.chatByMessageId.set(parsed.messageId, parsed.chatId);

    const envelope: InboundEnvelope = {
      agentId: this.agentId,
      channel: parsed.channel,
      externalSessionId: parsed.chatId,
      externalMessageId: parsed.messageId,
      text: parsed.text,
      senderUserId: parsed.senderOpenId,
      raw: event,
    };

    if (this.inboundHandler) {
      await this.inboundHandler(envelope);
    }
  }

  // ── Outbound ───────────────────────────────────────────────────

  async sendText(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    const chatId =
      (input.replyToExternalMessageId
        ? this.chatByMessageId.get(input.replyToExternalMessageId)
        : undefined) ?? input.sessionId;
    await this.adapter.sendText({
      chatId,
      text: formatFeishuText(input.text),
      replyToMessageId: input.replyToExternalMessageId,
    });
  }

  async sendProgress(input: {
    agentId: string;
    sessionId: string;
    text: string;
  }): Promise<void> {
    // Tool progress — send as a compact text message
    await this.adapter.sendText({
      chatId: input.sessionId,
      text: formatFeishuText(input.text),
    });
  }

  async sendConfirmation(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    const chatId =
      (input.replyToExternalMessageId
        ? this.chatByMessageId.get(input.replyToExternalMessageId)
        : undefined) ?? input.sessionId;
    await this.adapter.sendText({
      chatId,
      text: formatFeishuText(input.text),
      replyToMessageId: input.replyToExternalMessageId,
    });
  }

  async sendTextChunk(_input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    startNewMessage?: boolean;
    kind?: 'thinking';
  }): Promise<void> {
    // Streaming not yet implemented for Feishu
  }
}

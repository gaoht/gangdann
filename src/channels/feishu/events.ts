import type { ChannelKind } from "../../runtime/channel.js";

// ── Event shape (Lark / Feishu v2.0 event schema) ─────────────────

/**
 * Minimal structural typing for `im.message.receive_v1` events
 * received from a Feishu WebSocket or webhook.
 *
 * All fields are optional in the type so the parser can safely
 * guard against missing or malformed payloads at runtime.
 */
interface FeishuMessageEvent {
  schema?: string;
  header?: {
    event_id?: string;
    event_type?: string;
    app_id?: string;
  };
  event?: {
    sender?: {
      sender_id?: {
        open_id?: string;
        union_id?: string;
      };
    };
    message?: {
      message_id?: string;
      root_id?: string;
      parent_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      mentions?: Array<{
        key?: string;
        id?: { open_id?: string };
        name?: string;
      }>;
    };
  };
}

// ── Parsed result ────────────────────────────────────────────────

export interface ParsedInbound {
  channel: "feishu_dm" | "feishu_group";
  messageId: string;
  chatId: string;
  text: string;
  senderOpenId?: string;
}

// ── Parser ───────────────────────────────────────────────────────

/**
 * Parse a raw Feishu WebSocket event into a structured inbound
 * descriptor, or return `null` when the event should be ignored:
 *
 *  - Not an `im.message.receive_v1` event
 *  - Group chat message where the bot is **not** @mentioned
 *  - Missing required fields (message_id, chat_id, content, etc.)
 */
export function parseFeishuEvent(
  event: unknown,
  botOpenId: string,
): ParsedInbound | null {
  if (typeof event !== "object" || event === null) return null;

  const raw = event as FeishuMessageEvent;

  // Only handle IM receive events
  if (raw.header?.event_type !== "im.message.receive_v1") return null;

  const msg = raw.event?.message;
  if (!msg) return null;

  const messageId = msg.message_id;
  const chatId = msg.chat_id;
  const chatType = msg.chat_type;
  const contentRaw = msg.content;

  if (!messageId || !chatId || !chatType || !contentRaw) return null;

  // Parse content JSON to extract plain text
  let text: string;
  try {
    const parsed = JSON.parse(contentRaw) as { text?: string };
    text = parsed.text ?? "";
  } catch {
    return null; // unparsable content
  }

  // Determine channel kind and whether to route
  let channel: "feishu_dm" | "feishu_group";
  if (chatType === "p2p") {
    channel = "feishu_dm";
  } else if (chatType === "group") {
    // Only route group messages where the bot is @mentioned
    const mentions = msg.mentions ?? [];
    const isBotMentioned = mentions.some(
      (m) => m.id?.open_id === botOpenId,
    );
    if (!isBotMentioned) return null;
    channel = "feishu_group";
  } else {
    // Unknown chat_type — ignore
    return null;
  }

  const senderOpenId = raw.event?.sender?.sender_id?.open_id ?? undefined;

  return { channel, messageId, chatId, text, senderOpenId };
}

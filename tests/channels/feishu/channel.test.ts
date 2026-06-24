import { describe, expect, it, beforeEach } from "vitest";
import type { InboundEnvelope } from "../../../src/runtime/channel.js";
import type { FeishuAdapter } from "../../../src/channels/feishu/adapter.js";
import { FeishuChannel } from "../../../src/channels/feishu/channel.js";

// ── Fake adapter ────────────────────────────────────────────────────

class FakeFeishuAdapter implements FeishuAdapter {
  private onEvent: ((event: unknown) => Promise<void>) | null = null;
  sentMessages: Array<{
    chatId: string;
    text: string;
    replyToMessageId?: string;
  }> = [];
  started = false;
  stopped = false;

  async start(
    onEvent: (event: unknown) => Promise<void>,
  ): Promise<void> {
    this.started = true;
    this.onEvent = onEvent;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.onEvent = null;
  }

  async sendText(input: {
    chatId: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<void> {
    this.sentMessages.push(input);
  }

  async inject(event: unknown): Promise<void> {
    if (this.onEvent) {
      await this.onEvent(event);
    }
  }
}

// ── Event builders ──────────────────────────────────────────────────

interface EventOpts {
  appId: string;
  messageId: string;
  chatId: string;
  text: string;
  senderOpenId?: string;
}

function dmEvent(opts: EventOpts) {
  return {
    schema: "2.0",
    header: {
      event_id: "evt-" + opts.messageId,
      event_type: "im.message.receive_v1",
      app_id: opts.appId,
    },
    event: {
      sender: {
        sender_id: {
          open_id: opts.senderOpenId ?? "ou_user1",
        },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: opts.text }),
      },
    },
  };
}

function groupEvent(opts: EventOpts & { mentionedOpenIds?: string[] }) {
  return {
    schema: "2.0",
    header: {
      event_id: "evt-" + opts.messageId,
      event_type: "im.message.receive_v1",
      app_id: opts.appId,
    },
    event: {
      sender: {
        sender_id: {
          open_id: opts.senderOpenId ?? "ou_user1",
        },
      },
      message: {
        message_id: opts.messageId,
        chat_id: opts.chatId,
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: opts.text }),
        mentions: (opts.mentionedOpenIds ?? []).map((openId) => ({
          key: "@_user_1",
          id: { open_id: openId },
          name: "TestUser",
        })),
      },
    },
  };
}

// ── Tests ───────────────────────────────────────────────────────────

describe("FeishuChannel (fake adapter)", () => {
  let adapter: FakeFeishuAdapter;
  let channel: FeishuChannel;

  const AGENT_ID = "agent-ops";
  const APP_ID = "cli_9f8a7b6c5d";
  const BOT_OPEN_ID = "ou_bot123";

  beforeEach(() => {
    adapter = new FakeFeishuAdapter();
    channel = new FeishuChannel({
      agentId: AGENT_ID,
      appId: APP_ID,
      botOpenId: BOT_OPEN_ID,
      adapter,
    });
  });

  // ── 1. DM event → InboundEnvelope with channel: 'feishu_dm' ────

  describe("DM event routing", () => {
    it("converts a p2p message to an InboundEnvelope with channel 'feishu_dm'", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      const event = dmEvent({
        appId: APP_ID,
        messageId: "om_dm001",
        chatId: "oc_dm_chat1",
        text: "Hello bot!",
        senderOpenId: "ou_user42",
      });

      await adapter.inject(event);

      expect(envelopes).toHaveLength(1);
      const env = envelopes[0];
      expect(env.agentId).toBe(AGENT_ID);
      expect(env.channel).toBe("feishu_dm");
      expect(env.text).toBe("Hello bot!");
      expect(env.senderUserId).toBe("ou_user42");
      expect(env.externalMessageId).toBe("om_dm001");
      expect(env.externalSessionId).toBe("oc_dm_chat1");
      expect(env.raw).toBe(event);
    });
  });

  // ── 2. Group event with/without @mentions ──────────────────────

  describe("Group event routing with @mentions", () => {
    it("routes a group message when the bot is mentioned", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      const event = groupEvent({
        appId: APP_ID,
        messageId: "om_group001",
        chatId: "oc_group_chat1",
        text: "@Bot help me",
        senderOpenId: "ou_user99",
        mentionedOpenIds: [BOT_OPEN_ID, "ou_other_user"],
      });

      await adapter.inject(event);

      expect(envelopes).toHaveLength(1);
      const env = envelopes[0];
      expect(env.agentId).toBe(AGENT_ID);
      expect(env.channel).toBe("feishu_group");
      expect(env.text).toBe("@Bot help me");
      expect(env.senderUserId).toBe("ou_user99");
      expect(env.externalMessageId).toBe("om_group001");
      expect(env.externalSessionId).toBe("oc_group_chat1");
    });

    it("ignores a group message when the bot is NOT mentioned", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      const event = groupEvent({
        appId: APP_ID,
        messageId: "om_group002",
        chatId: "oc_group_chat2",
        text: "just chatting among humans",
        senderOpenId: "ou_user99",
        mentionedOpenIds: ["ou_other_user"],
      });

      await adapter.inject(event);

      // No envelope should be produced — bot was not mentioned
      expect(envelopes).toHaveLength(0);
    });

    it("ignores a group message with empty mentions", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      const event = groupEvent({
        appId: APP_ID,
        messageId: "om_group003",
        chatId: "oc_group_chat3",
        text: "hello group",
        senderOpenId: "ou_user99",
        mentionedOpenIds: [],
      });

      await adapter.inject(event);

      expect(envelopes).toHaveLength(0);
    });
  });

  // ── 3. appId → fixed agentId (no cross-agent routing) ─────────

  describe("appId to agentId binding", () => {
    it("maps appId to the fixed agentId from construction, not from the event", async () => {
      // The channel is constructed with a specific agentId/appId pair.
      // Even if the event carries a different app_id, the channel
      // uses the agentId from construction — no dynamic routing.
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      // Inject an event with a DIFFERENT app_id
      const event = dmEvent({
        appId: "cli_OTHER_APP",
        messageId: "om_dm002",
        chatId: "oc_other_chat",
        text: "should route to fixed agent",
        senderOpenId: "ou_user42",
      });

      await adapter.inject(event);

      // The channel should still route to the agentId it was constructed with
      expect(envelopes).toHaveLength(1);
      expect(envelopes[0].agentId).toBe(AGENT_ID);
      // The externalSessionId should reflect the chatId, not the appId
      expect(envelopes[0].externalSessionId).toBe("oc_other_chat");
    });
  });

  // ── 4. Two bots → two agents → separate sessions ──────────────

  describe("Multi-agent isolation", () => {
    it("routes events from different appIds to different agents and sessions", async () => {
      // Agent A
      const adapterA = new FakeFeishuAdapter();
      const channelA = new FeishuChannel({
        agentId: "agent-sre",
        appId: "cli_app_sre",
        botOpenId: "ou_bot_sre",
        adapter: adapterA,
      });

      // Agent B
      const adapterB = new FakeFeishuAdapter();
      const channelB = new FeishuChannel({
        agentId: "agent-devops",
        appId: "cli_app_devops",
        botOpenId: "ou_bot_devops",
        adapter: adapterB,
      });

      const envelopesA: InboundEnvelope[] = [];
      const envelopesB: InboundEnvelope[] = [];

      channelA.onInbound(async (env) => { envelopesA.push(env); });
      channelB.onInbound(async (env) => { envelopesB.push(env); });

      await channelA.start();
      await channelB.start();

      // Send DM to agent A
      await adapterA.inject(dmEvent({
        appId: "cli_app_sre",
        messageId: "om_a1",
        chatId: "oc_chat_a",
        text: "incident: disk full",
        senderOpenId: "ou_user1",
      }));

      // Send DM to agent B
      await adapterB.inject(dmEvent({
        appId: "cli_app_devops",
        messageId: "om_b1",
        chatId: "oc_chat_b",
        text: "deploy: staging environment",
        senderOpenId: "ou_user2",
      }));

      // Agent A receives its message
      expect(envelopesA).toHaveLength(1);
      expect(envelopesA[0].agentId).toBe("agent-sre");
      expect(envelopesA[0].channel).toBe("feishu_dm");
      expect(envelopesA[0].text).toBe("incident: disk full");
      expect(envelopesA[0].externalSessionId).toBe("oc_chat_a");

      // Agent B receives its message
      expect(envelopesB).toHaveLength(1);
      expect(envelopesB[0].agentId).toBe("agent-devops");
      expect(envelopesB[0].channel).toBe("feishu_dm");
      expect(envelopesB[0].text).toBe("deploy: staging environment");
      expect(envelopesB[0].externalSessionId).toBe("oc_chat_b");

      // Sessions are different
      expect(envelopesA[0].externalSessionId).not.toBe(
        envelopesB[0].externalSessionId,
      );
    });
  });

  // ── 5. Duplicate message_id dedup ──────────────────────────────

  describe("Message deduplication", () => {
    it("ignores a message with a duplicate message_id", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();

      const event = dmEvent({
        appId: APP_ID,
        messageId: "om_dup_001",
        chatId: "oc_chat_dup",
        text: "Hello first time",
      });

      // First delivery — should produce an envelope
      await adapter.inject(event);
      expect(envelopes).toHaveLength(1);

      // Second delivery of the SAME message_id — should be deduped
      await adapter.inject(event);
      expect(envelopes).toHaveLength(1);
    });

    it("dedup works independently per channel instance", async () => {
      const envelopes1: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes1.push(env);
      });
      await channel.start();

      // Another channel with different agent
      const adapter2 = new FakeFeishuAdapter();
      const channel2 = new FeishuChannel({
        agentId: "agent-other",
        appId: "cli_other",
        botOpenId: "ou_other_bot",
        adapter: adapter2,
      });
      const envelopes2: InboundEnvelope[] = [];
      channel2.onInbound(async (env) => {
        envelopes2.push(env);
      });
      await channel2.start();

      // Same message_id sent to two different channels
      // (each channel has its own dedup set)
      const event1 = dmEvent({
        appId: APP_ID,
        messageId: "om_shared_id",
        chatId: "oc_chat1",
        text: "msg1",
      });
      const event2 = dmEvent({
        appId: "cli_other",
        messageId: "om_shared_id",
        chatId: "oc_chat2",
        text: "msg2",
      });

      await adapter.inject(event1);
      await adapter2.inject(event2);

      expect(envelopes1).toHaveLength(1);
      expect(envelopes2).toHaveLength(1);
    });
  });

  // ── 6. sendText() → adapter.sendText() ─────────────────────────

  describe("sendText() delegation", () => {
    it("delegates sendText to the adapter with correct parameters", async () => {
      await channel.start();

      await channel.sendText({
        agentId: AGENT_ID,
        sessionId: "oc_dm_chat1",
        text: "I will help with that.",
        replyToExternalMessageId: "om_dm001",
      });

      expect(adapter.sentMessages).toHaveLength(1);
      expect(adapter.sentMessages[0].chatId).toBe("oc_dm_chat1");
      expect(adapter.sentMessages[0].text).toBe("I will help with that.");
      expect(adapter.sentMessages[0].replyToMessageId).toBe("om_dm001");
    });

    it("sendText works without a replyToExternalMessageId", async () => {
      await channel.start();

      await channel.sendText({
        agentId: AGENT_ID,
        sessionId: "oc_chat_abc",
        text: "Standalone message",
      });

      expect(adapter.sentMessages).toHaveLength(1);
      expect(adapter.sentMessages[0].chatId).toBe("oc_chat_abc");
      expect(adapter.sentMessages[0].text).toBe("Standalone message");
      expect(adapter.sentMessages[0].replyToMessageId).toBeUndefined();
    });

    it("records multiple sendText calls in order", async () => {
      await channel.start();

      await channel.sendText({
        agentId: AGENT_ID,
        sessionId: "oc_chat_x",
        text: "First reply",
      });
      await channel.sendText({
        agentId: AGENT_ID,
        sessionId: "oc_chat_x",
        text: "Second reply",
      });

      expect(adapter.sentMessages).toHaveLength(2);
      expect(adapter.sentMessages[0].text).toBe("First reply");
      expect(adapter.sentMessages[1].text).toBe("Second reply");
    });
  });

  // ── 7. sendConfirmation() must be implemented ──────────────────

  describe("sendConfirmation()", () => {
    it("delegates sendConfirmation to adapter.sendText with reply linkage", async () => {
      await channel.start();

      await channel.sendConfirmation({
        agentId: AGENT_ID,
        sessionId: "oc_chat_confirm",
        text: "Let me think about that...",
        replyToExternalMessageId: "om_req_42",
      });

      expect(adapter.sentMessages).toHaveLength(1);
      expect(adapter.sentMessages[0].chatId).toBe("oc_chat_confirm");
      expect(adapter.sentMessages[0].text).toBe("Let me think about that...");
      expect(adapter.sentMessages[0].replyToMessageId).toBe("om_req_42");
    });

    it("sends confirmation without a replyToExternalMessageId", async () => {
      await channel.start();

      await channel.sendConfirmation({
        agentId: AGENT_ID,
        sessionId: "oc_chat_c2",
        text: "Processing...",
      });

      expect(adapter.sentMessages).toHaveLength(1);
      expect(adapter.sentMessages[0].chatId).toBe("oc_chat_c2");
      expect(adapter.sentMessages[0].text).toBe("Processing...");
      expect(adapter.sentMessages[0].replyToMessageId).toBeUndefined();
    });
  });

  // ── Lifecycle ──────────────────────────────────────────────────

  describe("lifecycle", () => {
    it("start() calls adapter.start()", async () => {
      expect(adapter.started).toBe(false);
      await channel.start();
      expect(adapter.started).toBe(true);
    });

    it("stop() calls adapter.stop() and prevents further events", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();
      await channel.stop();
      expect(adapter.stopped).toBe(true);

      // After stop, events should not be processed
      const event = dmEvent({
        appId: APP_ID,
        messageId: "om_post_stop",
        chatId: "oc_post_stop",
        text: "after stop",
      });
      await adapter.inject(event);
      expect(envelopes).toHaveLength(0);
    });
  });
});

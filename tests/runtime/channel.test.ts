import { describe, expect, it, beforeEach } from "vitest";
import type {
  InboundEnvelope,
  ChannelPort,
  StreamingReplyPort,
} from "../../src/runtime/channel.js";
import { LocalReplChannel } from "../../src/runtime/local-channel.js";

describe("ChannelPort contract", () => {
  let channel: LocalReplChannel;

  beforeEach(() => {
    channel = new LocalReplChannel();
  });

  describe("InboundEnvelope via inject()", () => {
    it("produces an InboundEnvelope when inject('hello') is called", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();
      await channel.inject("hello", { senderUserId: "user-1" });
      expect(envelopes).toHaveLength(1);
      expect(envelopes[0].text).toBe("hello");
      expect(envelopes[0].senderUserId).toBe("user-1");
    });

    it("envelope contains expected fields with correct defaults", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();
      await channel.inject("test message");
      const env = envelopes[0];
      expect(env.agentId).toBe("default");
      expect(env.channel).toBe("local_repl");
      expect(env.externalSessionId).toBe("local:default:0");
      expect(env.externalMessageId).toMatch(/^local:/);
      expect(env.text).toBe("test message");
      expect(env.raw).toBeUndefined();
      expect(env.senderUserId).toBeUndefined();
    });

    it("respects agentId passed via options", async () => {
      const envelopes: InboundEnvelope[] = [];
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();
      await channel.inject("msg", { agentId: "my-agent" });
      const env = envelopes[0];
      expect(env.agentId).toBe("my-agent");
      expect(env.externalSessionId).toBe("local:my-agent:0");
    });

    it("passes raw data through when provided", async () => {
      const envelopes: InboundEnvelope[] = [];
      const rawPayload = { foo: 42, bar: "baz" };
      channel.onInbound(async (env) => {
        envelopes.push(env);
      });
      await channel.start();
      await channel.inject("msg", { raw: rawPayload });
      expect(envelopes[0].raw).toEqual(rawPayload);
    });
  });

  describe("sendText()", () => {
    it("collects sent text replies for test inspection", async () => {
      await channel.start();
      await channel.sendText({
        agentId: "agent-1",
        sessionId: "local:agent-1",
        text: "Hello, world!",
        replyToExternalMessageId: "local:msg-1",
      });
      const replies = channel.getSentTexts();
      expect(replies).toHaveLength(1);
      expect(replies[0].text).toBe("Hello, world!");
      expect(replies[0].agentId).toBe("agent-1");
      expect(replies[0].replyToExternalMessageId).toBe("local:msg-1");
    });

    it("records multiple replies in order", async () => {
      await channel.start();
      await channel.sendText({
        agentId: "a",
        sessionId: "s",
        text: "first",
      });
      await channel.sendText({
        agentId: "a",
        sessionId: "s",
        text: "second",
      });
      const replies = channel.getSentTexts();
      expect(replies).toHaveLength(2);
      expect(replies[0].text).toBe("first");
      expect(replies[1].text).toBe("second");
    });
  });

  describe("sendConfirmation()", () => {
    it("is required and records confirmation messages", async () => {
      await channel.start();
      await channel.sendConfirmation({
        agentId: "agent-1",
        sessionId: "local:agent-1",
        text: "Processing your request...",
        replyToExternalMessageId: "local:msg-99",
      });
      const confirmations = channel.getSentConfirmations();
      expect(confirmations).toHaveLength(1);
      expect(confirmations[0].text).toBe("Processing your request...");
      expect(confirmations[0].agentId).toBe("agent-1");
      expect(confirmations[0].sessionId).toBe("local:agent-1");
      expect(confirmations[0].replyToExternalMessageId).toBe("local:msg-99");
    });

    it("sends confirmation with minimal required fields", async () => {
      await channel.start();
      await channel.sendConfirmation({
        agentId: "a",
        sessionId: "s",
        text: "OK",
      });
      const confirmations = channel.getSentConfirmations();
      expect(confirmations).toHaveLength(1);
      expect(confirmations[0].text).toBe("OK");
      // replyToExternalMessageId should be undefined when not given
      expect(confirmations[0].replyToExternalMessageId).toBeUndefined();
    });
  });

  describe("lifecycle", () => {
    it("start() initializes the channel and stop() tears it down", async () => {
      await channel.start();
      // Channel should accept messages after start
      await channel.inject("during session");
      await channel.stop();
      // After stop, inject should throw
      await expect(channel.inject("after stop")).rejects.toThrow();
    });

    it("throws when inject is called before start", async () => {
      await expect(channel.inject("too early")).rejects.toThrow();
    });
  });
});

describe("streaming reply port type check", () => {
  it("exports StreamingReplyPort as a type (compile-time check)", () => {
    // This test just verifies the type is importable at runtime.
    // Actual streaming is not wired in MVP.
    const srp: StreamingReplyPort = {
      agentId: "test",
      sessionId: "s",
      externalMessageId: "m",
      textChunk: "partial",
      final: false,
    };
    expect(srp.textChunk).toBe("partial");
    expect(srp.final).toBe(false);
  });
});

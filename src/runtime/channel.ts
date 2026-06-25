export type ChannelKind = "local_repl" | "feishu_dm" | "feishu_group";

export interface InboundEnvelope {
  agentId: string;
  channel: ChannelKind;
  externalSessionId: string;
  externalMessageId: string;
  senderUserId?: string;
  text: string;
  raw?: unknown;
}

export interface ChannelPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  onInbound(
    handler: (message: InboundEnvelope) => Promise<void>,
  ): void;
  sendText(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void>;
  /** Tool-call progress. CLI shows inline without line break; Feishu uses separate card. */
  sendProgress(input: {
    agentId: string;
    sessionId: string;
    text: string;
  }): Promise<void>;
  sendConfirmation(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void>;
}

/** Reserved for future streaming replies. Not wired in MVP. */
export interface StreamingReplyPort {
  agentId: string;
  sessionId: string;
  externalMessageId: string;
  textChunk: string;
  final: boolean;
}

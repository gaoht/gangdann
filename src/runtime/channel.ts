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
  /** Streaming text chunk. CLI prints to stdout immediately; Feishu no-ops for now. */
  sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    /** True on the first chunk of a new model response (prints prefix). */
    startNewMessage?: boolean;
    /** Thinking/reasoning chunks are rendered dimmed. */
    kind?: 'thinking';
  }): Promise<void>;
}

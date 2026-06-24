import type { InboundEnvelope, ChannelPort, ChannelKind } from "./channel.js";

interface SentText {
  agentId: string;
  sessionId: string;
  text: string;
  replyToExternalMessageId?: string;
}

interface SentConfirmation {
  agentId: string;
  sessionId: string;
  text: string;
  replyToExternalMessageId?: string;
}

let nextMessageSeq = 1;

function nextMessageId(prefix: string): string {
  const seq = nextMessageSeq++;
  const ts = Date.now();
  return `${prefix}:${ts}-${seq}`;
}

export interface InjectOptions {
  agentId?: string;
  senderUserId?: string;
  raw?: unknown;
}

export class LocalReplChannel implements ChannelPort {
  readonly channel: ChannelKind = "local_repl";
  private started = false;
  private inboundHandler: ((msg: InboundEnvelope) => Promise<void>) | null =
    null;
  private sentTexts: SentText[] = [];
  private sentConfirmations: SentConfirmation[] = [];
  private sessions = new Map<string, string>(); // sessionId -> agentId

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
  }

  onInbound(
    handler: (message: InboundEnvelope) => Promise<void>,
  ): void {
    this.inboundHandler = handler;
  }

  async inject(
    text: string,
    opts: InjectOptions = {},
  ): Promise<void> {
    if (!this.started) {
      throw new Error("Channel not started. Call start() before inject().");
    }
    const agentId = opts.agentId ?? "default";
    const externalSessionId = `local:${agentId}`;
    const externalMessageId = nextMessageId(`local:${agentId}`);

    // Track session
    if (!this.sessions.has(externalSessionId)) {
      this.sessions.set(externalSessionId, agentId);
    }

    const envelope: InboundEnvelope = {
      agentId,
      channel: this.channel,
      externalSessionId,
      externalMessageId,
      text,
    };

    if (opts.senderUserId !== undefined) {
      envelope.senderUserId = opts.senderUserId;
    }
    if (opts.raw !== undefined) {
      envelope.raw = opts.raw;
    }

    if (this.inboundHandler) {
      await this.inboundHandler(envelope);
    }
  }

  async sendText(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    if (!this.started) {
      throw new Error("Channel not started. Call start() before sendText().");
    }
    this.sentTexts.push({
      agentId: input.agentId,
      sessionId: input.sessionId,
      text: input.text,
      replyToExternalMessageId: input.replyToExternalMessageId,
    });
  }

  async sendConfirmation(input: {
    agentId: string;
    sessionId: string;
    text: string;
    replyToExternalMessageId?: string;
  }): Promise<void> {
    if (!this.started) {
      throw new Error(
        "Channel not started. Call start() before sendConfirmation().",
      );
    }
    this.sentConfirmations.push({
      agentId: input.agentId,
      sessionId: input.sessionId,
      text: input.text,
      replyToExternalMessageId: input.replyToExternalMessageId,
    });
  }

  getSentTexts(): ReadonlyArray<SentText> {
    return this.sentTexts;
  }

  getSentConfirmations(): ReadonlyArray<SentConfirmation> {
    return this.sentConfirmations;
  }
}

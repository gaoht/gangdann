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

const activeSessions = new Map<string, string>(); // externalSessionId -> agentId
let nextMessageSeq = 1;

function shorten(text: string, max = 120): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

function nextMessageId(prefix: string): string {
  const seq = nextMessageSeq++;
  const ts = Date.now();
  return `${prefix}:${ts}-${seq}`;
}

export interface InjectOptions {
  agentId?: string;
  senderUserId?: string;
  raw?: unknown;
  /** 覆盖默认 session，传空字符串也视为新 session。不传则复用上一次的 session */
  sessionSuffix?: string;
}

export class LocalReplChannel implements ChannelPort {
  readonly channel: ChannelKind = "local_repl";
  private started = false;
  private inboundHandler: ((msg: InboundEnvelope) => Promise<void>) | null =
    null;
  private sentTexts: SentText[] = [];
  private sentConfirmations: SentConfirmation[] = [];
  private sessions = new Map<string, string>(); // sessionId -> agentId
  private _chunked = false;
  private _prevKind?: 'thinking' | 'content';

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

  private currentSessionSuffix = '0';

  async inject(
    text: string,
    opts: InjectOptions = {},
  ): Promise<void> {
    if (!this.started) {
      throw new Error("Channel not started. Call start() before inject().");
    }
    const agentId = opts.agentId ?? "default";

    // sessionSuffix 控制创建新 session。不传则复用上一次的。传了则使用新的。
    if (opts.sessionSuffix !== undefined) {
      this.currentSessionSuffix = opts.sessionSuffix;
    }

    const externalSessionId = `local:${agentId}:${this.currentSessionSuffix}`;
    const externalMessageId = nextMessageId(`local:${agentId}`);

    // Track session
    if (!activeSessions.has(externalSessionId)) {
      activeSessions.set(externalSessionId, agentId);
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
    // If no chunks were streamed, display full text here (non-streaming path)
    if (!this._chunked) {
      process.stdout.write(`\n💬 ${input.text}`);
    }
    // Ensure ANSI attributes are reset after streaming (thinking may leave dim/italic on)
    if (this._prevKind === 'thinking') {
      process.stdout.write('\x1b[0m');
    }
    this._chunked = false;
    this._prevKind = undefined;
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

  async sendProgress(input: {
    agentId: string;
    sessionId: string;
    text: string;
  }): Promise<void> {
    // Write directly to console — do NOT add to sentTexts (which would
    // fool the CLI polling loop into thinking the turn is complete).
    process.stdout.write(`\r\x1b[K${shorten(input.text)}\n`);
  }

  async sendTextChunk(input: {
    agentId: string;
    sessionId: string;
    chunk: string;
    startNewMessage?: boolean;
    kind?: 'thinking';
  }): Promise<void> {
    if (!this.started) {
      throw new Error("Channel not started. Call start() before sendTextChunk().");
    }
    if (input.startNewMessage) {
      process.stdout.write('\n');
      this._prevKind = undefined;
    }
    this._chunked = true;

    const curKind = input.kind ?? 'content';
    if (curKind !== this._prevKind) {
      if (curKind === 'thinking') {
        // Transition to thinking: header + dim+italic
        if (this._prevKind !== undefined) process.stdout.write('\n');
        process.stdout.write('※ \x1b[2;3m');
      } else if (curKind === 'content') {
        // Transition to content: reset thinking style if needed, otherwise just header
        if (this._prevKind === 'thinking') {
          process.stdout.write('\x1b[0m\n💬 ');
        } else if (this._prevKind === undefined) {
          process.stdout.write('💬 ');
        }
      }
      this._prevKind = curKind;
    }

    process.stdout.write(input.chunk);
  }

  getSentTexts(): ReadonlyArray<SentText> {
    return this.sentTexts;
  }

  getSentConfirmations(): ReadonlyArray<SentConfirmation> {
    return this.sentConfirmations;
  }
}

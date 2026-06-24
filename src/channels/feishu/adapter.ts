/**
 * FeishuAdapter abstracts the Feishu/Lark SDK's real-time messaging
 * capabilities behind a minimal interface so that channels can be
 * tested with a fake adapter and swapped for the production SDK
 * adapter without touching channel logic.
 */
export interface FeishuAdapter {

  /**
   * Start listening for Feishu events.
   *
   * The `onEvent` callback is invoked for every raw event received
   * from the Feishu WebSocket or webhook.  The channel is responsible
   * for parsing, filtering, dedup, and routing.
   */
  start(onEvent: (event: unknown) => Promise<void>): Promise<void>;

  /** Shut down the underlying connection and stop delivering events. */
  stop(): Promise<void>;

  /**
   * Send a text message to a Feishu chat.
   *
   * @param input.chatId            Feishu chat_id (session identifier).
   * @param input.text              Message body to send.
   * @param input.replyToMessageId  If set, the message is sent as a
   *                                reply (thread) to the given message_id.
   */
  sendText(input: {
    chatId: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<void>;
}

/**
 * Structured representation of a Feishu document stored in the
 * document store (cloud docs, wikis, etc.).
 */
export interface FeishuDocument {
  /** Owning app id for credential-scoped isolation. */
  appId: string;
  /** Document or wiki node token (opaque identifier). */
  token: string;
  /** Human-readable title. */
  title: string;
  /** Markdown or text content of the document. */
  content: string;
}

/**
 * Lightweight search result returned by `FeishuDocumentPort.searchDocs`.
 */
export interface FeishuSearchResult {
  title: string;
  token: string;
}

/**
 * FeishuDocumentPort abstracts document read and search operations
 * against the Feishu/Lark document API.  The port enforces credential-
 * scoped isolation: every method receives the app credentials of the
 * calling agent, and the implementation MUST scope results to that app.
 *
 * Wiki node tokens are resolved to docx tokens internally by the port
 * implementation — callers just pass a token and get content.
 */
export interface FeishuDocumentPort {
  /**
   * Search documents visible to the given app.
   *
   * @param credentials — appId + appSecret + botOpenId of the agent.
   * @param query       — optional search filter (matched against title).
   * @returns Array of matching documents with title and token.
   */
  searchDocs(
    credentials: { appId: string; appSecret: string; botOpenId: string },
    query?: string,
  ): Promise<FeishuSearchResult[]>;

  /**
   * Read the content of a document identified by token.
   *
   * If the token refers to a wiki node, the implementation MUST
   * resolve it to the underlying docx token and return the docx content.
   *
   * @param credentials — appId + appSecret of the agent.
   * @param token       — document token or wiki node token.
   * @returns The document's markdown/text content.
   */
  readContent(
    credentials: { appId: string; appSecret: string },
    token: string,
  ): Promise<string>;
}

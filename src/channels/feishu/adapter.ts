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

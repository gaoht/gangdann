/**
 * Format a plain-text string for delivery to a Feishu chat.
 *
 * In MVP this is a pass-through.  Future iterations may add:
 *  - Rich-text / message-card formatting
 *  - Markdown-to-Feishu translation
 *  - Length truncation (Feishu has per-message limits)
 */
export function formatFeishuText(text: string): string {
  return text;
}

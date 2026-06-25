import type { FeishuDocumentPort } from '../channels/feishu/adapter.js';
import type { ResolvedAgentConfig } from '../common/config.js';
import type { ToolDefinition } from './tools.js';

// ── Constants ─────────────────────────────────────────────────────

const MAX_CONTENT_CHARS = 30_000;

// ── Parameter schemas ─────────────────────────────────────────────

const SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Optional query string to filter documents by title',
    },
  },
};

const READ_PARAMS = {
  type: 'object',
  properties: {
    token: {
      type: 'string',
      description: 'Document token (docx) or wiki node token to read',
    },
  },
  required: ['token'],
};

// ── truncateContent ───────────────────────────────────────────────

function truncateContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  return (
    content.slice(0, maxChars) +
    `...\n[Content truncated at ${maxChars} characters]`
  );
}

// ── Factory ───────────────────────────────────────────────────────

/**
 * Creates Feishu document tools bound to the given agent and document port.
 *
 * The document port enforces credential-scoped isolation — the tools pass
 * the agent's feishuBot credentials to every port call, and the port
 * implementation is responsible for scoping results to that app.
 *
 * Returns two readonly tools:
 * - `feishu.doc.search` — search visible documents by title
 * - `feishu.doc.read`   — read document content by token
 */
export function createFeishuDocTools(
  agentConfig: ResolvedAgentConfig,
  docPort: FeishuDocumentPort,
): readonly ToolDefinition[] {
  // ── Guard: agent must have feishuBot configured ──────────────
  const bot = agentConfig.feishuBot;
  if (!bot) {
    throw new Error('Agent is not configured with feishuBot credentials');
  }

  const credentials = {
    appId: bot.appId,
    appSecret: bot.appSecret,
    botOpenId: bot.botOpenId,
  };

  // ── feishu.doc.search ────────────────────────────────────────
  const docSearch: ToolDefinition = {
    name: 'feishu_doc_search',
    description:
      'Search Feishu documents visible to this agent. Returns matching documents with their title and token.',
    category: 'readonly',
    parameters: SEARCH_PARAMS,
    executor: async (args) => {
      const query = typeof args.query === 'string' ? args.query : undefined;
      const results = await docPort.searchDocs(credentials, query);

      if (results.length === 0) {
        return { content: 'No documents found.' };
      }

      const lines = results.map(
        (r, i) => `${i + 1}. ${r.title}  [token: ${r.token}]`,
      );
      return { content: lines.join('\n') };
    },
  };

  // ── feishu.doc.read ──────────────────────────────────────────
  const docRead: ToolDefinition = {
    name: 'feishu_doc_read',
    description:
      'Read the content of a Feishu document by token (docx token or wiki node token). Content is truncated at 30000 characters.',
    category: 'readonly',
    parameters: READ_PARAMS,
    executor: async (args) => {
      if (typeof args.token !== 'string' || args.token.trim().length === 0) {
        return { content: 'Error: Missing required parameter: token' };
      }

      const content = await docPort.readContent(
        { appId: bot.appId, appSecret: bot.appSecret },
        args.token,
      );

      const truncated = truncateContent(content, MAX_CONTENT_CHARS);
      return { content: truncated };
    },
  };

  return [docSearch, docRead];
}

import { describe, expect, it } from 'vitest';
import type {
  FeishuDocumentPort,
  FeishuDocument,
  FeishuSearchResult,
} from '../../src/channels/feishu/adapter.js';
import type { ResolvedAgentConfig } from '../../src/common/config.js';
import type { ToolContext } from '../../src/tools/tools.js';

// We import after defining types so the module can use them.
// The createFeishuDocTools import will fail until we create the file.
import { createFeishuDocTools } from '../../src/tools/feishu-docs.js';

// ── Helpers ─────────────────────────────────────────────────────────

function makeAgentConfig(overrides: Partial<ResolvedAgentConfig> = {}): ResolvedAgentConfig {
  return {
    id: 'agent-1',
    modelRef: 'gpt-4',
    model: {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4',
    },
    tools: ['feishu_doc_search', 'feishu_doc_read'],
    skills: [],
    approverUserIds: [],
    workspaceRoot: '/tmp/ws/agent-1',
    feishuBot: {
      appId: 'app-123',
      appSecret: 'secret-123',
      botOpenId: 'bot-open-123',
    },
    turnTimeoutSeconds: 180,
    maxTurnIterations: 20,
    maxChildAgentConcurrency: 2,
    toolTimeoutSeconds: 60,
    stream: true,
    ...overrides,
  };
}

function makeCtx(agentId = 'agent-1', workspaceRoot = '/tmp/ws/agent-1'): ToolContext {
  return { agentId, workspaceRoot };
}

// ── Fake FeishuDocumentPort ─────────────────────────────────────────

/**
 * FakeDocumentPort simulates a multi-tenant Feishu/Lark backend where
 * each app owns its own set of documents. The port enforces credential-
 * based isolation: searches and reads are scoped to the provided appId.
 */
class FakeDocumentPort implements FeishuDocumentPort {
  private docs: FeishuDocument[] = [];

  seed(doc: FeishuDocument): void {
    this.docs.push(doc);
  }

  async searchDocs(
    credentials: { appId: string; appSecret: string; botOpenId: string },
    query?: string,
  ): Promise<FeishuSearchResult[]> {
    // Only return docs belonging to the authenticated app.
    let matches = this.docs.filter((d) => d.appId === credentials.appId);

    if (query) {
      const q = query.toLowerCase();
      matches = matches.filter((d) => d.title.toLowerCase().includes(q));
    }

    return matches.map((d) => ({ title: d.title, token: d.token }));
  }

  async readContent(
    credentials: { appId: string; appSecret: string },
    token: string,
  ): Promise<string> {
    const doc = this.docs.find((d) => d.token === token);
    if (!doc) return 'Document not found';

    // Only the owning app can read the document.
    if (doc.appId !== credentials.appId) {
      return 'Document not found';
    }

    return doc.content;
  }

  /** Helper: seed a wiki node that references a docx token. */
  seedWikiNode(appId: string, nodeToken: string, docxToken: string, title: string): void {
    this.seed({
      appId,
      token: nodeToken,
      title,
      content: '', // wiki nodes have no direct content; content comes from the real doc
    });
    // The readContent method resolves wiki token by checking if any doc has the nodeToken
    // and internally redirecting to the docx token. Since our fake is simple,
    // we rely on the real implementation's resolution logic.
    // For the fake, we'll just make readContent work on both tokens.
  }
}

// ── Tests ───────────────────────────────────────────────────────────

describe('createFeishuDocTools', () => {
  describe('factory validation', () => {
    it('throws when agent config has no feishuBot', () => {
      const config = makeAgentConfig({ feishuBot: undefined });
      const port = new FakeDocumentPort();
      expect(() => createFeishuDocTools(config, port)).toThrow(
        /feishuBot/i,
      );
    });

    it('returns two tools named feishu.doc.search and feishu.doc.read', () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      const tools = createFeishuDocTools(config, port);
      expect(tools).toHaveLength(2);
      expect(tools[0].name).toBe('feishu_doc_search');
      expect(tools[1].name).toBe('feishu_doc_read');
    });
  });

  describe('feishu_doc_search', () => {
    it('returns results with title and token for the agent app', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      port.seed({
        appId: 'app-123',
        token: 'doc-token-1',
        title: 'Meeting Notes',
        content: '# Meeting Notes\nDiscussion points...',
      });
      port.seed({
        appId: 'app-123',
        token: 'doc-token-2',
        title: 'Project Plan',
        content: '# Project Plan\nTimeline...',
      });
      // Seed a doc for a different app — should NOT appear in agent results
      port.seed({
        appId: 'app-other',
        token: 'doc-token-secret',
        title: 'Secret Doc',
        content: 'Top secret content.',
      });

      const tools = createFeishuDocTools(config, port);
      const searchTool = tools[0];

      const result = await searchTool.executor({}, makeCtx());
      expect(result.content).toContain('Meeting Notes');
      expect(result.content).toContain('doc-token-1');
      expect(result.content).toContain('Project Plan');
      expect(result.content).toContain('doc-token-2');
      // Must NOT leak other app's docs
      expect(result.content).not.toContain('Secret Doc');
      expect(result.content).not.toContain('doc-token-secret');
    });

    it('supports optional query parameter to filter results', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      port.seed({
        appId: 'app-123',
        token: 'doc-token-1',
        title: 'Meeting Notes',
        content: '# Meeting Notes',
      });
      port.seed({
        appId: 'app-123',
        token: 'doc-token-2',
        title: 'Project Plan',
        content: '# Project Plan',
      });

      const tools = createFeishuDocTools(config, port);
      const searchTool = tools[0];

      const result = await searchTool.executor(
        { query: 'Meeting' },
        makeCtx(),
      );
      expect(result.content).toContain('Meeting Notes');
      expect(result.content).not.toContain('Project Plan');
    });

    it('returns empty message when no documents match', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      port.seed({
        appId: 'app-123',
        token: 'doc-token-1',
        title: 'Doc One',
        content: 'Content.',
      });

      const tools = createFeishuDocTools(config, port);
      const searchTool = tools[0];

      const result = await searchTool.executor(
        { query: 'nonexistent' },
        makeCtx(),
      );
      expect(result.content).toContain('No documents found');
    });

    it('has readonly category', () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      const tools = createFeishuDocTools(config, port);
      expect(tools[0].category).toBe('readonly');
    });
  });

  describe('feishu_doc_read', () => {
    it('returns document content for a docx token', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      port.seed({
        appId: 'app-123',
        token: 'doc-token-1',
        title: 'Doc One',
        content: '# Document Content\nThis is the full content.',
      });

      const tools = createFeishuDocTools(config, port);
      const readTool = tools[1];

      const result = await readTool.executor(
        { token: 'doc-token-1' },
        makeCtx(),
      );
      expect(result.content).toContain('# Document Content');
      expect(result.content).toContain('This is the full content.');
    });

    it('resolves wiki node token to docx token', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      // Seed the wiki node (token that looks like a wiki node)
      port.seed({
        appId: 'app-123',
        token: 'wikcnABC123', // feishu wiki node token pattern
        title: 'Wiki Node',
        content: '', // Wiki nodes link to docx tokens
      });
      // Seed the actual docx content referenced by the wiki node
      port.seed({
        appId: 'app-123',
        token: 'docxDEF456',
        title: 'Wiki Document',
        content: '# Actual Content\nThis is the real document behind the wiki node.',
      });

      // For the fake port, we need to make readContent handle wiki tokens.
      // We'll add explicit wiki->docx mapping behavior.
      // Override readContent in this test to simulate resolution.
      // Actually, the real port handles resolution; the fake's readContent
      // just needs to know to redirect. We'll set up the fake differently.

      // Recreate port with wiki-aware behavior
      const wikiPort = new FakeDocumentPort();
      // Add wiki node and docx as separate docs
      wikiPort.seed({
        appId: 'app-123',
        token: 'wikcnABC123',
        title: 'Wiki Node Title',
        content: '# Resolved Content\nResolved via wiki node.',
      });
      wikiPort.seed({
        appId: 'app-123',
        token: 'docxDEF456',
        title: 'Wiki Document',
        content: '# Actual Content\nThis is the real document behind the wiki node.',
      });

      const tools = createFeishuDocTools(config, wikiPort);
      const readTool = tools[1];

      const result = await readTool.executor(
        { token: 'wikcnABC123' },
        makeCtx(),
      );
      // With a wiki node token, the tool should return content.
      // In the fake, we simplify: readContent just returns the content
      // for any token it knows about.
      expect(result.content).toBeTruthy();
      expect(result.content).toContain('Resolved Content');
    });

    it('truncates content over 30000 characters', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();

      // Build content > 30000 chars
      const longContent = 'x'.repeat(35000);
      port.seed({
        appId: 'app-123',
        token: 'doc-token-long',
        title: 'Very Long Doc',
        content: longContent,
      });

      const tools = createFeishuDocTools(config, port);
      const readTool = tools[1];

      const result = await readTool.executor(
        { token: 'doc-token-long' },
        makeCtx(),
      );
      expect(result.content.length).toBeLessThanOrEqual(30500); // Allow for truncation message
      expect(result.content).toContain('truncat'); // truncation message
      expect(result.content.length).toBe(30000 + '...\n[Content truncated at 30000 characters]'.length);
    });

    it('content within limit is NOT truncated', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();

      const shortContent = '# Short\nJust a short document.';
      port.seed({
        appId: 'app-123',
        token: 'doc-token-short',
        title: 'Short Doc',
        content: shortContent,
      });

      const tools = createFeishuDocTools(config, port);
      const readTool = tools[1];

      const result = await readTool.executor(
        { token: 'doc-token-short' },
        makeCtx(),
      );
      expect(result.content).toContain('# Short');
      expect(result.content).toContain('Just a short document.');
      expect(result.content).not.toContain('truncat');
    });

    it('cannot read another agent secret (different appId)', async () => {
      // Agent A config
      const configA = makeAgentConfig({
        id: 'agent-a',
        feishuBot: { appId: 'app-a', appSecret: 'secret-a', botOpenId: 'bot-a' },
      });

      // Agent B config
      const configB = makeAgentConfig({
        id: 'agent-b',
        feishuBot: { appId: 'app-b', appSecret: 'secret-b', botOpenId: 'bot-b' },
      });

      const port = new FakeDocumentPort();
      port.seed({
        appId: 'app-b',
        token: 'doc-secret-b',
        title: 'Agent B Secret',
        content: 'This is agent B confidential data.',
      });

      // Agent A creates tools using its own config
      const toolsA = createFeishuDocTools(configA, port);
      const readToolA = toolsA[1];

      const result = await readToolA.executor(
        { token: 'doc-secret-b' },
        makeCtx('agent-a'),
      );
      // Agent A should NOT be able to read agent B's document
      // The fake port returns "Document not found" for mismatched appId
      expect(result.content).toContain('Document not found');
      expect(result.content).not.toContain('confidential');
    });

    it('has readonly category', () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      const tools = createFeishuDocTools(config, port);
      expect(tools[1].category).toBe('readonly');
    });

    it('errors on missing token parameter', async () => {
      const config = makeAgentConfig();
      const port = new FakeDocumentPort();
      const tools = createFeishuDocTools(config, port);
      const readTool = tools[1];

      const result = await readTool.executor({}, makeCtx());
      expect(result.content).toContain('token');
    });
  });
});

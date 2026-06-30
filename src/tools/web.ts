import type { ToolDefinition, ToolContext } from './tools.js';
import TurndownService from 'turndown';

const turndownService = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

/**
 * WebFetch — fetch and analyze web page content.
 * Uses turndown for HTML→Markdown conversion (same library as Claude Code).
 * In gangdann MVP, we use native fetch + turndown extraction, then return as tool result.
 * Mirrors Claude Code's WebFetch tool.
 */
export function createWebFetchTool(userAgent: string): ToolDefinition {
  return {
    name: 'web_fetch',
    description: `- Fetches content from a specified URL and processes it
- Takes a URL and a prompt as input
- Fetches the URL content, converts HTML to markdown
- Returns the extracted content in markdown format
- HTTP URLs will be automatically upgraded to HTTPS
- This tool is read-only and does not modify any files
- For GitHub URLs, prefer using bash with gh CLI instead`,
    category: 'readonly',
    timeoutMs: 30000,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch content from' },
        prompt: { type: 'string', description: 'The prompt to run on the fetched content' },
      },
      required: ['url'],
    },
    executor: async (params, _ctx) => {
      let url = params.url as string;

      // Auto-upgrade HTTP to HTTPS
      if (url.startsWith('http://')) {
        url = url.replace('http://', 'https://');
      }

      if (!url.startsWith('https://')) {
        return { content: 'Error: URL must start with https://' };
      }

      try {
        // Check cache (15-minute TTL)
        const cache = getCache();
        const cached = cache.get(url);
        if (cached && Date.now() - cached.ts < 15 * 60 * 1000) {
          return { content: `[Cache] ${url}\n\n${cached.content}` };
        }

        const resp = await fetch(url, {
          headers: {
            'User-Agent': userAgent,
            'Accept': 'text/html, text/markdown, */*',
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!resp.ok) {
          // Check for redirect
          if (resp.status >= 300 && resp.status < 400) {
            const location = resp.headers.get('location');
            if (location) {
              return { content: `REDIRECT: The URL redirects to ${location}. Use WebFetch again with the redirect URL.` };
            }
          }
          return { content: `Fetch failed: HTTP ${resp.status} ${resp.statusText}` };
        }

        const contentType = resp.headers.get('content-type') ?? '';
        const rawText = await resp.text();

        // Convert HTML to Markdown using turndown (same lib as Claude Code)
        let markdown: string;
        if (contentType.includes('text/html')) {
          // Extract OG meta before conversion (turndown strips <meta> tags)
          const meta = extractMeta(rawText);
          const body = turndownService.turndown(rawText);
          markdown = meta.length > 0 ? meta.join('\n') + '\n\n' + body : body;
        } else {
          // Non-HTML content (plain text, markdown, JSON) — use as-is
          markdown = rawText;
        }

        // Truncate at 50K chars to keep context manageable
        const MAX_CHARS = 50_000;
        const truncated = markdown.length > MAX_CHARS
          ? markdown.slice(0, MAX_CHARS) + '\n\n[Content truncated at ' + MAX_CHARS + ' characters]'
          : markdown;

        // Detect near-empty content (JS-rendered pages, paywalls)
        const usefulLen = markdown.replace(/\s/g, '').length;
        const warning = usefulLen < 300
          ? '⚠️ Very little useful content extracted (likely a JS-rendered page, paywall, or bot protection). Do not retry similar sites — use web_search to find alternative sources.\n\n'
          : '';

        // Cache it
        cache.set(url, { ts: Date.now(), content: truncated });

        const prompt = params.prompt as string | undefined;
        if (prompt) {
          return { content: `${warning}URL: ${url}\n\nContent:\n${truncated}\n\n---\nBased on the above content, answer: ${prompt}` };
        }
        return { content: `${warning}URL: ${url}\n\n${truncated}` };
      } catch (e: any) {
        return { content: `Fetch failed: ${e.message}` };
      }
    },
  };
}

/**
 * WebSearch — search the web and return results.
 * In gangdann MVP, uses DuckDuckGo HTML (no API key required).
 * Mirrors Claude Code's WebSearch tool.
 */
export function createWebSearchTool(userAgent: string): ToolDefinition {
  return {
    name: 'web_search',
    description: `- Searches the web and returns results
- Use this tool for accessing information beyond the model's knowledge cutoff
- Results are returned as formatted search result blocks
- Domain filtering is supported to include or block specific websites
IMPORTANT: This search uses keyword matching only. Do NOT use advanced operators (quotes, OR, AND, site:, -exclude) — they will cause empty results. Use simple space-separated keywords.`,
    category: 'readonly',
    timeoutMs: 20000,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        allowed_domains: { type: 'array', items: { type: 'string' }, description: '只包括这些域名的结果' },
        blocked_domains: { type: 'array', items: { type: 'string' }, description: '排除这些域名的结果' },
      },
      required: ['query'],
    },
    executor: async (params, _ctx) => {
      const query = params.query as string;
      try {
        // Use DuckDuckGo Lite for no-API-key search
        const resp = await fetch(`https://lite.duckduckgo.com/lite?q=${encodeURIComponent(query)}`, {
          headers: { 'User-Agent': userAgent },
          signal: AbortSignal.timeout(10000),
        });

        if (!resp.ok) return { content: `搜索失败: HTTP ${resp.status}` };

        const html = await resp.text();
        const results = extractDuckDuckGoResults(html);

        if (results.length === 0) return { content: '未找到搜索结果' };

        // Domain filtering
        const allowed = (params.allowed_domains as string[]) ?? [];
        const blocked = (params.blocked_domains as string[]) ?? [];

        let filtered = results;
        if (allowed.length > 0) {
          filtered = results.filter(r => allowed.some(d => r.url.includes(d)));
        }
        if (blocked.length > 0) {
          filtered = filtered.filter(r => !blocked.some(d => r.url.includes(d)));
        }

        return { content: filtered.slice(0, 10).map(r =>
          `- [${r.title}](${r.url})\n  ${r.snippet}`
        ).join('\n\n') };
      } catch (e: any) {
        return { content: `搜索失败: ${e.message}` };
      }
    },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Extract OpenGraph and meta description tags from HTML.
 * These are stripped by turndown, so we grab them before conversion.
 */
function extractMeta(html: string): string[] {
  const meta: string[] = [];
  const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i);
  const ogDesc = html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i);
  const metaDesc = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
  if (ogTitle) meta.push(`**Title:** ${ogTitle[1]}`);
  if (ogDesc) meta.push(`**Description:** ${ogDesc[1]}`);
  else if (metaDesc) meta.push(`**Description:** ${metaDesc[1]}`);
  return meta;
}

function extractDuckDuckGoResults(html: string): Array<{ title: string; url: string; snippet: string }> {
  const results: Array<{ title: string; url: string; snippet: string }> = [];
  // DuckDuckGo Lite uses simple table-based layout
  const rowRegex = /<a[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/gi;
  let match;
  while ((match = rowRegex.exec(html)) !== null) {
    const url = decodeURIComponent(match[1].replace(/\/\/duckduckgo\.com\/l\/\?uddg=/, ''));
    const title = match[2].trim();
    const snippet = match[3].replace(/<[^>]+>/g, '').trim();
    if (title && url.startsWith('http')) {
      results.push({ title, url, snippet: snippet.slice(0, 300) });
    }
  }
  return results;
}

// ── LLM-powered search ────────────────────────────────────────────

export interface LLMSearchConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * WebLLMSearch — delegates search to a dedicated model via the provider's
 * built-in search capability.
 *
 * Routes by provider:
 * - `anthropic-compatible`: uses web_search_20250305 server-side tool
 * - `openai-compatible` (default): uses enable_search / web search parameter
 */
export function createWebLLMSearchTool(config: LLMSearchConfig): ToolDefinition {
  return {
    name: 'web_llm_search',
    description: `- Uses the model's built-in web search to find current information
- Delegates searching to the model API — no client-side scraping
- Returns search results directly from the search engine
- Use this for accessing information beyond the model's knowledge cutoff`,
    category: 'readonly',
    timeoutMs: 60_000,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query in natural language',
        },
      },
      required: ['query'],
    },
    executor: async (params) => {
      const query = params.query as string;
      if (!query || query.trim().length === 0) {
        return { content: 'Error: Missing required parameter: query' };
      }

      if (config.provider === 'anthropic-compatible') {
        return executeAnthropicSearch(config, query);
      }
      // Default: OpenAI-compatible (enable_search)
      return executeOpenAISearch(config, query);
    },
  };
}

async function executeAnthropicSearch(
  config: LLMSearchConfig,
  query: string,
): Promise<{ content: string }> {
  try {
    const url = `${config.baseUrl.replace(/\/+$/, '')}/v1/messages`;

    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          { role: 'user', content: `Perform a web search for the query: ${query}` },
        ],
        system: [
          { type: 'text', text: 'You are an assistant for performing a web search tool use' },
        ],
        tools: [
          { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
        ],
        tool_choice: { type: 'tool', name: 'web_search' },
        max_tokens: 4096,
        stream: true,
      }),
      signal: AbortSignal.timeout(50_000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return { content: `LLM search failed: HTTP ${resp.status} — ${errText.slice(0, 200)}` };
    }
    const text = await resp.text();
    const { textBlocks, searchResults } = parseAnthropicSSE(text);

    if (textBlocks.length === 0 && searchResults.length === 0) {
      return { content: 'LLM search returned no results' };
    }

    // Build output following Claude Code pattern: text summaries first, then links.
    // The model's text blocks are the actual value — they contain the model's
    // synthesis of the search results. The search results block provides
    // provenance links.
    let out = `Web search results for "${query}":\n\n`;

    for (const text of textBlocks) {
      out += text + '\n\n';
    }

    if (searchResults.length > 0) {
      out += 'Search links:\n';
      for (const r of searchResults) {
        out += `- [${r.title}](${r.url})\n`;
      }
    }

    out += '\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.';
    return { content: out };
  } catch (e: any) {
    return { content: `LLM search error: ${e.message}` };
  }
}

async function executeOpenAISearch(
  config: LLMSearchConfig,
  query: string,
): Promise<{ content: string }> {
  try {
    const resp = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          {
            role: 'system',
            content:
              'You are a web search assistant. Search the web and answer the user question based on the search results. Always cite sources as markdown links.',
          },
          { role: 'user', content: query },
        ],
        enable_search: true,
        max_tokens: 4096,
      }),
      signal: AbortSignal.timeout(50_000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return { content: `LLM search failed: HTTP ${resp.status} — ${errText.slice(0, 200)}` };
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      return { content: 'LLM search returned no content' };
    }
    return { content };
  } catch (e: any) {
    return { content: `LLM search error: ${e.message}` };
  }
}

// ── SSE parser for Anthropic streaming search response ──────────────

/**
 * Parse an Anthropic SSE stream to extract two things (following Claude Code's
 * WebSearchTool pattern):
 * 1. textBlocks — the model's synthesis of search results (the actual value)
 * 2. searchResults — provenance links (title + url only; encrypted_content is
 *    decrypted server-side by the proxy, so clients can't read it)
 */
function parseAnthropicSSE(sseText: string): {
  textBlocks: string[];
  searchResults: Array<{ title: string; url: string }>;
} {
  const textBlocks: string[] = [];
  const searchResults: Array<{ title: string; url: string }> = [];
  let currentText = '';
  let inText = true;
  let inThinking = false;

  const lines = sseText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('data:')) continue;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr) continue;

    try {
      const event = JSON.parse(jsonStr) as {
        type: string;
        content_block?: {
          type: string;
          content?: Array<{
            type: string;
            title?: string;
            url?: string;
          }>;
        };
        delta?: {
          type?: string;
          text?: string;
          thinking?: string;
        };
      };

      // Track block boundaries
      if (event.type === 'content_block_start') {
        if (event.content_block?.type === 'web_search_tool_result') {
          // Flush pending text before switching to link extraction
          if (inText && currentText.trim()) {
            textBlocks.push(currentText.trim());
            currentText = '';
          }
          inText = false;

          if (Array.isArray(event.content_block.content)) {
            for (const item of event.content_block.content) {
              if (item.type === 'web_search_result' && item.title && item.url) {
                searchResults.push({ title: item.title, url: item.url });
              }
            }
          }
          continue;
        }

        if (event.content_block?.type === 'thinking') {
          inThinking = true;
          continue;
        }

        if (event.content_block?.type === 'text') {
          inThinking = false;
          inText = true;
          continue;
        }
      }

      if (event.type === 'content_block_stop') {
        inThinking = false;
        continue;
      }

      // Collect text deltas (skip thinking blocks)
      if (event.type === 'content_block_delta') {
        if (inThinking) continue;

        if (event.delta?.type === 'text_delta' && event.delta.text) {
          inText = true;
          currentText += event.delta.text;
        }
      }
    } catch {
      // skip unparseable lines
    }
  }

  // Flush trailing text
  if (currentText.trim()) {
    textBlocks.push(currentText.trim());
  }

  return { textBlocks, searchResults };
}

// Simple in-memory cache
interface CacheEntry { ts: number; content: string; }
function getCache() {
  if (!(globalThis as any).__webCache) {
    (globalThis as any).__webCache = new Map<string, CacheEntry>();
  }
  return (globalThis as any).__webCache as Map<string, CacheEntry>;
}

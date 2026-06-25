import type { ToolDefinition, ToolContext } from './tools.js';

/**
 * WebFetch — fetch and analyze web page content.
 * Uses the model's own text to describe the fetched content when no secondary model is available.
 * In gangdann MVP, we use native fetch + text extraction, then return as tool result.
 * Mirrors Claude Code's WebFetch tool.
 */
export function createWebFetchTool(): ToolDefinition {
  return {
    name: 'web_fetch',
    description: `- Fetches content from a specified URL and processes it
- Takes a URL and a prompt as input
- Fetches the URL content, extracts readable text from HTML
- Returns the extracted content in markdown-like format
- HTTP URLs will be automatically upgraded to HTTPS
- This tool is read-only and does not modify any files
- For GitHub URLs, prefer using bash with gh CLI instead`,
    category: 'readonly',
    timeoutMs: 30000,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的完整 URL' },
        prompt: { type: 'string', description: '要从页面中提取什么信息' },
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
        return { content: '错误: URL 必须以 https:// 开头' };
      }

      try {
        // Check cache
        const cache = getCache();
        const cached = cache.get(url);
        if (cached && Date.now() - cached.ts < 15 * 60 * 1000) {
          return { content: `[缓存] ${url}\n\n${cached.content.slice(0, 5000)}` };
        }

        const resp = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; gangdann/0.1)',
            'Accept': 'text/html,application/xhtml+xml',
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!resp.ok) {
          const msg = `抓取失败: HTTP ${resp.status}`;
          // Check for redirect
          if (resp.status >= 300 && resp.status < 400) {
            const location = resp.headers.get('location');
            if (location) return { content: `${msg}\n重定向到: ${location}` };
          }
          return { content: msg };
        }

        const html = await resp.text();
        const text = extractText(html);
        const truncated = text.length > 10000 ? text.slice(0, 10000) + '\n... (内容截断)' : text;

        // Cache it
        cache.set(url, { ts: Date.now(), content: truncated });

        const prompt = params.prompt as string | undefined;
        if (prompt) {
          return { content: `URL: ${url}\n\n内容:\n${truncated}\n\n---\n请基于以上内容回答: ${prompt}` };
        }
        return { content: `URL: ${url}\n\n${truncated}` };
      } catch (e: any) {
        return { content: `抓取失败: ${e.message}` };
      }
    },
  };
}

/**
 * WebSearch — search the web and return results.
 * In gangdann MVP, uses DuckDuckGo HTML (no API key required).
 * Mirrors Claude Code's WebSearch tool.
 */
export function createWebSearchTool(): ToolDefinition {
  return {
    name: 'web_search',
    description: `- Searches the web and returns results
- Use this tool for accessing information beyond the model's knowledge cutoff
- Results are returned as formatted search result blocks
- Domain filtering is supported to include or block specific websites`,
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
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; gangdann/0.1)' },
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

function extractText(html: string): string {
  // 1. Try OpenGraph / meta description first — most informative for modern sites
  const meta: string[] = [];
  const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i);
  const ogDesc = html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/i);
  const metaDesc = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
  if (ogTitle) meta.push(`标题: ${ogTitle[1]}`);
  if (ogDesc) meta.push(`简介: ${ogDesc[1]}`);
  else if (metaDesc) meta.push(`简介: ${metaDesc[1]}`);

  // 2. Strip scripts, styles, nav, footer, header
  let text = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '');

  // 3. Extract main content first, then fall back to whole body
  const mainMatch = text.match(/<main[^>]*>([\s\S]*?)<\/main>/i)
    || text.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  text = mainMatch ? mainMatch[1] : text;

  // 4. Strip remaining HTML tags
  text = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 5. Assemble
  const parts: string[] = [];
  if (meta.length > 0) parts.push(meta.join('\n'));
  if (text.length > 0) parts.push(text);
  return parts.join('\n\n');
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

// Simple in-memory cache
interface CacheEntry { ts: number; content: string; }
function getCache() {
  if (!(globalThis as any).__webCache) {
    (globalThis as any).__webCache = new Map<string, CacheEntry>();
  }
  return (globalThis as any).__webCache as Map<string, CacheEntry>;
}

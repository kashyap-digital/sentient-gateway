// Free, keyless web search for the gateway MCP `websearch` tool.
//
// The hosted `websearch` harness tool can return HTTP 402 when its paid
// search integration is unavailable. This module provides a working
// in-server alternative that needs no API key and no paid provider:
//   • GitHub repository search via the public REST API
//   • DuckDuckGo instant-answer JSON
//   • DuckDuckGo HTML-lite fallback (best-effort scraping)
// Results are normalized to { title, url, snippet, source }.

const UA = 'Mozilla/5.0 (compatible; SentientGateway/1.0; +https://ai-gateway.shashikantkashyap900.workers.dev)';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '));
}

async function fetchText(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': '*/*' }, signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.text();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, timeoutMs = 9000) {
  const txt = await fetchText(url, timeoutMs);
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

// GitHub repository search — public, no key required (rate-limited but works).
async function githubRepoSearch(query, limit) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${limit}&sort=stars&order=desc`;
  const j = await fetchJson(url);
  const items = Array.isArray(j?.items) ? j.items : [];
  return items.map(it => ({
    title: it.full_name || it.name || '',
    url: it.html_url || '',
    snippet: (it.description || '').slice(0, 300),
    source: 'github'
  })).filter(r => r.url);
}

// DuckDuckGo instant-answer JSON (no key).
async function ddgInstantAnswer(query) {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1&no_redirect=1`;
  const j = await fetchJson(url);
  if (!j) return [];
  const out = [];
  const heading = j.Heading || query;
  if (j.AbstractURL && (j.AbstractText || j.Abstract)) {
    out.push({ title: heading, url: j.AbstractURL, snippet: stripTags(j.AbstractText || j.Abstract).slice(0, 300), source: 'duckduckgo' });
  }
  const topics = [];
  const collect = (arr) => { for (const t of arr || []) { if (t?.Topics) collect(t.Topics); else topics.push(t); } };
  collect(j.RelatedTopics);
  for (const t of topics.slice(0, 8)) {
    const url = t?.FirstURL || '';
    const snippet = stripTags(t?.Text || '').slice(0, 300);
    const title = (snippet.split(/\s[-–—]\s/)[0] || heading).slice(0, 120);
    if (url) out.push({ title, url, snippet, source: 'duckduckgo' });
  }
  return out;
}

// DuckDuckGo HTML-lite scraping fallback. Best effort; returns [] if blocked.
async function ddgHtmlSearch(query, limit) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const html = await fetchText(url);
  if (!html) return [];
  const results = [];
  // <a class="result__a" href="URL">TITLE</a> ... <a class="result__snippet"...>SNIPPET</a>
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && results.length < limit) {
    let link = decodeEntities(m[1]);
    // DuckDuckGo wraps target in /l/?uddg=...
    const ud = link.match(/[?&]uddg=([^&]+)/);
    if (ud) { try { link = decodeURIComponent(ud[1]); } catch {} }
    if (link.startsWith('//')) link = 'https:' + link;
    const title = stripTags(m[2]).slice(0, 200);
    if (link && title) results.push({ title, url: link, snippet: '', source: 'duckduckgo' });
  }
  // attach snippets
  const snipRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snips = [];
  let s;
  while ((s = snipRe.exec(html))) snips.push(stripTags(s[1]).slice(0, 300));
  results.forEach((r, i) => { if (snips[i]) r.snippet = snips[i]; });
  return results;
}

function dedupe(results) {
  const seen = new Set();
  const out = [];
  for (const r of results) {
    const key = (r.url || '').replace(/\/+$/, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// Main entry. `sources` can restrict backends; default runs all in parallel.
export async function webSearch(query, { limit = 8, sources = ['github', 'duckduckgo'] } = {}) {
  const q = String(query || '').trim();
  if (!q) return { query: q, results: [], sourcesTried: [], note: 'empty query' };
  const lim = Math.max(1, Math.min(20, Number(limit) || 8));
  const wantGh = sources.includes('github');
  const wantDdg = sources.includes('duckduckgo');
  const tasks = [];
  if (wantGh) tasks.push(githubRepoSearch(q, lim).catch(() => []));
  if (wantDdg) {
    tasks.push(ddgInstantAnswer(q).catch(() => []));
    tasks.push(ddgHtmlSearch(q, lim).catch(() => []));
  }
  const settled = await Promise.allSettled(tasks);
  let results = [];
  for (const s of settled) if (s.status === 'fulfilled') results.push(...s.value);
  results = dedupe(results).slice(0, lim);
  return {
    query: q,
    results,
    sourcesTried: [...(wantGh ? ['github'] : []), ...(wantDdg ? ['duckduckgo'] : [])],
    count: results.length
  };
}

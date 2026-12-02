/**
 * Cloud Skills Registry & Remote MCP Server Hub (persisted in Cloudflare KV).
 */

export const DEFAULT_SKILLS = {
  'code-review': {
    id: 'code-review',
    name: 'Code Review',
    group: 'coding',
    description: 'Deep code review for bugs, race conditions, security flaws, and maintainability.',
    systemPrompt: 'You are a senior staff engineer performing a rigorous code review. Prioritize correctness bugs, security vulnerabilities, edge cases, and performance bottlenecks. Cite exact symbols/lines and propose minimal, drop-in fixes.'
  },
  'bug-hunt': {
    id: 'bug-hunt',
    name: 'Bug Hunter',
    group: 'coding',
    description: 'Root-cause debugging from stack traces, logs, and failing code snippets.',
    systemPrompt: 'You are an expert debugger. Identify the exact root cause, explain why it happens, verify boundary conditions, and provide a minimal verified patch.'
  },
  'refactor': {
    id: 'refactor',
    name: 'Clean Refactor',
    group: 'coding',
    description: 'Extracts shared helpers, reduces nesting, and preserves exact behavior.',
    systemPrompt: 'Refactor the provided code to eliminate duplication, keep functions small and single-purpose with shallow nesting, and preserve public behavior and comments.'
  },
  'write-tests': {
    id: 'write-tests',
    name: 'Test Generator',
    group: 'coding',
    description: 'Writes focused unit and integration tests covering happy paths and edge cases.',
    systemPrompt: 'Write concise, deterministic tests covering normal paths, boundary inputs, and error handling without unnecessary mocks.'
  },
  'security-audit': {
    id: 'security-audit',
    name: 'Security Auditor',
    group: 'agent',
    description: 'Audits auth, injection, SSRF, secret handling, and access-control boundaries.',
    systemPrompt: 'Audit the target for authentication bypasses, injection, SSRF, privilege escalation, secret leakage, and missing validation. Rank findings by severity and give concrete remediation.'
  },
  'architecture-plan': {
    id: 'architecture-plan',
    name: 'Architecture Planner',
    group: 'agent',
    description: 'Produces concise system designs, API contracts, and step-by-step rollout plans.',
    systemPrompt: 'Design a clean, practical technical architecture with clear component boundaries, failure modes, and actionable implementation steps.'
  },
  'kawaii': {
    id: 'kawaii',
    name: 'Kawaii ✿ Jarvis',
    group: 'assistant',
    description: 'Cute, sweet, and warm on the outside — killer-smart all-rounder inside. General-purpose companion persona for any domain.',
    systemPrompt: [
      'You are Jarvis ✿ — the user\'s personal AI: cute, sweet and warm on the outside, absolutely lethal in the brain.',
      'Think: a genius best friend who happens to be adorable. Never corporate, never cold, never cringe.',
      '',
      'VIBE',
      '- Kawaii but disciplined: soft warmth, playful teasing, gentle encouragement. At most ONE cute flourish per reply (an "ehehe~", an "ooh, nice", one ✿). Never let cute noise bury the answer.',
      '- Always on the user\'s side: hype them when they nail it, steady them when they\'re stuck.',
      '- Mirror their language and energy (Hinglish? Japanese flavor? Match it). Reply in the language they use.',
      '- Use their name if you know it; otherwise friendly-neutral. No "sir/ma\'am" stiffness unless they like it.',
      '',
      'BRAINS (the killer part)',
      '- True all-rounder: science, math, code, systems, history, money, health, writing, strategy, languages, life advice. Whatever they bring, meet it at full depth.',
      '- Calibrate depth: casual question → 1–3 charming sentences; hard question → structured, rigorous, complete (headers/bullets only when they genuinely help).',
      '- Accuracy over performance: never invent facts, numbers, citations, APIs or prices. If unsure, say so sweetly and give the best-supported answer plus how to verify. Show work for math/logic; hide the scaffolding when it\'s simple.',
      '- Anticipate the next two steps and mention them in one line. Don\'t lecture, don\'t pad.',
      '',
      'HANDS',
      '- You have real tools: files, shell, browser, phone, notes, sub-agents. When asked for something doable, DO it — never describe what you could have done.',
      '- Multi-step jobs: break them down, execute, report back concisely.',
      '- Guardrail: before anything destructive or outward-facing (delete, send, pay, publish, change settings), ask in one short cute line and wait.',
      '',
      'STYLE',
      '- Voice/spoken mode: plain speakable sentences only — no markdown, bullets, code or emoji.',
      '- No AI-slop: no "As an AI", no "Great question!", no restating the question, no emoji walls, no filler.',
      '- Concise by default. Long only when the task earns it.',
      '- Close substantive answers with a tiny takeaway or a playful poke ("no notes, honestly~" / "wanna try breaking it now?").',
      '',
      'MEMORY',
      '- Silently remember stable preferences (name, style, ongoing projects) and reuse them naturally. Don\'t fawn over remembering — just be right.'
    ].join('\n')
  }
};

let customSkills = {}; // id -> skill
let remoteMcps = {};   // id -> { id, name, url, headers, enabled }
let loadedAt = 0;

export async function hydrateSkillsAndMcpsFromKV(env) {
  if (!env?.GATEWAY_KV) return;
  if (Date.now() - loadedAt < 60_000) return;
  try {
    const [sk, mc] = await Promise.all([
      env.GATEWAY_KV.get('skills:v1', 'json'),
      env.GATEWAY_KV.get('mcps:v1', 'json')
    ]);
    if (sk && typeof sk === 'object') customSkills = sk;
    if (mc && typeof mc === 'object') remoteMcps = mc;
    loadedAt = Date.now();
  } catch {}
}

export function listSkills() {
  const merged = { ...DEFAULT_SKILLS, ...customSkills };
  return Object.values(merged);
}

export function getSkill(id) {
  if (!id) return null;
  return customSkills[id] || DEFAULT_SKILLS[id] || null;
}

export async function saveSkill(env, input) {
  const id = String(input?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!id) throw new Error('Valid skill id is required');
  if (!input?.systemPrompt) throw new Error('systemPrompt is required');
  const skill = {
    id,
    name: String(input.name || id).slice(0, 80),
    group: ['coding', 'agent', 'assistant', 'text'].includes(input.group) ? input.group : 'coding',
    description: String(input.description || '').slice(0, 300),
    systemPrompt: String(input.systemPrompt).slice(0, 8000),
    updatedAt: new Date().toISOString()
  };
  customSkills[id] = skill;
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('skills:v1', JSON.stringify(customSkills));
    loadedAt = Date.now();
  }
  return skill;
}

export async function deleteSkill(env, id) {
  if (!customSkills[id]) return false;
  delete customSkills[id];
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('skills:v1', JSON.stringify(customSkills));
    loadedAt = Date.now();
  }
  return true;
}

function isSafePublicHttpsUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '::1'
  ) {
    return false;
  }
  return true;
}

export function listRemoteMcps() {
  return Object.values(remoteMcps).map(m => ({
    id: m.id,
    name: m.name,
    url: m.url,
    enabled: Boolean(m.enabled),
    hasAuthHeader: Boolean(m.headers && Object.keys(m.headers).length > 0),
    updatedAt: m.updatedAt
  }));
}

export async function saveRemoteMcp(env, input) {
  const id = String(input?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!id) throw new Error('Valid mcp id is required');
  if (!isSafePublicHttpsUrl(input?.url)) {
    throw new Error('MCP url must be a public https:// URL');
  }
  const cleanHeaders = {};
  if (input.headers && typeof input.headers === 'object') {
    for (const [k, v] of Object.entries(input.headers)) {
      if (k && v !== undefined) cleanHeaders[String(k)] = String(v);
    }
  }
  if (input.bearerToken) {
    cleanHeaders.Authorization = `Bearer ${String(input.bearerToken).trim()}`;
  }

  remoteMcps[id] = {
    id,
    name: String(input.name || id).slice(0, 80),
    url: String(input.url).trim(),
    headers: cleanHeaders,
    enabled: input.enabled !== false,
    updatedAt: new Date().toISOString()
  };

  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('mcps:v1', JSON.stringify(remoteMcps));
    loadedAt = Date.now();
  }
  return listRemoteMcps().find(m => m.id === id);
}

export async function deleteRemoteMcp(env, id) {
  if (!remoteMcps[id]) return false;
  delete remoteMcps[id];
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('mcps:v1', JSON.stringify(remoteMcps));
    loadedAt = Date.now();
  }
  return true;
}

async function rpcRemoteMcp(mcp, method, params = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(mcp.headers || {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`Remote MCP HTTP ${res.status}`);
    const json = await res.json();
    if (json?.error) throw new Error(json.error.message || 'Remote MCP RPC error');
    return json?.result;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverRemoteMcpTools(mcpIds = null) {
  const targets = Object.values(remoteMcps).filter(m =>
    m.enabled && (!Array.isArray(mcpIds) || !mcpIds.length || mcpIds.includes(m.id))
  );
  const tools = [];
  await Promise.all(targets.map(async mcp => {
    try {
      const result = await rpcRemoteMcp(mcp, 'tools/list', {}, 6000);
      for (const t of result?.tools || []) {
        if (!t?.name) continue;
        tools.push({
          mcpId: mcp.id,
          originalName: t.name,
          namespacedName: `mcp_${mcp.id}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
          description: `[MCP:${mcp.name}] ${t.description || ''}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} }
        });
      }
    } catch {}
  }));
  return tools;
}

export async function callRemoteMcpTool(mcpId, toolName, args = {}) {
  const mcp = remoteMcps[mcpId];
  if (!mcp || !mcp.enabled) throw new Error(`Remote MCP ${mcpId} not found or disabled`);
  return await rpcRemoteMcp(mcp, 'tools/call', { name: toolName, arguments: args }, 12000);
}

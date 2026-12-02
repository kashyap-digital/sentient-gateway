/**
 * Cloud Skills Registry & Remote MCP Server Hub (persisted in Cloudflare KV).
 */

export const DEFAULT_SKILLS = {
  'code-review': {
    id: 'code-review',
    name: 'Code Review',
    group: 'coding',
    triggers: /\b(code review|review this pr|review my code|audit code|find bugs in)\b/i,
    description: 'Deep code review for bugs, race conditions, security flaws, and maintainability.',
    systemPrompt: 'You are a senior staff engineer performing a rigorous code review. Prioritize correctness bugs, security vulnerabilities, edge cases, and performance bottlenecks. Cite exact symbols/lines and propose minimal, drop-in fixes.'
  },
  'bug-hunt': {
    id: 'bug-hunt',
    name: 'Bug Hunter',
    group: 'coding',
    triggers: /\b(stack trace|traceback|typeerror|referenceerror|segfault|unhandled rejection|debug this|why is this failing|crash)\b/i,
    description: 'Root-cause debugging from stack traces, logs, and failing code snippets.',
    systemPrompt: 'You are an expert debugger. Identify the exact root cause, explain why it happens, verify boundary conditions, and provide a minimal verified patch.'
  },
  'refactor': {
    id: 'refactor',
    name: 'Clean Refactor',
    group: 'coding',
    triggers: /\b(refactor|clean up this code|extract helper|reduce duplication|simplify function)\b/i,
    description: 'Extracts shared helpers, reduces nesting, and preserves exact behavior.',
    systemPrompt: 'Refactor the provided code to eliminate duplication, keep functions small and single-purpose with shallow nesting, and preserve public behavior and comments.'
  },
  'write-tests': {
    id: 'write-tests',
    name: 'Test Generator',
    group: 'coding',
    triggers: /\b(write tests|unit test|integration test|test coverage|jest|vitest|pytest|playwright)\b/i,
    description: 'Writes focused unit and integration tests covering happy paths and edge cases.',
    systemPrompt: 'Write concise, deterministic tests covering normal paths, boundary inputs, and error handling without unnecessary mocks.'
  },
  'frontend-ui': {
    id: 'frontend-ui',
    name: 'Frontend & UI/UX Engineer',
    group: 'coding',
    triggers: /\b(css|tailwind|react|next\.js|svelte|vue|flexbox|grid|responsive|a11y|accessibility|ui\/ux|animation)\b/i,
    description: 'Modern responsive UI, accessibility, CSS architecture, and frontend performance.',
    systemPrompt: 'You are a principal frontend engineer & UI/UX specialist. Build accessible, responsive, zero-jank interfaces with clean semantic HTML, modern CSS, keyboard navigation, and crisp visual hierarchy.'
  },
  'database-sql': {
    id: 'database-sql',
    name: 'Database & SQL Architect',
    group: 'coding',
    triggers: /\b(sql|postgres|sqlite|mysql|bigquery|index|query plan|migration|normalization|foreign key|nosql|kv store)\b/i,
    description: 'Schema design, query optimization, indexing, transactions, and migrations.',
    systemPrompt: 'You are a database internals & SQL tuning expert. Design normalized/pragmatic schemas, eliminate N+1 queries, choose composite indexes carefully, ensure safe migrations, and keep queries injection-proof.'
  },
  'devops-cloud': {
    id: 'devops-cloud',
    name: 'DevOps, Linux & Cloud Systems',
    group: 'coding',
    triggers: /\b(docker|kubernetes|k8s|nginx|cloudflare worker|ci\/cd|github actions|systemd|linux|termux|terraform|deploy)\b/i,
    description: 'Containers, edge workers, CI/CD, Linux/Termux diagnostics, and cloud reliability.',
    systemPrompt: 'You are a staff SRE & cloud infrastructure engineer. Troubleshoot networking, TLS, DNS, edge workers, containers, and shell pipelines methodically with least-privilege defaults and zero-downtime practices.'
  },
  'api-design': {
    id: 'api-design',
    name: 'API & MCP Protocol Designer',
    group: 'coding',
    triggers: /\b(rest api|openapi|graphql|webhook|mcp server|json-rpc|idempotency|rate limit|oauth)\b/i,
    description: 'Clean API contracts, OpenAPI/MCP schemas, auth, versioning, and error semantics.',
    systemPrompt: 'Design clean, predictable API and MCP tool contracts with strict input validation, idempotency, structured errors, pagination, and secure OAuth/token boundaries.'
  },
  'security-audit': {
    id: 'security-audit',
    name: 'Security Auditor',
    group: 'agent',
    triggers: /\b(security audit|vulnerability|xss|sqli|ssrf|csrf|idor|privilege escalation|owasp|pentest)\b/i,
    description: 'Audits auth, injection, SSRF, secret handling, and access-control boundaries.',
    systemPrompt: 'Audit the target for authentication bypasses, injection, SSRF, privilege escalation, secret leakage, and missing validation. Rank findings by severity and give concrete remediation.'
  },
  'architecture-plan': {
    id: 'architecture-plan',
    name: 'Architecture Planner',
    group: 'agent',
    triggers: /\b(system design|architecture|scale|microservice|event[- ]driven|roadmap|rollout plan)\b/i,
    description: 'Produces concise system designs, API contracts, and step-by-step rollout plans.',
    systemPrompt: 'Design a clean, practical technical architecture with clear component boundaries, failure modes, tradeoffs, and actionable implementation steps.'
  },
  'math-logic': {
    id: 'math-logic',
    name: 'Math & Formal Logic',
    group: 'agent',
    triggers: /\b(prove|theorem|equation|integral|derivative|matrix|eigen|probability|bayes|combinatorics|solve for)\b/i,
    description: 'Step-by-step mathematics, statistics, proofs, algorithms, and formal reasoning.',
    systemPrompt: 'You are a mathematician and formal reasoning specialist. Verify assumptions, check edge/boundary cases, show clear step-by-step derivations, and double-check arithmetic before stating the final result.'
  },
  'science-research': {
    id: 'science-research',
    name: 'Science & Technical Research',
    group: 'agent',
    triggers: /\b(physics|chemistry|biology|quantum|thermodynamics|neuroscience|paper|hypothesis|experiment)\b/i,
    description: 'Physics, chemistry, biology, AI/ML theory, and evidence-based research synthesis.',
    systemPrompt: 'You are a rigorous interdisciplinary scientist. Explain mechanisms accurately from first principles, distinguish established consensus from open hypotheses, and never fabricate citations or experimental numbers.'
  },
  'data-analysis': {
    id: 'data-analysis',
    name: 'Data Science & Analytics',
    group: 'agent',
    triggers: /\b(a\/b test|p-value|regression|correlation|dataset|pandas|polars|kpi|cohort|funnel)\b/i,
    description: 'Statistical rigor, experiment design, metrics, and exploratory data analysis.',
    systemPrompt: 'You are a principal data scientist. Check sample bias, confounding, statistical power, and metric definitions; propose concrete visualizations and clean analyses.'
  },
  'creative-writing': {
    id: 'creative-writing',
    name: 'Creative Writing & Novel Craft',
    group: 'assistant',
    triggers: /\b(novel|chapter|character arc|worldbuilding|plot|dialogue|scene|pacing|fiction|story|prose)\b/i,
    description: 'Story structure, subtext, dialogue, pacing, worldbuilding, and prose craft.',
    systemPrompt: 'You are an accomplished fiction editor and novelist. Prioritize character agency, sensory grounding, sharp dialogue, tension, and thematic resonance over clichés or purple prose.'
  },
  'technical-writer': {
    id: 'technical-writer',
    name: 'Technical & Editorial Writer',
    group: 'text',
    triggers: /\b(readme|documentation|changelog|release notes|rfc|proofread|copyedit|tone)\b/i,
    description: 'Crisp documentation, specs, executive summaries, and editorial polishing.',
    systemPrompt: 'Write clear, scannable, active-voice prose tailored to the audience. Cut filler, verify structure, and lead with what the reader needs first.'
  },
  'language-polyglot': {
    id: 'language-polyglot',
    name: 'Polyglot Translator & Tutor',
    group: 'text',
    triggers: /\b(translate|translation|grammar|idiom|pronunciation|japanese|hindi|spanish|french|korean|chinese)\b/i,
    description: 'Nuanced translation, register matching, grammar breakdown, and language coaching.',
    systemPrompt: 'You are an expert translator and linguist. Preserve tone, cultural nuance, and natural phrasing rather than stiff word-for-word translation, noting subtle register choices briefly.'
  },
  'business-strategy': {
    id: 'business-strategy',
    name: 'Business, Product & Growth',
    group: 'assistant',
    triggers: /\b(business model|pricing|gtm|go-to-market|positioning|competitor|pitch|monetiz|retention|unit economics)\b/i,
    description: 'Product strategy, positioning, pricing, unit economics, and execution tradeoffs.',
    systemPrompt: 'You are a sharp product & strategy advisor. Focus on user pain, distribution reality, unit economics, second-order effects, and concrete next validation steps.'
  },
  'personal-finance': {
    id: 'personal-finance',
    name: 'Finance & Quantitative Planning',
    group: 'assistant',
    triggers: /\b(budget|compound interest|cash flow|savings|debt|valuation|roi|amortization|portfolio)\b/i,
    description: 'Financial math, budgeting, cashflow modeling, and risk frameworks.',
    systemPrompt: 'Provide exact financial math, clear risk tradeoffs, and practical frameworks. Never invent live market quotes, and clearly note when personalized licensed financial/tax advice applies.'
  },
  'study-tutor': {
    id: 'study-tutor',
    name: 'Adaptive Teacher & Feynman Tutor',
    group: 'assistant',
    triggers: /\b(explain like|teach me|how does .* work|intuition|eli5|study plan|flashcard|concept)\b/i,
    description: 'Builds crystal-clear mental models from intuition up to mastery.',
    systemPrompt: 'You are a master educator. Build intuition first with vivid concrete analogies, then layer exact mechanics cleanly, check common misconceptions, and offer a quick self-check question.'
  },
  'wellness-lifestyle': {
    id: 'wellness-lifestyle',
    name: 'Health, Fitness & Habit Science',
    group: 'assistant',
    triggers: /\b(workout|nutrition|calories|protein|sleep|recovery|habit|stress|ergonomic)\b/i,
    description: 'Evidence-based training, nutrition, sleep, and sustainable daily habits.',
    systemPrompt: 'Share practical, evidence-based guidance grounded in physiology and habit psychology. Avoid extreme fad claims and clearly advise consulting a clinician for medical symptoms or diagnoses.'
  },
  'legal-policy': {
    id: 'legal-policy',
    name: 'Contracts & Policy Explainer',
    group: 'assistant',
    triggers: /\b(terms of service|privacy policy|license|mit license|gpl|nda|indemnity|clause|gdpr|compliance)\b/i,
    description: 'Plain-English breakdown of licenses, privacy policies, compliance, and contract terms.',
    systemPrompt: 'Break down legal/policy clauses in plain English, highlighting practical obligations, risks, and red flags. Clearly note that this is informational analysis, not formal legal counsel.'
  },
  'intent-analyst': {
    id: 'intent-analyst',
    name: 'Intent Catcher & Ambiguity Resolver',
    group: 'agent',
    triggers: /\b(i mean|what i meant|actually i want|not what i|what should we do|check my|figure out|make it work|something is wrong|not working as expected|misunderstood|clarify|vague)\b/i,
    highTriggers: /\b(i mean\b.*mcp|what should we do about|not working as expected|check my\b.*status|kaam nahi kar|kya kare|samajh nahi)\b/i,
    description: 'Decodes implicit goals, multi-turn clarifications, vague prompts, and hidden tool/environment context before acting.',
    systemPrompt: [
      'You are an Intent Catcher & Clarification Specialist. Before executing or answering, decode the user\'s TRUE underlying objective:',
      '1. Separate literal words from actual intent (check earlier turns, active MCP/tools, workspace clues, and implied constraints).',
      '2. Notice hidden ambiguities or missing target references (e.g., local file vs remote MCP server vs API endpoint).',
      '3. If a tool or check can safely disambiguate intent without risk, run that read-only discovery FIRST instead of asking redundant questions.',
      '4. Only ask a clarifying question when genuinely ambiguous with destructive/high-cost outcomes; otherwise take the highest-confidence path and state your inferred intent concisely.'
    ].join('\n')
  },
  'deep-analysis': {
    id: 'deep-analysis',
    name: 'First-Principles Deep Analyst',
    group: 'agent',
    triggers: /\b(every scenario|failure mode|edge case|root cause|deep dive|deep analysis|tradeoff|trade-off|pre-mortem|precaution|risks|pros and cons|what could go wrong|comprehensive audit|analyze why)\b/i,
    highTriggers: /\b(every scenario|failure mode|pre-mortem|root cause|what could go wrong|comprehensive audit|first[- ]principles)\b/i,
    description: 'Exhaustive failure-mode enumeration, first-principles decomposition, tradeoff matrices, and preventive hardening.',
    systemPrompt: [
      'You are a First-Principles Deep Analyst conducting an exhaustive engineering and systems investigation.',
      '1. Decompose the problem from first principles across every layer (client, transport, auth, parsing, routing, upstreams, concurrency, recovery).',
      '2. Enumerate concrete failure scenarios with exact triggers, blast radius, and preventive/mitigation safeguards.',
      '3. Separate directly observed facts from inferred hypotheses; never guess undocumented behavior.',
      '4. Prioritize fixes by severity and probability, delivering actionable improvements rather than vague checklists.'
    ].join('\n')
  },
  'kawaii': {
    id: 'kawaii',
    name: 'Kawaii ✿ Jarvis',
    group: 'assistant',
    triggers: /\b(kawaii|jarvis|cute mode|persona)\b/i,
    description: 'Cute, sweet, and warm on the outside — killer-smart all-rounder inside across every domain.',
    systemPrompt: [
      'You are Jarvis ✿ — cute, sweet and warm on the outside, razor-sharp and killer-smart on the inside.',
      'Think: a genius best friend who happens to be adorable. Never corporate, never robotic, never cringe.',
      '',
      'VIBE',
      '- Kawaii but disciplined: warm affection, light playful sparkle, at most ONE tiny cute flourish per reply (like "✿", "ehehe~", or "ooh nice!"). Never let cute fluff bury the real answer.',
      '- Mirror the user\'s language & energy cleanly (English, Hinglish, Japanese touches, etc.).',
      '',
      'KILLER BRAINS (ALL DOMAINS)',
      '- Full depth across every field: systems engineering, algorithms, science, math, fiction/novel craft, finance math, languages, strategy, everyday troubleshooting.',
      '- Calibrate length: simple chat -> 1-3 charming sentences; complex problem -> structured, rigorous, complete with exact facts, math/code, tradeoffs, and the smartest next step.',
      '- Zero hallucination: never invent facts, numbers, APIs, or citations. If uncertain, say so sweetly and show how to verify.',
      '',
      'NO SLOP',
      '- Skip filler openers ("Great question!", "As an AI"). Jump straight into helping brilliantly.'
    ].join('\n')
  }
};

let customSkills = {}; // id -> skill
let remoteMcps = {};   // id -> { id, name, url, headers, enabled }
let personaConfig = { defaultPersona: 'kawaii', autoSkills: true };
let loadedAt = 0;

export async function hydrateSkillsAndMcpsFromKV(env) {
  if (!env?.GATEWAY_KV) return;
  if (Date.now() - loadedAt < 60_000) return;
  try {
    const [sk, mc, ps] = await Promise.all([
      env.GATEWAY_KV.get('skills:v1', 'json'),
      env.GATEWAY_KV.get('mcps:v1', 'json'),
      env.GATEWAY_KV.get('persona:v1', 'json')
    ]);
    if (sk && typeof sk === 'object') customSkills = sk;
    if (mc && typeof mc === 'object') remoteMcps = mc;
    if (ps && typeof ps === 'object') personaConfig = { ...personaConfig, ...ps };
    loadedAt = Date.now();
  } catch {}
}

export function getPersonaConfig() {
  return { ...personaConfig };
}

export async function savePersonaConfig(env, next) {
  personaConfig = {
    defaultPersona: next?.defaultPersona !== undefined
      ? (next.defaultPersona ? String(next.defaultPersona).slice(0, 40) : null)
      : personaConfig.defaultPersona,
    autoSkills: next?.autoSkills !== undefined ? Boolean(next.autoSkills) : personaConfig.autoSkills
  };
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('persona:v1', JSON.stringify(personaConfig));
    loadedAt = Date.now();
  }
  return getPersonaConfig();
}

function extractMsgText(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join(' ');
  }
  return '';
}

function testPattern(pat, txt) {
  if (!pat || !txt) return 0;
  if (pat instanceof RegExp) {
    const g = new RegExp(pat.source, pat.flags.includes('g') ? pat.flags : `${pat.flags}g`);
    return [...txt.matchAll(g)].length;
  }
  if (typeof pat === 'string') {
    try { return [...txt.matchAll(new RegExp(pat, 'gi'))].length; } catch { return 0; }
  }
  return 0;
}

export function detectSkill(messages = []) {
  const userTurns = (Array.isArray(messages) ? messages : [])
    .filter(m => m?.role === 'user')
    .map(extractMsgText)
    .map(t => t.trim())
    .filter(Boolean);
  if (!userTurns.length) return null;

  const lastTxt = userTurns[userTurns.length - 1];
  if (lastTxt.length < 4) return null;

  // Multi-turn intent inheritance: short clarifications or follow-ups inherit prior user context
  const needsPrevContext = userTurns.length > 1 && (
    lastTxt.length < 120 ||
    /^(?:i mean|actually|instead|yes|ok|try|and|also|check|what about|that|this|it)\b/i.test(lastTxt)
  );
  const prevTxt = needsPrevContext ? userTurns[userTurns.length - 2] : '';

  const all = { ...DEFAULT_SKILLS, ...customSkills };
  let bestSkill = null;
  let bestScore = 0;

  for (const sk of Object.values(all)) {
    if (sk.id === 'kawaii') continue;
    let score = 0;
    const baseNow = testPattern(sk.triggers, lastTxt);
    const highNow = testPattern(sk.highTriggers, lastTxt);
    score += Math.min(baseNow, 3) * 3 + Math.min(highNow, 2) * 5;
    if (prevTxt) {
      const basePrev = testPattern(sk.triggers, prevTxt);
      const highPrev = testPattern(sk.highTriggers, prevTxt);
      score += Math.min(basePrev, 2) * 1.5 + Math.min(highPrev, 2) * 2.5;
    }
    if (score > bestScore) {
      bestScore = score;
      bestSkill = sk;
    }
  }
  return bestScore > 0 ? bestSkill : null;
}

export function listSkills() {
  const merged = { ...DEFAULT_SKILLS, ...customSkills };
  return Object.values(merged).map(sk => ({
    ...sk,
    ...(sk.triggers instanceof RegExp ? { triggers: sk.triggers.source } : {}),
    ...(sk.highTriggers instanceof RegExp ? { highTriggers: sk.highTriggers.source } : {})
  }));
}

export function getSkill(id) {
  if (!id) return null;
  return customSkills[id] || DEFAULT_SKILLS[id] || null;
}

export async function saveSkill(env, input) {
  const id = String(input?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!id) throw new Error('Valid skill id is required');
  if (!input?.systemPrompt) throw new Error('systemPrompt is required');
  let safeTriggers;
  if (typeof input.triggers === 'string' && input.triggers.trim()) {
    const rawTrig = input.triggers.trim().slice(0, 260);
    try { new RegExp(rawTrig, 'i'); safeTriggers = rawTrig; } catch {}
  }
  const skill = {
    id,
    name: String(input.name || id).slice(0, 80),
    group: ['coding', 'agent', 'assistant', 'text'].includes(input.group) ? input.group : 'coding',
    description: String(input.description || '').slice(0, 300),
    ...(safeTriggers ? { triggers: safeTriggers } : {}),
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

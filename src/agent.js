import {
  routeChatCompletion,
  routeImageGeneration,
  routeEmbeddings
} from './router.js';
import {
  getSkill,
  listSkills,
  saveSkill,
  compileSkillSystemPrompt,
  discoverRemoteMcpTools,
  callRemoteMcpTool
} from './skills.js';
import {
  getStatusSnapshot,
  getEvolutionSnapshot,
  stageEvolutionProposal,
  resolveEvolutionProposal,
  bumpConfigEpoch,
  resolveRenderEndpoint,
  noteRenderBridgePing,
  getServerManagerConfig,
  savePublishPack,
  listSchedules,
  runServerEvolutionCycle,
  runServerManagerAction,
  updateServerManagerConfig,
  getFilteredDebugLogs,
  getSubsystemsSnapshot,
  forceReviveSubsystem,
  createPreHealCheckpoint,
  recordWatchdogHealEvent,
  checkAndRollbackWatchdogIfWorse,
  recordDebugLog,
  beatSubsystem
} from './state.js';
import { fetchExternalResearchChannel } from './sync.js';
import { sendAlertNow } from './alerts.js';
import { executeStructuredJson } from './structured.js';

const BUILTIN_AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'gateway_status',
      description: 'Inspect live provider health, active keys, Workers AI Neurons, and auto-updated free model counts.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_list_skills',
      description: 'List available cloud coding and agent skills stored on the gateway.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_embed',
      description: 'Compute a vector embedding for a text snippet.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_generate_image',
      description: 'Generate an image from a prompt and return image metadata.',
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch and extract clean readable text and title from any public https:// webpage URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http/https URL to fetch' },
          maxChars: { type: 'integer', default: 10000 }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_list_schedules',
      description: 'List active recurring cron schedules configured in the gateway.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'gateway_run_pipeline_step',
      description: 'Execute a named multi-stage Smart Pipeline (e.g. deep-intent-research, code-audit-fix, novel-publish-prep) with input text.',
      parameters: {
        type: 'object',
        properties: {
          pipelineId: { type: 'string' },
          input: { type: 'string' }
        },
        required: ['pipelineId', 'input']
      }
    }
  }
];

function isSafeWebFetchUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  return !(
    h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal') ||
    /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^0\./.test(h)
  );
}

async function executeAgentTool(env, ctx, name, args, remoteToolMap) {
  if (name === 'gateway_status') {
    const snap = getStatusSnapshot(env);
    return JSON.stringify({
      bindings: snap.bindings,
      quota: {
        neuronsToday: snap.quota?.workersAiNeuronsToday,
        softCap: snap.quota?.workersAiSoftCap,
        savedTokensEst: snap.quota?.savedTokensEst
      },
      renderBridge: snap.renderBridge,
      evolution: snap.evolution,
      autoUpdate: snap.autoUpdate?.groupDiscoveryCounts
    });
  }
  if (name === 'gateway_list_skills') {
    return JSON.stringify(listSkills().map(s => ({ id: s.id, name: s.name, group: s.group, description: s.description })));
  }
  if (name === 'gateway_embed') {
    const r = await routeEmbeddings({ env, input: String(args?.text || '') });
    if (!r.ok) return JSON.stringify({ error: r.error });
    const vec = r.json?.data?.[0]?.embedding || [];
    return JSON.stringify({ provider: r.provider, model: r.model, dimensions: vec.length });
  }
  if (name === 'gateway_generate_image') {
    const r = await routeImageGeneration({ env, ctx, prompt: String(args?.prompt || '') });
    if (!r.ok) return JSON.stringify({ error: r.error });
    return JSON.stringify({
      provider: r.provider,
      model: r.model,
      b64_len: r.json?.data?.[0]?.b64_json?.length || 0,
      mime_type: r.json?.data?.[0]?.mime_type || 'image/png',
      note: 'Image generated successfully'
    });
  }
  if (name === 'web_fetch') {
    const url = String(args?.url || '').trim();
    if (!isSafeWebFetchUrl(url)) return JSON.stringify({ error: 'Invalid or private URL blocked' });
    const maxChars = Math.min(20000, Math.max(500, Number(args?.maxChars || 10000)));
    // Prefer Render Companion web extractor if online, fallback to Edge fetch
    const off = await tryOffloadToRender({
      env, ctx, path: '/mcp',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'render_fetch_web', arguments: { url, maxChars } } },
      timeoutMs: 8000
    });
    if (off.offloaded && off.json?.result?.content?.[0]?.text) {
      return off.json.result.content[0].text;
    }
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'SentientGateway/2.1' }, signal: AbortSignal.timeout(8000) });
      const html = await r.text();
      const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxChars);
      return JSON.stringify({ status: r.status, via: 'edge', url, title, text });
    } catch (err) {
      return JSON.stringify({ error: err?.message || 'Web fetch failed' });
    }
  }
  if (name === 'gateway_list_schedules') {
    return JSON.stringify(listSchedules());
  }
  if (name === 'gateway_run_pipeline_step') {
    const res = await runSmartPipeline({ env, ctx, pipelineOrId: String(args?.pipelineId || ''), input: String(args?.input || '') });
    return JSON.stringify({ ok: res.ok, output: res.output || res.error, durationMs: res.durationMs });
  }

  const remote = remoteToolMap.get(name);
  if (remote) {
    try {
      const res = await callRemoteMcpTool(remote.mcpId, remote.originalName, args || {}, env);
      beatSubsystem('mcp_hub', { ok: true });
      return typeof res === 'string' ? res : JSON.stringify(res);
    } catch (err) {
      beatSubsystem('mcp_hub', { ok: false, error: err?.message });
      return JSON.stringify({ error: err?.message || 'Remote MCP tool execution failed' });
    }
  }

  return JSON.stringify({ error: `Unknown tool: ${name}` });
}

export async function runGatewayAgentLoop({
  env,
  ctx,
  messages,
  group = 'agent',
  skillId = null,
  useMcps = null,
  maxSteps = 5,
  sessionKey = null
}) {
  const skill = getSkill(skillId);
  const resolvedGroup = skill?.group || group || 'agent';

  const workingMsgs = [...(messages || [])];
  if (skill) {
    workingMsgs.unshift({
      role: 'system',
      content: `[Active Skill: ${skill.name} v${skill.version || '1.0.0'} | Permissions: ${(skill.requiredPermissions || ['read']).join(',')}]\n${compileSkillSystemPrompt(skill)}`
    });
  }

  const effectiveUseMcps = Array.isArray(useMcps)
    ? useMcps
    : (skill?.requiredMcps?.length ? skill.requiredMcps : null);

  const remoteTools = (Array.isArray(effectiveUseMcps) && effectiveUseMcps.length === 0)
    ? []
    : await discoverRemoteMcpTools(Array.isArray(effectiveUseMcps) ? effectiveUseMcps : null, env);

  const allowConsequential = !skill || (skill.requiredPermissions || []).includes('consequential');
  const reqTools = skill?.requiredTools?.length && !skill.requiredTools.includes('*')
    ? new Set(skill.requiredTools)
    : null;

  const remoteToolMap = new Map();
  let tools = [...BUILTIN_AGENT_TOOLS];
  if (reqTools) {
    tools = tools.filter(t => reqTools.has(t.function?.name));
  }
  for (const rt of remoteTools) {
    if (!allowConsequential && rt.riskLevel === 'consequential') continue;
    if (reqTools && !reqTools.has(rt.originalName) && !reqTools.has(rt.namespacedName) && !(skill?.requiredMcps || []).includes(rt.mcpId)) {
      continue;
    }
    remoteToolMap.set(rt.namespacedName, rt);
    tools.push({
      type: 'function',
      function: {
        name: rt.namespacedName,
        description: rt.description,
        parameters: rt.inputSchema
      }
    });
  }

  const stepsCap = Math.min(Math.max(1, Number(maxSteps) || 5), 6);
  const toolTrace = [];
  let lastResult = null;

  for (let step = 1; step <= stepsCap; step++) {
    const res = await routeChatCompletion({
      env,
      ctx,
      payload: {
        model: resolvedGroup,
        messages: workingMsgs,
        tools,
        tool_choice: 'auto',
        stream: false,
        max_tokens: 2048
      },
      forcedGroup: resolvedGroup,
      sessionKey
    });

    if (!res.ok) return { ok: false, status: res.status || 503, error: res.error, toolTrace, attempts: res.attempts };
    lastResult = res;

    const msg = res.json?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (!toolCalls.length) {
      return {
        ok: true,
        group: resolvedGroup,
        provider: res.provider,
        model: res.model,
        skill: skill?.id || null,
        steps: step,
        toolTrace,
        reply: msg.content || '',
        json: res.json
      };
    }

    workingMsgs.push({
      role: 'assistant',
      content: msg.content || null,
      tool_calls: toolCalls
    });

    for (const tc of toolCalls) {
      const fnName = tc.function?.name || 'unknown';
      let fnArgs = {};
      try { fnArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch {}
      const started = Date.now();
      let toolOut = '';
      let toolOk = true;
      try {
        toolOut = await executeAgentTool(env, ctx, fnName, fnArgs, remoteToolMap);
      } catch (err) {
        toolOk = false;
        toolOut = JSON.stringify({ error: err.message });
      }
      toolTrace.push({
        step,
        tool: fnName,
        args: fnArgs,
        ok: toolOk,
        durationMs: Date.now() - started,
        outputPreview: String(toolOut).slice(0, 200)
      });
      workingMsgs.push({
        role: 'tool',
        tool_call_id: tc.id || `call_${step}_${fnName}`,
        name: fnName,
        content: String(toolOut)
      });
    }
  }

  return {
    ok: true,
    group: resolvedGroup,
    provider: lastResult?.provider,
    model: lastResult?.model,
    skill: skill?.id || null,
    steps: stepsCap,
    maxStepsReached: true,
    toolTrace,
    reply: lastResult?.json?.choices?.[0]?.message?.content || '',
    json: lastResult?.json
  };
}

/**
 * Smart Pipeline Management System (KV-persisted workflows with sequential, parallel, JSON & agent stages).
 */
export const DEFAULT_PIPELINES = {
  'code-audit-fix': {
    id: 'code-audit-fix',
    name: 'Code Audit -> Security -> Verified Fix',
    builtin: true,
    description: '3-stage engineering pipeline: bug/logic review, security vulnerability scan, and minimal drop-in patch.',
    steps: [
      {
        id: 'review',
        type: 'llm',
        group: 'coding',
        skill: 'code-review',
        maxTokens: 1200,
        promptTemplate: 'Perform a rigorous bug, edge-case, and logic review on this input:\n\n{{input}}'
      },
      {
        id: 'security',
        type: 'llm',
        group: 'agent',
        skill: 'security-audit',
        maxTokens: 1000,
        promptTemplate: 'Original code/context:\n{{input}}\n\nReview findings:\n{{steps.review}}\n\nIdentify any injection, auth, secret-exposure, or resource-exhaustion vulnerabilities concisely.'
      },
      {
        id: 'patch',
        type: 'llm',
        group: 'coding',
        skill: 'bug-hunt',
        maxTokens: 2048,
        promptTemplate: 'Original input:\n{{input}}\n\nReview:\n{{steps.review}}\n\nSecurity findings:\n{{steps.security}}\n\nProvide a concise, verified drop-in fix and verification steps.'
      }
    ]
  },
  'deep-intent-research': {
    id: 'deep-intent-research',
    name: 'Intent Decode -> Parallel Deep Analysis -> Action Plan',
    builtin: true,
    description: 'Decodes true user intent, fans out parallel root-cause & architecture checks, and synthesizes the smartest action plan.',
    steps: [
      {
        id: 'intent',
        type: 'llm',
        group: 'agent',
        skill: 'intent-analyst',
        maxTokens: 800,
        promptTemplate: 'Decode the true underlying objective, hidden constraints, and key questions in this request:\n\n{{input}}'
      },
      {
        id: 'parallel_probe',
        type: 'parallel',
        branches: [
          {
            id: 'risks',
            group: 'agent',
            skill: 'deep-analysis',
            maxTokens: 900,
            promptTemplate: 'User request:\n{{input}}\nDecoded intent:\n{{steps.intent}}\n\nEnumerate top failure scenarios, edge cases, and preventive precautions.'
          },
          {
            id: 'architecture',
            group: 'agent',
            skill: 'architecture-plan',
            maxTokens: 900,
            promptTemplate: 'User request:\n{{input}}\nDecoded intent:\n{{steps.intent}}\n\nOutline the cleanest practical solution architecture and concrete implementation steps.'
          }
        ]
      },
      {
        id: 'synthesis',
        type: 'llm',
        group: 'assistant',
        maxTokens: 1600,
        promptTemplate: 'Synthesize these analyses into one crisp, decisive executive action plan for the user.\n\nOriginal request:\n{{input}}\n\nIntent:\n{{steps.intent}}\n\nParallel Analysis:\n{{prev}}'
      }
    ]
  },
  'spec-to-build': {
    id: 'spec-to-build',
    name: 'Spec -> Code Build -> Unit Tests',
    builtin: true,
    description: 'Turns a feature idea into architecture spec, clean implementation, and deterministic test cases.',
    steps: [
      {
        id: 'spec',
        type: 'llm',
        group: 'agent',
        skill: 'architecture-plan',
        maxTokens: 1000,
        promptTemplate: 'Turn this feature request into a concise technical spec with edge cases:\n\n{{input}}'
      },
      {
        id: 'code',
        type: 'llm',
        group: 'coding',
        maxTokens: 2048,
        promptTemplate: 'Implement clean, modular code matching this spec:\n\n{{steps.spec}}\n\nOriginal request:\n{{input}}'
      },
      {
        id: 'tests',
        type: 'llm',
        group: 'coding',
        skill: 'write-tests',
        maxTokens: 1400,
        promptTemplate: 'Write concise unit/edge-case tests for this implementation:\n\n{{steps.code}}'
      }
    ]
  },
  'smart-content-polish': {
    id: 'smart-content-polish',
    name: 'Draft -> Critique -> Final Polish',
    builtin: true,
    description: 'Drafts content, runs an editorial accuracy pass, and delivers a sharp final version.',
    steps: [
      {
        id: 'draft',
        type: 'llm',
        group: 'assistant',
        maxTokens: 1500,
        promptTemplate: 'Create a strong initial draft for:\n\n{{input}}'
      },
      {
        id: 'critique',
        type: 'llm',
        group: 'text',
        skill: 'technical-writer',
        maxTokens: 800,
        promptTemplate: 'Critique clarity, structure, accuracy gaps, and filler in this draft (bullet list):\n\n{{steps.draft}}'
      },
      {
        id: 'polish',
        type: 'llm',
        group: 'text',
        maxTokens: 1500,
        promptTemplate: 'Rewrite and polish the draft applying every critique point cleanly:\n\nDraft:\n{{steps.draft}}\n\nCritique:\n{{steps.critique}}'
      }
    ]
  },
  'novel-publish-prep': {
    id: 'novel-publish-prep',
    name: 'Novel -> Royal Road / ScribbleHub / Inkstone Publish Pack',
    builtin: true,
    description: 'Polishes a novel chapter and synthesizes clean Royal Road HTML, ScribbleHub HTML, Inkstone text, Author Notes, and teaser announcement.',
    steps: [
      {
        id: 'polish',
        type: 'llm',
        group: 'assistant',
        skill: 'creative-writing',
        maxTokens: 1800,
        promptTemplate: 'Check pacing, typos, and paragraph breaks cleanly without changing the author voice. Output brief polish notes + any typo fixes:\n\n{{input}}'
      },
      {
        id: 'formats',
        type: 'parallel',
        branches: [
          {
            id: 'royalroad',
            group: 'text',
            maxTokens: 1200,
            promptTemplate: 'Create a warm, engaging Royal Road Author Note (top pre-chapter note + short bottom hook encouraging ratings/follows) + clean <p> formatted excerpt/recap based on:\n{{input}}'
          },
          {
            id: 'teaser',
            group: 'text',
            maxTokens: 800,
            promptTemplate: 'Create a 2-sentence spoiler-free chapter release announcement for Discord/Telegram + 5 genre/trope tags from:\n{{input}}'
          }
        ]
      },
      {
        id: 'bundle',
        type: 'json',
        group: 'agent',
        schema: {
          type: 'object',
          required: ['title', 'summary', 'royalRoadAuthorNote', 'scribbleHubBlurb', 'inkstoneSummary', 'announcementPost', 'tags'],
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            royalRoadAuthorNote: { type: 'string' },
            scribbleHubBlurb: { type: 'string' },
            inkstoneSummary: { type: 'string' },
            announcementPost: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } }
          }
        },
        promptTemplate: 'Package a structured multi-platform release bundle JSON from:\nInput:\n{{input}}\n\nPolish Notes:\n{{steps.polish}}\n\nFormatted Snippets:\n{{prev}}'
      }
    ]
  }
};

let customPipelines = {};
const pipelineRuns = []; // ring buffer (max 25 runs)
let pipelinesLoadedAt = 0;

export async function hydratePipelinesFromKV(env) {
  if (!env?.GATEWAY_KV) return;
  if (Date.now() - pipelinesLoadedAt < 60_000) return;
  try {
    const data = await env.GATEWAY_KV.get('pipelines:v1', 'json');
    if (data && typeof data === 'object') customPipelines = data;
    pipelinesLoadedAt = Date.now();
  } catch {}
}

export function listPipelines() {
  const merged = { ...DEFAULT_PIPELINES, ...customPipelines };
  return Object.values(merged).map(p => ({
    id: p.id,
    name: p.name,
    builtin: Boolean(p.builtin && !customPipelines[p.id]),
    description: p.description || '',
    stepsCount: Array.isArray(p.steps) ? p.steps.length : 0,
    steps: p.steps,
    updatedAt: p.updatedAt || null
  }));
}

export function getPipeline(id) {
  if (!id) return null;
  return customPipelines[id] || DEFAULT_PIPELINES[id] || null;
}

export async function savePipeline(env, input) {
  const id = String(input?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (!id) throw new Error('Valid pipeline id is required');
  if (!Array.isArray(input?.steps) || input.steps.length === 0 || input.steps.length > 10) {
    throw new Error('steps array (1-10 stages) is required');
  }
  const cleanSteps = input.steps.map((st, idx) => ({
    id: String(st.id || `step_${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_'),
    type: ['llm', 'agent', 'json', 'parallel', 'router'].includes(st.type) ? st.type : 'llm',
    group: st.group || 'auto',
    ...(st.model ? { model: String(st.model) } : {}),
    ...(st.skill ? { skill: String(st.skill) } : {}),
    ...(st.system ? { system: String(st.system).slice(0, 4000) } : {}),
    ...(st.promptTemplate ? { promptTemplate: String(st.promptTemplate).slice(0, 8000) } : {}),
    ...(Array.isArray(st.branches) ? { branches: st.branches.slice(0, 4) } : {}),
    ...(st.schema ? { schema: st.schema } : {}),
    ...(st.when ? { when: String(st.when) } : {}),
    ...(st.onError ? { onError: String(st.onError) } : {}),
    ...(st.maxTokens ? { maxTokens: Math.min(8192, Math.max(64, Number(st.maxTokens))) } : {})
  }));
  const pipeline = {
    id,
    name: String(input.name || id).slice(0, 100),
    builtin: false,
    description: String(input.description || '').slice(0, 300),
    steps: cleanSteps,
    updatedAt: new Date().toISOString()
  };
  customPipelines[id] = pipeline;
  bumpConfigEpoch();
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('pipelines:v1', JSON.stringify(customPipelines));
    pipelinesLoadedAt = Date.now();
  }
  return pipeline;
}

export async function deletePipeline(env, id) {
  if (!customPipelines[id]) return false;
  delete customPipelines[id];
  bumpConfigEpoch();
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('pipelines:v1', JSON.stringify(customPipelines));
    pipelinesLoadedAt = Date.now();
  }
  return true;
}

export function listPipelineRuns(limit = 20) {
  return pipelineRuns.slice(0, Math.min(25, Math.max(1, Number(limit) || 20)));
}

function interpolatePipelineTemplate(template, { input, prev, steps, vars }) {
  const base = String(template || '{{prev}}');
  return base
    .replace(/\{\{\s*input\s*\}\}/g, String(input ?? ''))
    .replace(/\{\{\s*prev\s*\}\}/g, String(prev ?? ''))
    .replace(/\{\{\s*steps\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_, sid) => String(steps?.[sid] ?? ''))
    .replace(/\{\{\s*vars\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_, vk) => String(vars?.[vk] ?? ''));
}

function evaluatePipelineCondition(when, { prev, vars }) {
  if (!when || when === 'always') return true;
  if (when.startsWith('if_contains:')) {
    const needle = when.slice('if_contains:'.length).toLowerCase();
    return String(prev || '').toLowerCase().includes(needle);
  }
  if (when.startsWith('if_not_contains:')) {
    const needle = when.slice('if_not_contains:'.length).toLowerCase();
    return !String(prev || '').toLowerCase().includes(needle);
  }
  if (when.startsWith('if_var:')) {
    const [k, v] = when.slice('if_var:'.length).split('=');
    return String(vars?.[k] ?? '') === String(v ?? '');
  }
  return true;
}

async function executeSinglePipelineStep({ env, ctx, step, prompt, vars, sessionKey }) {
  const stepSkill = step.skill ? getSkill(step.skill) : null;
  const targetModel = step.model || step.group || stepSkill?.group || 'auto';
  const forcedGroup = step.model ? null : (step.group || stepSkill?.group || 'auto');
  const maxTokens = step.maxTokens || 1500;

  if (step.type === 'agent') {
    const res = await runGatewayAgentLoop({
      env,
      ctx,
      messages: [{ role: 'user', content: prompt }],
      group: forcedGroup === 'auto' ? 'agent' : forcedGroup,
      skillId: step.skill || null,
      maxSteps: 4,
      sessionKey
    });
    if (!res.ok) return { ok: false, error: res.error, status: res.status };
    return {
      ok: true,
      output: res.reply || '',
      provider: res.provider,
      model: res.model,
      usage: res.json?.usage || null
    };
  }

  if (step.type === 'json') {
    const res = await executeStructuredJson({
      env,
      ctx,
      payload: {
        model: targetModel,
        messages: [
          ...(stepSkill ? [{ role: 'system', content: stepSkill.systemPrompt }] : []),
          ...(step.system ? [{ role: 'system', content: step.system }] : []),
          { role: 'user', content: prompt }
        ],
        max_tokens: maxTokens,
        temperature: 0
      },
      forcedGroup: forcedGroup === 'auto' ? 'agent' : forcedGroup,
      schema: step.schema || null
    });
    if (!res.ok) return { ok: false, error: res.error, status: res.status };
    return {
      ok: true,
      output: JSON.stringify(res.parsed, null, 2),
      parsed: res.parsed,
      provider: res.provider,
      model: res.model,
      usage: res.json?.usage || null
    };
  }

  // 'llm' or 'router'
  const sysMsgs = [];
  if (stepSkill?.systemPrompt) sysMsgs.push({ role: 'system', content: `[Active Skill: ${stepSkill.name}]\n${stepSkill.systemPrompt}` });
  if (step.system) sysMsgs.push({ role: 'system', content: step.system });

  const res = await routeChatCompletion({
    env,
    ctx,
    payload: {
      model: targetModel,
      messages: [...sysMsgs, { role: 'user', content: prompt }],
      max_tokens: maxTokens,
      temperature: step.temperature ?? 0.3,
      stream: false
    },
    forcedGroup,
    sessionKey
  });
  if (!res.ok) return { ok: false, error: res.error, status: res.status };
  const txt = res.json?.choices?.[0]?.message?.content || '';
  if (step.type === 'router') {
    vars.__branch = txt.trim().split(/\s+/)[0].toLowerCase();
  }
  return {
    ok: true,
    output: txt,
    provider: res.provider,
    model: res.model,
    usage: res.json?.usage || null
  };
}

export async function runSmartPipeline({ env, ctx, pipelineOrId, input, vars = {}, sessionKey = null }) {
  const def = typeof pipelineOrId === 'string' ? getPipeline(pipelineOrId) : pipelineOrId;
  if (!def || !Array.isArray(def.steps) || !def.steps.length) {
    return { ok: false, status: 404, error: `Pipeline not found: ${String(pipelineOrId)}` };
  }

  const runId = `pipe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = Date.now();
  const stepOutputs = {};
  const stepTrace = [];
  const runtimeVars = { ...(vars && typeof vars === 'object' ? vars : {}) };
  let prev = String(input ?? '');

  for (const step of def.steps) {
    if (!evaluatePipelineCondition(step.when, { prev, vars: runtimeVars })) {
      stepTrace.push({ id: step.id, type: step.type, skipped: true, reason: `condition:${step.when}` });
      continue;
    }

    const stepStart = Date.now();
    if (step.type === 'parallel' && Array.isArray(step.branches) && step.branches.length) {
      const branchResults = await Promise.all(step.branches.slice(0, 4).map(async (br, bIdx) => {
        const brId = br.id || `branch_${bIdx + 1}`;
        const brPrompt = interpolatePipelineTemplate(br.promptTemplate, { input, prev, steps: stepOutputs, vars: runtimeVars });
        const brRes = await executeSinglePipelineStep({ env, ctx, step: { type: 'llm', ...br }, prompt: brPrompt, vars: runtimeVars, sessionKey });
        return { brId, brRes };
      }));
      const mergedSections = [];
      const branchSummary = [];
      for (const { brId, brRes } of branchResults) {
        if (brRes.ok) {
          stepOutputs[`${step.id}_${brId}`] = brRes.output;
          mergedSections.push(`### [${brId}]\n${brRes.output}`);
          branchSummary.push({ id: brId, ok: true, provider: brRes.provider, model: brRes.model });
        } else {
          mergedSections.push(`### [${brId}]\n[Branch failed: ${brRes.error}]`);
          branchSummary.push({ id: brId, ok: false, error: brRes.error });
        }
      }
      prev = mergedSections.join('\n\n');
      stepOutputs[step.id] = prev;
      stepTrace.push({
        id: step.id,
        type: 'parallel',
        ok: branchSummary.some(b => b.ok),
        durationMs: Date.now() - stepStart,
        branches: branchSummary
      });
      continue;
    }

    const prompt = interpolatePipelineTemplate(step.promptTemplate, { input, prev, steps: stepOutputs, vars: runtimeVars });
    let stepRes = await executeSinglePipelineStep({ env, ctx, step, prompt, vars: runtimeVars, sessionKey });
    if (!stepRes.ok && Number(step.retries || 0) > 0) {
      stepRes = await executeSinglePipelineStep({ env, ctx, step, prompt, vars: runtimeVars, sessionKey });
    }

    if (!stepRes.ok) {
      stepTrace.push({
        id: step.id,
        type: step.type,
        ok: false,
        durationMs: Date.now() - stepStart,
        error: stepRes.error
      });
      if (step.onError === 'skip') continue;
      const failRec = {
        runId,
        pipelineId: def.id || 'inline',
        ok: false,
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        error: `Pipeline step "${step.id}" failed: ${stepRes.error}`,
        trace: stepTrace
      };
      pipelineRuns.unshift(failRec);
      if (pipelineRuns.length > 25) pipelineRuns.length = 25;
      return { ...failRec, status: stepRes.status || 503 };
    }

    prev = stepRes.output;
    stepOutputs[step.id] = prev;
    stepTrace.push({
      id: step.id,
      type: step.type,
      ok: true,
      provider: stepRes.provider,
      model: stepRes.model,
      durationMs: Date.now() - stepStart,
      outputPreview: String(prev).slice(0, 160)
    });
  }

  const record = {
    runId,
    pipelineId: def.id || 'inline',
    pipelineName: def.name || def.id || 'inline',
    ok: true,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    stepsExecuted: stepTrace.filter(s => !s.skipped).length,
    trace: stepTrace,
    output: prev,
    stepOutputs
  };
  pipelineRuns.unshift({
    runId: record.runId,
    pipelineId: record.pipelineId,
    pipelineName: record.pipelineName,
    ok: true,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    stepsExecuted: record.stepsExecuted,
    trace: record.trace
  });
  if (pipelineRuns.length > 25) pipelineRuns.length = 25;
  return record;
}

/**
 * AI Feature & Evolution Synthesizer:
 * Reads current skills, pipelines, live telemetry, and a user/system goal to draft
 * a validated Skill or Multi-Stage Pipeline into staging (or apply immediately if approved).
 */
export async function synthesizeEvolutionFeature({ env, ctx, goal, kind = 'auto', autoApply = false }) {
  const existingSkills = listSkills().map(s => s.id);
  const existingPipes = listPipelines().map(p => p.id);
  const evoSnap = getEvolutionSnapshot();
  const status = getStatusSnapshot(env);

  const schema = {
    type: 'object',
    required: ['kind', 'reason', 'confidence', 'payload'],
    properties: {
      kind: { type: 'string', enum: ['skill', 'pipeline'] },
      reason: { type: 'string' },
      confidence: { type: 'number' },
      payload: { type: 'object' }
    }
  };

  const targetKindHint = kind === 'skill'
    ? 'Generate kind="skill" with payload { id, name, group ("coding"|"agent"|"assistant"|"text"), description, triggers (valid JS regex string without slashes), systemPrompt }.'
    : (kind === 'pipeline'
      ? 'Generate kind="pipeline" with payload { id, name, description, steps: [{ id, type ("llm"|"parallel"|"json"|"agent"), group, skill, promptTemplate }] }.'
      : 'Choose kind="skill" for specialized domain expertise/prompt-trigger augmentation, or kind="pipeline" for multi-step sequential/parallel workflows.');

  const prompt = [
    'You are the Self-Evolution Architect for the Unified AI Gateway.',
    targetKindHint,
    `Existing skill ids (avoid collisions): ${existingSkills.join(', ')}`,
    `Existing pipeline ids (avoid collisions): ${existingPipes.join(', ')}`,
    `Top fast models: ${(status.modelLeaderboard || []).slice(0, 5).map(m => m.target).join(', ') || 'collecting'}`,
    `Dynamic verified tool models: ${evoSnap.dynamicVerifiedTools.join(', ') || 'none yet'}`,
    `Goal / Gap to synthesize: ${String(goal || 'Create a general reliability troubleshooting helper').slice(0, 1500)}`,
    'Return strictly valid JSON matching the schema.'
  ].join('\n');

  const synthRes = await executeStructuredJson({
    env,
    ctx,
    payload: {
      model: 'agent',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      max_tokens: 1800
    },
    forcedGroup: 'agent',
    schema
  });

  if (!synthRes.ok || !synthRes.parsed) {
    return { ok: false, status: synthRes.status || 503, error: synthRes.error || 'Synthesis failed' };
  }

  const draft = synthRes.parsed;
  const resolvedKind = kind === 'skill' || kind === 'pipeline' ? kind : (draft.kind === 'pipeline' ? 'pipeline' : 'skill');
  const p = draft.payload || {};

  // Normalize payload invariants cleanly before staging or saving
  let cleanPayload;
  if (resolvedKind === 'pipeline') {
    const rawId = String(p.id || `evo-pipe-${Date.now().toString(36)}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const rawSteps = Array.isArray(p.steps) && p.steps.length ? p.steps : [
      { id: 'analyze', type: 'llm', group: 'agent', promptTemplate: 'Analyze cleanly:\n{{input}}' },
      { id: 'deliver', type: 'llm', group: 'assistant', promptTemplate: 'Produce the final actionable output from:\n{{prev}}' }
    ];
    cleanPayload = {
      id: rawId,
      name: String(p.name || rawId),
      description: String(p.description || goal || '').slice(0, 300),
      steps: rawSteps.map((s, i) => ({
        id: String(s.id || `step_${i + 1}`),
        type: ['llm', 'agent', 'json', 'parallel', 'router'].includes(s.type) ? s.type : 'llm',
        group: s.group || 'auto',
        ...(s.skill ? { skill: String(s.skill) } : {}),
        ...(s.promptTemplate ? { promptTemplate: String(s.promptTemplate) } : { promptTemplate: '{{prev}}' }),
        ...(Array.isArray(s.branches) ? { branches: s.branches } : {}),
        ...(s.schema ? { schema: s.schema } : {})
      }))
    };
  } else {
    const rawId = String(p.id || `evo-skill-${Date.now().toString(36)}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    cleanPayload = {
      id: rawId,
      name: String(p.name || rawId),
      group: ['coding', 'agent', 'assistant', 'text'].includes(p.group) ? p.group : 'agent',
      description: String(p.description || goal || '').slice(0, 300),
      ...(typeof p.triggers === 'string' && p.triggers.trim() ? { triggers: p.triggers.trim() } : {}),
      systemPrompt: String(p.systemPrompt || `You specialize in: ${goal}`).slice(0, 6000)
    };
  }

  const staged = await stageEvolutionProposal(env, {
    kind: resolvedKind,
    title: cleanPayload.name || cleanPayload.id,
    reason: draft.reason || 'AI-synthesized capability',
    confidence: Number(draft.confidence || 0.85),
    payload: cleanPayload,
    status: autoApply ? 'approved' : 'pending'
  });

  let applied = null;
  if (autoApply) {
    applied = resolvedKind === 'pipeline'
      ? await savePipeline(env, cleanPayload)
      : await saveSkill(env, cleanPayload);
  }

  return {
    ok: true,
    provider: synthRes.provider,
    model: synthRes.model,
    autoApplied: Boolean(autoApply),
    proposal: staged,
    ...(applied ? { applied } : {})
  };
}

export async function applyEvolutionProposalDecision(env, proposalId, decision = 'approve') {
  const act = String(decision || '').toLowerCase() === 'reject' ? 'reject' : 'approve';
  const resolved = await resolveEvolutionProposal(env, proposalId, act);
  if (!resolved) return { ok: false, status: 404, error: `Proposal not found: ${proposalId}` };

  let activated = null;
  if (act === 'approve') {
    if (resolved.kind === 'pipeline') {
      activated = await savePipeline(env, resolved.payload);
    } else if (resolved.kind === 'skill') {
      activated = await saveSkill(env, resolved.payload);
    }
  }
  return { ok: true, proposal: resolved, ...(activated ? { activated } : {}) };
}

/**
 * Render Companion Bridge (with circuit-breaker & zero-stall fallback to Edge).
 */
export async function pingRenderHealth({ env }) {
  const url = resolveRenderEndpoint(env);
  if (!url) return { ok: false, configured: false };
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${url}/health`, { signal: controller.signal });
    clearTimeout(timer);
    const lat = Date.now() - t0;
    const json = await res.json().catch(() => ({}));
    noteRenderBridgePing({ ok: res.ok, latencyMs: lat, error: res.ok ? null : `HTTP ${res.status}` });
    return { ok: res.ok, configured: true, latencyMs: lat, health: json };
  } catch (err) {
    clearTimeout(timer);
    const lat = Date.now() - t0;
    noteRenderBridgePing({ ok: false, latencyMs: lat, error: err?.message || 'timeout' });
    return { ok: false, configured: true, latencyMs: lat, error: err?.message || 'timeout' };
  }
}

export async function tryOffloadToRender({ env, ctx, path, method = 'POST', body, timeoutMs = null }) {
  const url = resolveRenderEndpoint(env);
  if (!url) return { offloaded: false, reason: 'not_configured' };

  const mgr = getServerManagerConfig();
  const secret = String(env?.RENDER_SHARED_SECRET || env?.GATEWAY_TOKEN || '').trim();
  const budgetMs = Number(timeoutMs || mgr.renderBridge?.circuitTimeoutMs || 2500);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(budgetMs, body?.async ? 4000 : 12000));
  const t0 = Date.now();
  try {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { 'X-Render-Secret': secret, Authorization: `Bearer ${secret}` } : {})
      },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify(body || {}) }),
      signal: controller.signal
    });
    clearTimeout(timer);
    const lat = Date.now() - t0;
    if (!res.ok && res.status >= 500) {
      noteRenderBridgePing({ ok: false, latencyMs: lat, error: `HTTP ${res.status}` });
      return { offloaded: false, reason: `render_http_${res.status}` };
    }
    const json = await res.json();
    noteRenderBridgePing({ ok: true, latencyMs: lat });
    return { offloaded: true, status: res.status, latencyMs: lat, json };
  } catch (err) {
    clearTimeout(timer);
    noteRenderBridgePing({ ok: false, latencyMs: Date.now() - t0, error: err?.message });
    // Trigger async wakeup in background so next call is warm
    if (ctx?.waitUntil) {
      ctx.waitUntil(fetch(`${url}/health`).catch(() => {}));
    }
    return { offloaded: false, reason: err?.name === 'AbortError' ? 'render_waking_timeout' : (err?.message || 'render_unreachable') };
  }
}

export async function generateAndStorePublishPack({ env, ctx, title, chapterNumber, content, authorNote }) {
  const res = await runSmartPipeline({
    env,
    ctx,
    pipelineOrId: 'novel-publish-prep',
    input: `Chapter ${chapterNumber || '?'}: ${title || 'Untitled'}\nAuthor Note Hint: ${authorNote || 'Standard warm chapter closing'}\n\n${String(content || '').slice(0, 20000)}`
  });
  if (!res.ok) return res;
  let parsed = {};
  try { parsed = JSON.parse(res.output); } catch { parsed = { raw: res.output }; }
  const cleanParagraphs = String(content || '')
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`)
    .join('\n');
  const pack = await savePublishPack(env, {
    title: parsed.title || title || 'Untitled Chapter',
    chapterNumber: chapterNumber || null,
    summary: parsed.summary || '',
    royalRoadHtml: `${parsed.royalRoadAuthorNote ? `<p><em>${parsed.royalRoadAuthorNote}</em></p>\n<hr/>\n` : ''}${cleanParagraphs}`,
    scribbleHubHtml: `${parsed.scribbleHubBlurb ? `<p><strong>Recap:</strong> ${parsed.scribbleHubBlurb}</p>\n` : ''}${cleanParagraphs}`,
    inkstoneText: String(content || ''),
    announcementPost: parsed.announcementPost || '',
    tags: Array.isArray(parsed.tags) ? parsed.tags : [],
    durationMs: res.durationMs
  });
  return { ok: true, pack, trace: res.trace };
}

export async function runWatchdogSelfHealCycle({
  env,
  ctx,
  trigger = 'manual',
  withAi = true,
  withResearch = false
} = {}) {
  const t0 = Date.now();
  const actions = [];

  // 1. Breakdown Guard: check if prior heal degraded metrics -> auto-rollback immediately
  const rbCheck = await checkAndRollbackWatchdogIfWorse(env);
  if (rbCheck.rolledBack) {
    actions.push(`auto_rollback_triggered(#${rbCheck.autoRollbackCount})`);
    await sendAlertNow(`Watchdog Auto-Rollback #${rbCheck.autoRollbackCount}`, rbCheck).catch(() => {});
    return {
      ok: true,
      rolledBack: true,
      actions,
      diagnosis: 'Auto-rollback restored pre-heal baseline after post-heal error spike.',
      durationMs: Date.now() - t0
    };
  }

  // 2. Capture Pre-Heal Restore Point before touching any config
  createPreHealCheckpoint();

  const snap = getStatusSnapshot(env);
  const subs = getSubsystemsSnapshot();
  const mgr = getServerManagerConfig();
  const errorLogs = getFilteredDebugLogs({ level: 'error', limit: 12 });
  const recentAnyLogs = getFilteredDebugLogs({ limit: 15 });

  // 3. Deterministic Self-Heal & Subsystem Revive
  for (const [subName, hb] of Object.entries(subs)) {
    if (hb.status === 'recovering') {
      await forceReviveSubsystem(env, subName);
      actions.push(`revived_subsystem:${subName}`);
    }
  }

  const deadCount = snap.autoUpdate?.deadModels?.length || 0;
  if (deadCount >= 12) {
    await runServerManagerAction(env, 'clear_dead_models');
    actions.push(`cleared_dead_models(${deadCount})`);
  }

  // Clear excessive key cooldowns if > 4 providers simultaneously stuck on temporary cooldowns
  const cooledProvs = Object.entries(snap.providers || {}).filter(([, p]) => (p.cooldowns || []).length > 0 && p.availableKeys === 0);
  if (cooledProvs.length >= 4) {
    await runServerManagerAction(env, 'clear_cooldowns');
    actions.push(`cleared_cooldowns(${cooledProvs.length}_providers)`);
  }

  // Dynamic routing safety switch during error bursts
  const totalReqs = snap.telemetry?.totalRequests || 0;
  const failRate = totalReqs > 10 ? (snap.telemetry.fail || 0) / totalReqs : 0;
  if (failRate > 0.35 && mgr.routingMode !== 'resilient') {
    await updateServerManagerConfig(env, { routingMode: 'resilient' });
    actions.push('routing_mode->resilient');
  } else if (failRate < 0.15 && mgr.routingMode === 'resilient') {
    await updateServerManagerConfig(env, { routingMode: 'adaptive' });
    actions.push('routing_mode->adaptive');
  }

  // Revive Render companion cleanly if configured & sleeping/circuit-open
  if (snap.renderBridge?.configured && (!snap.renderBridge.warm || snap.renderBridge.circuitOpen)) {
    const ping = await pingRenderHealth({ env });
    if (ping.ok) {
      await tryOffloadToRender({ env, ctx, path: '/internal/reload', method: 'POST', body: {}, timeoutMs: 4000 }).catch(() => {});
      beatSubsystem('render_bridge', { ok: true, latencyMs: ping.latencyMs });
      actions.push(`render_revived(${ping.latencyMs}ms)`);
    }
  }

  // Run telemetry-based model promotion / quarantine cycle
  const evo = await runServerEvolutionCycle(env);
  if (evo?.summary?.promoted?.length || evo?.summary?.quarantined?.length) {
    actions.push(`evolution_v${evo.epoch}(promoted=${evo.summary.promoted.length},quarantined=${evo.summary.quarantined.length})`);
  }

  // 4. arXiv + GitHub External Research Channel
  let research = null;
  if (withResearch) {
    research = await fetchExternalResearchChannel();
    actions.push(`research_scan(arxiv=${research.arxivPapers.length},github=${research.githubUpdates.length})`);
  }

  // 5. Watcher AI Triage & Full-Autopilot Skill Synthesis
  let diagnosis = errorLogs.length
    ? `Observed ${errorLogs.length} recent error log(s); deterministic heals applied.`
    : 'All subsystems operating normally.';
  let activatedUpgrade = null;

  const shouldInvokeWatcherAi =
    withAi && (errorLogs.length > 0 || withResearch || Object.values(subs).some(s => s.status !== 'healthy'));

  if (shouldInvokeWatcherAi) {
    const watcherSchema = {
      type: 'object',
      properties: {
        diagnosis: { type: 'string' },
        safeActions: { type: 'array', items: { type: 'string' } },
        upgrade: {
          type: 'object',
          properties: {
            create: { type: 'boolean' },
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            triggerRegex: { type: 'string' },
            systemPrompt: { type: 'string' }
          },
          required: ['create']
        }
      },
      required: ['diagnosis', 'safeActions', 'upgrade']
    };

    const brief = {
      trigger,
      failRate: Number(failRate.toFixed(3)),
      degradedSubsystems: Object.values(subs).filter(s => s.status !== 'healthy'),
      recentErrors: errorLogs.slice(0, 6).map(l => ({ src: l.source, grp: l.group, prov: l.provider, mdl: l.model, st: l.status, msg: l.message })),
      recentEvents: recentAnyLogs.slice(0, 5).map(l => `${l.level}:${l.source}:${l.message}`),
      arxivTitles: (research?.arxivPapers || []).map(p => p.title).slice(0, 3),
      githubUpdates: (research?.githubUpdates || []).map(g => `${g.repo}: ${g.message}`).slice(0, 4)
    };

    const aiRes = await executeStructuredJson({
      env,
      ctx,
      forcedGroup: 'agent',
      schema: watcherSchema,
      payload: {
        model: 'agent',
        max_tokens: 700,
        temperature: 0.15,
        messages: [
          {
            role: 'system',
            content:
              'You are Watcher AI inside an edge LLM gateway. Diagnose error spikes safely without causing downtime. ' +
              'Only suggest safeActions from: ["clear_cooldowns","clear_dead_models","clear_sticky_sessions","flush_cache"]. ' +
              'If arXiv/GitHub insights or recurring errors reveal a genuinely useful new cloud skill prompt, set upgrade.create=true with clean kebab-case id, concise name, description, safe regex, and systemPrompt; otherwise set upgrade.create=false.'
          },
          { role: 'user', content: JSON.stringify(brief) }
        ]
      }
    }).catch(() => ({ ok: false }));

    if (aiRes.ok && aiRes.json?.choices?.[0]?.message?.content) {
      try {
        const parsed = JSON.parse(aiRes.json.choices[0].message.content);
        if (parsed.diagnosis) diagnosis = String(parsed.diagnosis).slice(0, 400);

        const allowedSafe = new Set(['clear_cooldowns', 'clear_dead_models', 'clear_sticky_sessions', 'flush_cache']);
        for (const act of (Array.isArray(parsed.safeActions) ? parsed.safeActions.slice(0, 3) : [])) {
          if (allowedSafe.has(act)) {
            await runServerManagerAction(env, act);
            actions.push(`watcher_ai:${act}`);
          }
        }

        // Full Autopilot: validate & activate non-core upgrade skill immediately
        if (parsed.upgrade?.create && parsed.upgrade.id && parsed.upgrade.systemPrompt) {
          const cleanId = String(parsed.upgrade.id).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40);
          if (cleanId.length >= 4 && !cleanId.startsWith('http')) {
            const saved = await saveSkill(env, {
              id: cleanId,
              name: String(parsed.upgrade.name || cleanId).slice(0, 60),
              description: String(parsed.upgrade.description || 'Watcher AI synthesized skill').slice(0, 180),
              preferredGroup: 'agent',
              triggers: parsed.upgrade.triggerRegex ? [String(parsed.upgrade.triggerRegex).slice(0, 60)] : [],
              systemPrompt: String(parsed.upgrade.systemPrompt).slice(0, 1200)
            });
            bumpConfigEpoch();
            activatedUpgrade = { kind: 'skill', id: saved.id, name: saved.name };
            actions.push(`autopilot_skill:${saved.id}`);
          }
        }
      } catch {}
    }
  }

  await recordWatchdogHealEvent(env, { diagnosis, actions, research, activatedUpgrade });
  recordDebugLog({
    source: 'watchdog',
    group: trigger,
    ok: true,
    latencyMs: Date.now() - t0,
    message: `Watchdog heal (${trigger}): ${actions.join(', ') || 'steady'}`,
    detail: diagnosis
  }, env);

  if (actions.length > 0 && trigger !== 'ci') {
    await sendAlertNow(`Watchdog Self-Heal (${trigger})`, { diagnosis, actions, activatedUpgrade }).catch(() => {});
  }

  return {
    ok: true,
    rolledBack: false,
    trigger,
    diagnosis,
    actions,
    activatedUpgrade,
    research,
    subsystems: getSubsystemsSnapshot(),
    durationMs: Date.now() - t0
  };
}

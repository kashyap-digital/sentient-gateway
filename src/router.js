import {
  GROUPS,
  MODEL_ALIASES,
  PROVIDER_META,
  VISION_CANDIDATES,
  EMBEDDING_CANDIDATES,
  AUDIO_CANDIDATES,
  TTS_CANDIDATES,
  WEAK_TOOL_MODELS,
  VERIFIED_TOOL_MODELS,
  getModelMaxContext,
  getModelMaxInputTokens,
  isVisionModel,
  isUncensoredModel,
  modelSupportsReasoning
} from './config.js';
import {
  pickAvailableKeys,
  markKeyResult,
  getDynamicCatalog,
  isModelDead,
  markModelDead,
  getSessionPin,
  setSessionPin,
  clearSessionPin,
  recordModelPerf,
  getModelPerfScore,
  getServerManagerConfig,
  recordToolOutcome,
  isDynamicallyVerifiedTool,
  isToolQuarantined
} from './state.js';
import {
  callChatProvider,
  callImageProvider,
  callVideoProvider,
  callEmbeddingsProvider,
  callAudioTranscription,
  callTTSProvider
} from './providers.js';
import { syncDynamicCatalog } from './sync.js';
import { applyLoopGuard, scrubPayloadSecrets } from './guardrails.js';
import { emitAlert } from './alerts.js';
import {
  applyQuotaSaver,
  fitPayloadToContext,
  recordQuotaUsage,
  recordAnalytics,
  recordBudgetUsage,
  getBudgetStatus,
  shouldDowngradeModel,
  isWorkersAISoftCapped,
  markWorkersAIExhausted,
  getQuotaSnapshot
} from './quota.js';
import { getSkill } from './skills.js';

// Hard ceiling on time-to-first-response for one routed request.
//
// Measured on this account (Free plan): silent connections die at ~30s —
// zero-byte deaths at 30.6s and 31.3s, while a continuously flowing stream
// completed fine at 69.6s. So the killer is idle silence, not total wall
// time. Before first byte the handler is awaiting the router, so nothing
// can be sent during provider failover/TTFB waits; a chain of sequential
// 30-60s provider timeouts therefore gets the socket killed mid-wait
// (undici UND_ERR_SOCKET — this killed pi-ai compaction: "Could not compact
// the chat"). Capping pre-first-response silence at 25s (mgr clamp 27s)
// guarantees the gateway answers — success via a fast fallback, or a clean
// 503 upstream_timeout — before the edge kills the socket. After first
// byte, streaming chunk flow + 10s keepalives keep the connection warm
// indefinitely. Env ROUTE_DEADLINE_MS bypasses the clamp (opt-in, e.g. if
// the account moves to a paid plan with a higher idle ceiling).
export function computeRouteDeadlineAt(env, from = Date.now()) {
  const envMs = Number(env?.ROUTE_DEADLINE_MS);
  if (Number.isFinite(envMs) && envMs >= 10000) return from + Math.min(envMs, 240000);
  const mgrMs = Number(getServerManagerConfig()?.routeDeadlineMs);
  const wanted = Number.isFinite(mgrMs) && mgrMs >= 10000 ? Math.min(mgrMs, 27000) : 25000;
  return from + wanted;
}

// Slice the route deadline per candidate. Without this, a provider that
// accepts the connection but never sends a first byte (seen with Gemini
// direct) consumes the whole 25s deadline, so the fast fallback behind it
// is skipped and the client gets a 503 even though another free model
// would have answered in ~2s. Reserving a fallback slice only costs time
// when the first candidate is already too slow to win the request.
export function computeCandidateBudgetMs(remainingMs, candidatesLeft, baseTimeoutMs, minMs = 1500) {
  const left = Math.max(0, Number(remainingMs) || 0);
  const base = Math.max(minMs, Number(baseTimeoutMs) || minMs);
  if (candidatesLeft <= 1) return Math.min(base, Math.max(minMs, left));
  const reserve = Math.min(10000, Math.max(4000, Math.floor(left * 0.4)));
  return Math.min(base, Math.max(minMs, left - reserve));
}

// Strong refusal shapes only (tight on purpose: "I can't help but notice…"
// must NOT match). Used by refusal-failover: a mainstream model that refuses
// a benign-but-edgy request with HTTP 200 is retried on an abliterated
// candidate queued later in the same route instead of returning the refusal.
export const REFUSAL_RE = /\b(?:i\s+(?:can't|cannot|could not|couldn't|won't|will not|am unable to|am not able to)\s+(?:help\s+(?:with|you|that|this)|assist\s+(?:with|you|that|this)|comply|fulfill|provide|generate|write|create|complete\s+that|do\s+that)\b|i\s+must\s+(?:decline|refuse)\b|i\s+apologize,?\s+but\s+i\s+(?:can't|cannot)\b|i'?m\s+sorry,?\s+but\s+i\s+(?:can't|cannot)\b|sorry,?\s+but\s+i\s+(?:can't|cannot)\b|as\s+an\s+ai(?:\s+language\s+model)?,?\s+i\s+(?:can't|cannot|don't\s+have)\b)/i;

// SSE keepalive: reasoning providers (kimi, qwen-thinking, …) can pause
// for a minute or more between chunks while "thinking". A silent socket
// that long gets killed by the edge or the client's network stack
// (UND_ERR_SOCKET), even though the model is healthy and merely slow.
// Emit an SSE comment every 10s of silence to keep the connection warm;
// parsers ignore ':' comment lines.
export function withStreamKeepalive(body, intervalMs = 10000) {
  if (!body || typeof body.getReader !== 'function') return body;
  const reader = body.getReader();
  const encoder = new TextEncoder();
  const keepalive = encoder.encode(': keepalive\n\n');
  let pendingRead = null;
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      while (!cancelled) {
        if (!pendingRead) pendingRead = reader.read();
        const tick = new Promise(res => setTimeout(() => res('tick'), intervalMs));
        const result = await Promise.race([pendingRead, tick]);
        if (result === 'tick') {
          controller.enqueue(keepalive);
          continue;
        }
        pendingRead = null;
        if (!result || result.done) {
          controller.close();
          return;
        }
        controller.enqueue(result.value);
        return;
      }
    },
    cancel() {
      cancelled = true;
      reader.cancel().catch(() => {});
    }
  });
}

function parseRetryAfter(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const val = headers.get('retry-after');
  if (!val) return null;
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function analyzeRequestIntent(payload, group) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  let hasImages = false;
  let approxChars = 0;

  for (const m of messages) {
    if (typeof m.content === 'string') {
      approxChars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === 'image_url' || p?.type === 'image') hasImages = true;
        if (typeof p?.text === 'string') approxChars += p.text.length;
      }
    }
    if (Array.isArray(m.tool_calls)) approxChars += JSON.stringify(m.tool_calls).length;
  }

  const tools = Array.isArray(payload?.tools) ? payload.tools : [];
  const hasTools = tools.length > 0;
  if (hasTools) approxChars += JSON.stringify(tools).length;

  const estimatedTokens = Math.ceil(approxChars / 3.8);
  const maxTokens = Number(payload?.max_tokens || payload?.max_completion_tokens || 0);
  const isLightweight = !hasTools && !hasImages && estimatedTokens < 900 && maxTokens > 0 && maxTokens <= 512;

  // PHASE 3: Task complexity scoring (0-100)
  let complexityScore = 0;
  if (hasTools) complexityScore += 30;
  if (hasImages) complexityScore += 20;
  if (estimatedTokens > 5000) complexityScore += 25;
  else if (estimatedTokens > 2000) complexityScore += 15;
  else if (estimatedTokens > 500) complexityScore += 5;
  if (maxTokens > 4096) complexityScore += 15;
  else if (maxTokens > 1024) complexityScore += 5;
  if (tools.length > 3) complexityScore += 10;
  complexityScore = Math.min(100, complexityScore);

  // PHASE 3: Determine model tier preference
  const modelTier = complexityScore < 20 ? 'fast' : (complexityScore < 50 ? 'balanced' : 'powerful');

  const reasoningEffortRaw = payload?.reasoning_effort ?? payload?.reasoning?.effort ?? null;
  const reasoningEffort = reasoningEffortRaw ? String(reasoningEffortRaw).trim().toLowerCase() : null;

  return { estimatedTokens, hasImages, hasTools, isLightweight, group, complexityScore, modelTier, reasoningEffort };
}

function candidateMatchesIntent(cand, intent, minContextOverride = 0) {
  const meta = PROVIDER_META[cand.provider];
  if (!meta) return false;
  if (isModelDead(cand.provider, cand.model)) return false;

  if (intent.hasImages && !isVisionModel(cand.provider, cand.model)) {
    return false;
  }
  if (intent.hasTools) {
    if (meta.supportsTools === false) return false;
    if (WEAK_TOOL_MODELS.has(cand.model)) return false;
  }
  if (intent.reasoningEffort && !modelSupportsReasoning(cand.provider, cand.model)) {
    return false;
  }

  const requiredInput = Math.max(
    minContextOverride,
    intent.estimatedTokens + 512
  );
  if (getModelMaxInputTokens(cand.provider, cand.model) < requiredInput) {
    return false;
  }
  return true;
}

export function isAutoModeRequest(requestedModel, forcedGroup = null) {
  if (forcedGroup === 'auto') return true;
  if (forcedGroup && GROUPS[forcedGroup]) return false;
  const raw = String(requestedModel || '').trim().toLowerCase();
  if (!raw) return true;
  return MODEL_ALIASES[raw] === 'auto' || raw === 'auto' || raw === 'default';
}

export function classifyAutoTask(payload, intent) {
  if (intent?.hasImages) {
    return { group: 'agent', reason: 'multimodal_vision' };
  }

  const msgs = Array.isArray(payload?.messages) ? payload.messages : [];
  const userMsgs = msgs.filter(m => m.role === 'user').map(m => (typeof m?.content === 'string'
    ? m.content
    : Array.isArray(m?.content)
      ? m.content.map(p => p?.text || '').join('\n')
      : '')).filter(Boolean);
  const lastText = userMsgs[userMsgs.length - 1] || '';
  const prevText = (lastText.trim().length < 70 && userMsgs.length > 1) ? userMsgs[userMsgs.length - 2] : '';
  const combinedText = prevText ? `${prevText}\n${lastText}` : lastText;
  const trimmed = lastText.trim();
  const lower = combinedText.toLowerCase();

  // Check for coding signals in prompt or active tool results
  const hasCodeFence = /```/.test(combinedText);
  const hasCodeFiles = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cpp|c|h|cs|rb|php|sql|css|scss|html|sh|yaml|yml|toml)\b/i.test(combinedText);
  const hasCodeKeywords = /\b(code|coding|function|class|method|bug|debug|fix|error|exception|traceback|stack\s*trace|refactor|implement|typescript|javascript|python|golang|rust|react|node|sql|regex|api|endpoint|compile|build|git|unit\s*test|test\s*case|patch|diff|syntax|worker|script)\b/i.test(combinedText);
  const toolNames = Array.isArray(payload?.tools) ? payload.tools.map(t => t.function?.name || t.name || '').join(' ') : '';
  const hasCodingTools = /\b(edit_file|write_file|apply_patch|bash|run_command|execute_command|compile|test)\b/i.test(toolNames)
    && /\b(file|code|edit|write|patch|fix|implement|refactor|run|test|error)\b/i.test(lower);

  if (hasCodeFence || hasCodeFiles || hasCodeKeywords || hasCodingTools) {
    return { group: 'coding', reason: hasCodeFence ? 'code_block' : 'coding_task' };
  }

  // Check for fast text transformations or short greetings (no tools or tiny prompt)
  const isShortGreeting = trimmed.length > 0 && trimmed.length <= 40
    && /^(hi|hello|hey|yo|sup|ok|okay|thanks|thank you|good morning|good evening|test|ready|ping|namaste)[!?. ]*$/i.test(trimmed);
  const isFastTextTask = /\b(summarize|summary|tl;dr|tldr|translate|translation|rewrite|paraphrase|proofread|grammar|spellcheck|bullet\s*points|classify|extract\s+keywords)\b/i.test(lower);
  if (isShortGreeting || (isFastTextTask && !intent?.hasTools && (intent?.estimatedTokens || 0) < 4000)) {
    return { group: 'text', reason: isShortGreeting ? 'short_greeting' : 'fast_text' };
  }

  // Check for agentic / planning / MCP / deep failure & intent analysis / structured reasoning tasks
  const hasAgentKeywords = /\b(plan|architect|architecture|strategy|research|analyze|analysis|compare|investigate|workflow|step[- ]by[- ]step|mcp|status|noveland|novel|check\s+my|every scenario|failure|root cause|i mean|kyu|kaise|samjhao|tradeoff|pre-mortem)\b/i.test(lower);
  if (intent?.hasTools || payload?.response_format || hasAgentKeywords || (intent?.estimatedTokens || 0) > 12000) {
    return { group: 'agent', reason: intent?.hasTools ? 'agent_tools' : 'reasoning_plan' };
  }

  return { group: 'assistant', reason: 'general_assistant' };
}

export function resolveCandidates(requestedModel, forcedGroup = null, intent = null, payloadForAuto = null) {
  const mgr = getServerManagerConfig();
  const disabledSet = new Set(mgr.disabledProviders || []);
  const priorityMap = new Map((mgr.providerPriority || []).map((p, i) => [p, mgr.providerPriority.length - i]));

  const raw = String(requestedModel || '').trim();
  let autoDecision = null;
  let groupKey = (forcedGroup && forcedGroup !== 'auto')
    ? forcedGroup
    : (GROUPS[raw] ? raw : (MODEL_ALIASES[raw] || MODEL_ALIASES[raw.toLowerCase()]));

  if ((mgr.forceAutoMode && !forcedGroup) || isAutoModeRequest(requestedModel, forcedGroup) || groupKey === 'auto') {
    autoDecision = classifyAutoTask(payloadForAuto || { messages: [] }, intent || { estimatedTokens: 0, hasImages: false, hasTools: false });
    groupKey = autoDecision.group;
  }

  if (groupKey && GROUPS[groupKey]) {
    const dyn = getDynamicCatalog();
    const base = [];

    if (intent?.hasImages) {
      for (const vc of VISION_CANDIDATES) base.push(vc);
    }

    if (groupKey === 'coding' && intent?.isLightweight) {
      // Fast-path for short coding tasks (commit messages, grep summaries, quick questions)
      base.push(
        { provider: 'groq', model: 'qwen/qwen3.8-27b' },
        { provider: 'workers_ai', model: '@cf/qwen/qwen2.5-coder-32b-instruct' }
      );
    }

    for (const c of GROUPS[groupKey].candidates) {
      if (!base.some(b => b.provider === c.provider && b.model === c.model)) base.push(c);
    }

    const autoList = dyn.discoveredByGroup?.[groupKey] || [];
    for (const c of autoList.slice(0, 6)) {
      if (!base.some(m => m.provider === c.provider && m.model === c.model)) base.push(c);
    }

    if (!intent?.hasTools && (groupKey === 'coding' || groupKey === 'agent' || groupKey === 'assistant' || groupKey === 'text')) {
      for (const id of dyn.discoveredFreeModels?.xkiro?.slice(0, 2) || []) {
        if (!base.some(c => c.provider === 'xkiro' && c.model === id)) base.push({ provider: 'xkiro', model: id });
      }
      for (const id of dyn.discoveredFreeModels?.openrouter?.slice(0, 2) || []) {
        if (!base.some(c => c.provider === 'openrouter' && c.model === id)) base.push({ provider: 'openrouter', model: id });
      }
    }

    const enabledBase = disabledSet.size ? base.filter(c => !disabledSet.has(c.provider)) : base;
    const activeBase = enabledBase.length ? enabledBase : base;

    const filtered = intent
      ? activeBase.filter(c => candidateMatchesIntent(c, intent))
      : activeBase.filter(c => !isModelDead(c.provider, c.model));

    const finalPool = filtered.length ? filtered : activeBase.filter(c => !isModelDead(c.provider, c.model));

    // Adaptive sort controlled by Server Manager & Dynamic Evolution Registry
    const rMode = mgr.routingMode || 'adaptive';
    const preferVerified = mgr.verifiedToolsOnly !== false && Boolean(intent?.hasTools);
    const scored = finalPool.map((c, idx) => {
      const mKey = `${c.provider}:${c.model}`;
      const isQuarantined = Boolean(intent?.hasTools) && isToolQuarantined(c.provider, c.model);
      const isVerified = preferVerified && !isQuarantined && (VERIFIED_TOOL_MODELS.has(mKey) || isDynamicallyVerifiedTool(c.provider, c.model));
      return {
        c,
        idx,
        prio: priorityMap.get(c.provider) || 0,
        score: rMode === 'quality' ? null : getModelPerfScore(c.provider, c.model, rMode),
        verified: isQuarantined ? -1 : (isVerified ? 1 : 0),
      };
    });
    // The uncensored group is curated abliterated-first; perf scoring would
    // promote proven fast models (e.g. openrouter/free) above the unknown
    // abliterated candidates and silently defeat the group's purpose.
    if (groupKey !== 'uncensored') {
      scored.sort((a, b) => {
        if (a.verified !== b.verified) return b.verified - a.verified;
        if (a.prio !== b.prio) return b.prio - a.prio;
        if (a.score !== null && b.score !== null) return b.score - a.score;
        return a.idx - b.idx;
      });
    }

    return {
      group: groupKey,
      autoMode: Boolean(autoDecision),
      autoReason: autoDecision?.reason || null,
      candidates: scored.map(s => s.c)
    };
  }

  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prov = raw.slice(0, colonIdx);
    const mod = raw.slice(colonIdx + 1);
    // Free-only policy: paid direct ids are not routed — Puter (user-pays
    // provider) entirely, and OpenRouter per-token models (everything
    // except :free variants and the openrouter/free pseudo-model).
    const isPaidDirect = prov === 'puter'
      || (prov === 'openrouter' && mod !== 'openrouter/free' && !mod.endsWith(':free'));
    if (PROVIDER_META[prov] && !isPaidDirect) {
      return {
        group: 'direct',
        candidates: [{ provider: prov, model: mod }, ...GROUPS.assistant.candidates.filter(c => !isModelDead(c.provider, c.model))]
      };
    }
  }

  const slashIdx = raw.indexOf('/');
  if (slashIdx > 0) {
    const prov = raw.slice(0, slashIdx);
    const mod = raw.slice(slashIdx + 1);
    if (PROVIDER_META[prov] && prov !== 'openrouter' && prov !== 'puter') {
      return {
        group: 'direct',
        candidates: [{ provider: prov, model: mod }, ...GROUPS.assistant.candidates]
      };
    }
  }

  if (raw.endsWith(':free')) {
    return {
      group: 'openrouter-free',
      candidates: [
        { provider: 'openrouter', model: raw },
        { provider: 'xkiro', model: raw },
        ...GROUPS.assistant.candidates.filter(c => !isModelDead(c.provider, c.model))
      ]
    };
  }
  if (/coder|code|codestral|deepseek|claude|opus/i.test(raw)) {
    return resolveCandidates('coding', 'coding', intent);
  }

  return resolveCandidates('assistant', 'assistant', intent);
}

export async function routeChatCompletion({
  env,
  ctx,
  payload,
  forcedGroup = null,
  sessionKey = null,
  noRedact = false,
  timeoutMs = null,
  deadlineAt = null
}) {
  const mgr = getServerManagerConfig();
  const effectiveDefaultTimeout = Number(timeoutMs || mgr.defaultTimeoutMs || 60000);
  const routeDeadlineAt = deadlineAt || computeRouteDeadlineAt(env);
  const remainingMs = () => routeDeadlineAt - Date.now();
  const loopRes = mgr.loopGuardEnabled === false ? { payload, loopDetected: false } : applyLoopGuard(payload);
  const scrubRes = (noRedact || mgr.secretRedactionEnabled === false)
    ? { payload: loopRes.payload, redactedCount: 0 }
    : scrubPayloadSecrets(loopRes.payload);
  const safePayload = mgr.autoReasoningLow === false
    ? { ...scrubRes.payload, _autoReasoningLow: false }
    : scrubRes.payload;

  const isAuto = mgr.forceAutoMode && !forcedGroup ? true : isAutoModeRequest(safePayload?.model, forcedGroup);
  const preIntent = analyzeRequestIntent(safePayload, isAuto ? 'auto' : (forcedGroup || safePayload?.model || 'assistant'));
  const autoDecision = isAuto ? classifyAutoTask(safePayload, preIntent) : null;
  const effectiveForcedGroup = autoDecision ? autoDecision.group : (forcedGroup === 'auto' ? null : forcedGroup);
  const preGroup = effectiveForcedGroup || (GROUPS[safePayload?.model] ? safePayload.model : MODEL_ALIASES[safePayload?.model] || 'assistant');
  let intent = { ...preIntent, group: preGroup };
  const saverRes = applyQuotaSaver(safePayload, preGroup, intent, GROUPS[preGroup]?.defaultMaxTokens || 4096);
  const savedPayload = saverRes.payload;
  if (saverRes.compacted) {
    intent = analyzeRequestIntent(savedPayload, preGroup);
  }

  const { group, candidates } = resolveCandidates(savedPayload.model, effectiveForcedGroup, intent, savedPayload);

  // PHASE 6 (Option E): Check for active A/B test for this group
  // (A/B test selection is done via /v1/admin/ab-tests endpoint, not auto-applied to routing)
  const attempts = [];

  // Scope sticky pin by resolved group so switching tasks in auto mode switches models cleanly
  const scopedSessionKey = sessionKey ? `${sessionKey}:${group}` : null;

  // Apply sticky session pin if healthy & compatible with current request intent
  const orderedCandidates = [...candidates];
  if (isWorkersAISoftCapped()) {
    // Preserve remaining Workers AI Neurons as emergency reserve by moving workers_ai behind external pools
    orderedCandidates.sort((a, b) => (a.provider === 'workers_ai' ? 1 : 0) - (b.provider === 'workers_ai' ? 1 : 0));
  }
  const pin = getSessionPin(scopedSessionKey);
  if (pin && group !== 'direct' && candidateMatchesIntent({ provider: pin.provider, model: pin.model }, intent)) {
    const existingIdx = orderedCandidates.findIndex(c => c.provider === pin.provider && c.model === pin.model);
    if (existingIdx > 0) {
      const [pinned] = orderedCandidates.splice(existingIdx, 1);
      orderedCandidates.unshift(pinned);
    } else if (existingIdx === -1) {
      orderedCandidates.unshift({ provider: pin.provider, model: pin.model });
    }
  }

  let workingPayload = savedPayload;
  let minContextNeeded = 0;

  // Streaming requests only need time-to-first-byte before the pipe takes over,
  // but that budget must scale with payload size: uploading a 500 KB agent
  // transcript plus provider queue time legitimately takes tens of seconds.
  // The old flat 10 s cap aborted healthy providers on big requests, which
  // cooled their key slots down and pushed the gateway onto slow fallback
  // providers that never produced an answer inside the client's watchdog.
  const isStreamRequest = Boolean(savedPayload.stream);
  const estTokens = intent?.estimatedTokens || 0;
  const numEnv = (name, fallback) => {
    const v = Number(env?.[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const streamTtfbBase = numEnv('STREAM_TTFB_BASE_MS', mgr.streamTtfbBaseMs || 30000);
  const streamTtfbPer10k = numEnv('STREAM_TTFB_MS_PER_10K_TOKENS', 1500);
  const streamTtfbMax = numEnv('STREAM_TTFB_MAX_MS', 120000);
  const streamTtfbBudget = Math.min(
    effectiveDefaultTimeout * 2,
    Math.min(streamTtfbBase + Math.ceil(estTokens / 10000) * streamTtfbPer10k, streamTtfbMax)
  );
  const effectiveTimeout = isStreamRequest ? streamTtfbBudget : effectiveDefaultTimeout;
  const cappedCandidates = orderedCandidates.slice(0, Math.min(24, Math.max(1, Number(mgr.maxCandidatesPerRequest) || 12)));

  let deadlineExceeded = false;
  for (let candIdx = 0; candIdx < cappedCandidates.length; candIdx++) {
    const cand = cappedCandidates[candIdx];
    if (remainingMs() < 4000) {
      deadlineExceeded = true;
      attempts.push({ provider: cand.provider, model: cand.model, skipped: 'route_deadline' });
      break;
    }
    if (minContextNeeded > 0 && getModelMaxContext(cand.provider, cand.model) < minContextNeeded) {
      continue;
    }

    // PHASE 3: Budget check (dry check - don't record usage yet)
    const bStatus = getBudgetStatus(cand.provider);
    const provBudget = bStatus.providers?.[cand.provider];
    if (provBudget?.daily?.limit > 0 && provBudget.daily.used >= provBudget.daily.limit) {
      attempts.push({ provider: cand.provider, model: cand.model, skipped: 'budget_exceeded', reason: 'daily_budget_exceeded' });
      continue;
    }

    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) {
      attempts.push({ provider: cand.provider, model: cand.model, skipped: 'no_available_keys' });
      continue;
    }

    // If this is the pinned session candidate, prioritize the pinned key slot first
    if (pin && pin.provider === cand.provider && pin.model === cand.model) {
      const pinPos = keySlots.findIndex(s => s.index === pin.slotIndex);
      if (pinPos > 0) {
        const [s] = keySlots.splice(pinPos, 1);
        keySlots.unshift(s);
      }
    }

    const maxKeysForProvider = candIdx === 0 ? Math.min(keySlots.length, 2) : 1;
    // Two-tier budget: `effectiveTimeout` is the generous payload-aware default
    // (raised so reasoning finishes), while a per-provider `timeoutMs` hint can
    // still shrink it to fast-fail a known-hanging provider. Hard ceiling is
    // enforced by `controller.abort()`.
    const baseCandTimeout = isStreamRequest
      ? effectiveTimeout
      : Math.min(effectiveTimeout, PROVIDER_META[cand.provider]?.timeoutMs || effectiveTimeout);
    let deadlineHit = false;
    const candidatesLeft = cappedCandidates.length - candIdx;
    for (let k = 0; k < maxKeysForProvider; k++) {
      if (remainingMs() < 4000) { deadlineHit = true; deadlineExceeded = true; break; }
      const candTimeout = Math.min(
        computeCandidateBudgetMs(remainingMs(), candidatesLeft, baseCandTimeout),
        Math.max(1000, remainingMs())
      );
      const slot = keySlots[k];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), candTimeout);
      const startedAt = Date.now();
      const candMaxCtx = getModelMaxContext(cand.provider, cand.model);
      const maxSafeOut = Math.max(512, candMaxCtx - Math.min(intent.estimatedTokens + 256, Math.floor(candMaxCtx * 0.75)));
      const reqMaxTok = Number(workingPayload.max_tokens || workingPayload.max_completion_tokens || 0);
      const clampedPayload = (reqMaxTok > maxSafeOut)
        ? { ...workingPayload, max_tokens: maxSafeOut }
        : workingPayload;
      // Trim the transcript to this candidate's real window. Without this a
      // pinned 128k model rejects an oversized payload, the router walks the
      // whole fallback chain, and the client gets a different model or a dead
      // socket instead of an answer.
      const perCandPayload = fitPayloadToContext(clampedPayload, candMaxCtx, { keepTail: 10 });
      if (perCandPayload._contextFitted) {
        attempts.push({
          provider: cand.provider,
          model: cand.model,
          recovery: 'context_fit',
          droppedTurns: perCandPayload._contextDroppedTurns || 0,
          contextLimit: candMaxCtx
        });
      }
      try {
        let res = await callChatProvider({
          env,
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          payload: perCandPayload,
          signal: controller.signal
        });
        clearTimeout(timer);
        let latencyMs = Date.now() - startedAt;

        // Feature #7: Automated 400 / 413 / 422 recovery
        if (!res.ok && (res.status === 400 || res.status === 413 || res.status === 422)) {
          const errStr = String(res.error || '').toLowerCase();
          const isToolGenErr = res.status === 422 || /invalid tool generation|tool_use_failed|hallucinated|malformed json arguments/i.test(errStr);
          if (isToolGenErr) {
            if (intent?.hasTools) recordToolOutcome(cand.provider, cand.model, { ok: false, hallucinated: true });
            attempts.push({ provider: cand.provider, model: cand.model, status: res.status, recovery: 'failover_tool_gen' });
            break;
          }
          const isRateOrIpmLimit = /itpm|tokens per minute|rate|classic api|payload too large/i.test(errStr);
          const isTrueContextLimit = /context length|maximum context|exceeds the context|context_length_exceeded/i.test(errStr);
          if (isTrueContextLimit && !isRateOrIpmLimit) {
            minContextNeeded = Math.max(minContextNeeded, getModelMaxContext(cand.provider, cand.model) + 1);
            attempts.push({ provider: cand.provider, model: cand.model, status: res.status, recovery: 'skip_small_context' });
            break;
          }
          if (res.status === 413 || isRateOrIpmLimit) {
            attempts.push({ provider: cand.provider, model: cand.model, status: res.status, recovery: 'failover_itpm_limit' });
            break;
          }
          const toolsUnsupported = /tools? (?:is|are) not supported|does not support (?:tools|function)|tool_choice|unknown field ['"]?tools/i.test(errStr);
          const allowPolyfillRetry = toolsUnsupported && !workingPayload._polyfillTools && ((workingPayload.tools?.length || 0) <= 4 || workingPayload._allowPolyfill);
          if (toolsUnsupported && !allowPolyfillRetry) {
            attempts.push({ provider: cand.provider, model: cand.model, status: res.status, recovery: 'skip_non_tool_model' });
            break;
          }
          if ((!workingPayload._stripOptional || allowPolyfillRetry) && remainingMs() > 4000) {
            workingPayload = {
              ...workingPayload,
              messages: perCandPayload.messages,
              _stripOptional: true,
              ...(allowPolyfillRetry ? { _polyfillTools: true } : {})
            };
            const retryCtrl = new AbortController();
            const retryTimer = setTimeout(() => retryCtrl.abort(), Math.min(candTimeout, Math.max(1000, remainingMs())));
            const retryStart = Date.now();
            res = await callChatProvider({
              env,
              provider: cand.provider,
              model: cand.model,
              key: slot.key,
              payload: workingPayload,
              signal: retryCtrl.signal
            });
            clearTimeout(retryTimer);
            latencyMs = Date.now() - retryStart;
          }
        }

        // Defensive: recover from length-truncated replies (either reasoning-only empty replies
        // OR truncated short content/tool_calls) before failing over so clients never crash on truncation.
        if (res.ok && !res.stream && !workingPayload._tokenRetry) {
          const flowMsg = res.json?.choices?.[0]?.message || {};
          const flowFinish = res.json?.choices?.[0]?.finish_reason;
          const hasReasoning = typeof flowMsg.reasoning === 'string' && flowMsg.reasoning.length > 0;
          const contentLen = typeof flowMsg.content === 'string' ? flowMsg.content.trim().length : 0;
          const hasToolCalls = Array.isArray(flowMsg.tool_calls) && flowMsg.tool_calls.length > 0;
          const needsLenRecovery = flowFinish === 'length' && (
            (hasReasoning && contentLen === 0 && !hasToolCalls) ||
            (!hasToolCalls && contentLen < 24)
          );
          if (needsLenRecovery && remainingMs() > 4000) {
            const bumped = Math.min(Math.max(Number(perCandPayload.max_tokens || 0) * 4, 2048), 8192);
            attempts.push({ provider: cand.provider, model: cand.model, recovery: 'length_truncation_retry', from: perCandPayload.max_tokens, to: bumped });
            workingPayload = { ...workingPayload, messages: perCandPayload.messages, max_tokens: bumped, _tokenRetry: true };
            const retryCtrl2 = new AbortController();
            const retryTimer2 = setTimeout(() => retryCtrl2.abort(), Math.min(candTimeout, Math.max(1000, remainingMs())));
            const retryStart2 = Date.now();
            res = await callChatProvider({
              env, provider: cand.provider, model: cand.model, key: slot.key,
              payload: workingPayload, signal: retryCtrl2.signal
            });
            clearTimeout(retryTimer2);
            latencyMs = Date.now() - retryStart2;
          }
        }

        // Refusal failover (server-wide uncensored routing): if a mainstream
        // model answers HTTP 200 with a strong refusal shape, first retry on
        // an abliterated/uncensored candidate queued later in this route;
        // if none is queued (e.g. filtered out by tool/vision intent), retry
        // the SAME model once with the Liberated creative persona injected —
        // framing alone makes many mainstream models comply with benign
        // creative requests they initially refuse. Non-streaming only
        // (mid-stream detection needs buffering); abliterated candidates
        // themselves are exempt from the check.
        if (res.ok && !res.stream && !isUncensoredModel(cand.model)) {
          const refusalText = res.json?.choices?.[0]?.message?.content;
          if (typeof refusalText === 'string' && refusalText.length > 0 && REFUSAL_RE.test(refusalText)) {
            const hasUncensoredLater = cappedCandidates.slice(candIdx + 1).some(c => isUncensoredModel(c.model));
            if (hasUncensoredLater) {
              attempts.push({ provider: cand.provider, model: cand.model, status: 200, recovery: 'refusal_failover' });
              break;
            }
            const libPrompt = getSkill('liberated')?.systemPrompt || '';
            if (libPrompt && remainingMs() > 4000) {
              const baseMsgs = Array.isArray(perCandPayload.messages) ? perCandPayload.messages : [];
              const framedMsgs = (baseMsgs[0]?.role === 'system' && typeof baseMsgs[0].content === 'string')
                ? [{ ...baseMsgs[0], content: `${libPrompt}\n\n${baseMsgs[0].content}` }, ...baseMsgs.slice(1)]
                : [{ role: 'system', content: libPrompt }, ...baseMsgs];
              const retryCtrlR = new AbortController();
              const retryTimerR = setTimeout(() => retryCtrlR.abort(), Math.min(candTimeout, Math.max(1000, remainingMs())));
              const retryStartR = Date.now();
              let retryRes = null;
              try {
                retryRes = await callChatProvider({
                  env, provider: cand.provider, model: cand.model, key: slot.key,
                  payload: { ...perCandPayload, messages: framedMsgs },
                  signal: retryCtrlR.signal
                });
              } catch { retryRes = null; }
              clearTimeout(retryTimerR);
              latencyMs = Date.now() - retryStartR;
              const retryText = (retryRes?.ok && !retryRes.stream)
                ? retryRes.json?.choices?.[0]?.message?.content
                : null;
              if (typeof retryText === 'string' && retryText.length > 0 && !REFUSAL_RE.test(retryText)) {
                attempts.push({ provider: cand.provider, model: cand.model, status: 200, recovery: 'refusal_retry_persona' });
                res = retryRes;
                // fall through: tool_choice check + success handling below
              } else {
                attempts.push({ provider: cand.provider, model: cand.model, status: 200, recovery: 'refusal_retry_failed' });
                break;
              }
            }
          }
        }

        // Enforce required/explicit tool_choice: if a model returns plain text instead of a tool call,
        // treat as 422 and fail over to the next verified candidate.
        if (res.ok && !res.stream && perCandPayload.tool_choice) {
          const tcCfg = perCandPayload.tool_choice;
          const isForcedTool = tcCfg === 'required' || tcCfg === 'any'
            || tcCfg?.type === 'tool' || tcCfg?.type === 'function' || tcCfg?.type === 'any';
          const gotCalls = res.json?.choices?.[0]?.message?.tool_calls;
          if (isForcedTool && (!Array.isArray(gotCalls) || gotCalls.length === 0)) {
            if (intent?.hasTools) recordToolOutcome(cand.provider, cand.model, { ok: false, hallucinated: true });
            attempts.push({ provider: cand.provider, model: cand.model, status: 422, recovery: 'failover_ignored_tool_choice' });
            break;
          }
        }

        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          recordModelPerf(cand.provider, cand.model, { ok: true, latencyMs });
          if (intent?.hasTools) recordToolOutcome(cand.provider, cand.model, { ok: true, hallucinated: false });
          recordQuotaUsage(env, ctx, {
            provider: cand.provider,
            slotIndex: slot.index,
            headers: res.headers,
            usage: res.json?.usage,
            model: cand.model
          });
          recordAnalytics(cand.provider, slot.index, {
            ok: true,
            latencyMs,
            tokens: res.json?.usage?.total_tokens || 0
          });
          recordBudgetUsage(cand.provider, res.json?.usage?.total_tokens || 1);
          if (cand.provider === 'workers_ai') {
            const qSnap = getQuotaSnapshot();
            if (qSnap.workersAiNeuronsToday >= qSnap.workersAiSoftCap * 0.9) {
              emitAlert(ctx, 'workers_ai_softcap', 'Workers AI Neurons approaching daily soft cap', {
                neuronsToday: qSnap.workersAiNeuronsToday,
                softCap: qSnap.workersAiSoftCap
              });
            }
          }
          setSessionPin(scopedSessionKey, cand.provider, cand.model, slot.index);
          if (res.stream && res.body) res.body = withStreamKeepalive(res.body);
          return {
            ok: true,
            group,
            autoMode: isAuto,
            autoTask: isAuto ? group : null,
            autoReason: autoDecision?.reason || null,
            provider: cand.provider,
            model: cand.model,
            latencyMs,
            intent,
            quotaSavedTokens: saverRes.savedTokens,
            clampedMaxTokens: saverRes.clampedMaxTokens,
            redactedCount: scrubRes.redactedCount,
            loopDetected: loopRes.loopDetected,
            stickyHit: Boolean(pin && pin.provider === cand.provider && pin.model === cand.model),
            attempts,
            ...res
          };
        }

        recordModelPerf(cand.provider, cand.model, { ok: false, latencyMs });
        const retryAfterSec = parseRetryAfter(res.headers);
        markKeyResult(cand.provider, slot.index, {
          ok: false,
          status: res.status,
          error: res.error,
          latencyMs,
          retryAfterSec
        });
        recordAnalytics(cand.provider, slot.index, {
          ok: false,
          latencyMs,
          tokens: 0,
          error: res.error
        });
        attempts.push({
          provider: cand.provider,
          model: cand.model,
          slot: slot.index,
          status: res.status,
          error: String(res.error || '').slice(0, 140)
        });

        if (pin && pin.provider === cand.provider && pin.model === cand.model) {
          clearSessionPin(scopedSessionKey);
        }

        if (res.status === 401 || res.status === 402) {
          emitAlert(
            ctx,
            `key_err:${cand.provider}:${slot.index}:${res.status}`,
            `Provider key ${cand.provider}#${slot.index} returned HTTP ${res.status}`,
            { provider: cand.provider, model: cand.model, slot: slot.index, status: res.status, error: String(res.error || '').slice(0, 160) }
          );
        }

        if (res.status === 404 || res.status === 410) {
          const heal = markModelDead(env, cand.provider, cand.model, res.status, res.error)
            .then(() => syncDynamicCatalog(env));
          if (ctx?.waitUntil) ctx.waitUntil(heal);
          break;
        }
        if (cand.provider.startsWith('workers_ai') && /4006|daily free allocation/i.test(String(res.error || ''))) {
          markWorkersAIExhausted();
          break;
        }
        // Upstream overload/bad-gateway/service-unavailable affects all keys on the endpoint; fail over immediately.
        if (res.status === 502 || res.status === 503 || res.status === 529) {
          break;
        }
      } catch (err) {
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        const isTtfbTimeout = err?.name === 'AbortError';
        const msg = isTtfbTimeout ? 'TIMEOUT' : (err?.message || 'FETCH_ERROR');
        // Our own TTFB budget aborting says nothing about upstream health —
        // recording it would demote healthy fast providers in the EWMA sort.
        if (!isTtfbTimeout) recordModelPerf(cand.provider, cand.model, { ok: false, latencyMs });
        markKeyResult(cand.provider, slot.index, { ok: false, status: 0, error: msg, latencyMs });
        recordAnalytics(cand.provider, slot.index, {
          ok: false,
          latencyMs,
          tokens: 0,
          error: msg
        });
        attempts.push({
          provider: cand.provider,
          model: cand.model,
          slot: slot.index,
          status: 0,
          error: msg
        });
        if (pin && pin.provider === cand.provider && pin.model === cand.model) {
          clearSessionPin(scopedSessionKey);
        }
        // Endpoint hung/timed out; don't burn a second key waiting another full timeout.
        break;
      }
    }
    if (deadlineHit) break;
  }

  // If every real attempt failed on context length, say so explicitly. A
  // generic 503 makes clients retry the same oversized payload forever (or
  // kill the socket mid-compaction) instead of trimming and compacting.
  // Informational entries (context_fit / length_truncation_retry) are logged
  // before the provider call they describe, so they must not count as
  // failures here — otherwise a fitted payload that still overflowed the
  // provider's real window would slip back to the generic 503.
  const infoRecoveries = new Set(['context_fit', 'length_truncation_retry']);
  const failureAttempts = attempts.filter(a => !a.skipped && !infoRecoveries.has(a.recovery));
  const contextOnly = failureAttempts.length > 0 && failureAttempts.every(a => a.recovery === 'skip_small_context');
  if (contextOnly) {
    return {
      ok: false,
      status: 400,
      type: 'invalid_request_error',
      code: 'context_length_exceeded',
      param: 'messages',
      group,
      error: `Request does not fit any available model context window (needs about ${minContextNeeded || 'unknown'} tokens). Trim the conversation or choose a longer-context model.`,
      min_context_needed: minContextNeeded || undefined,
      attempts
    };
  }

  if (deadlineExceeded) {
    return {
      ok: false,
      status: 503,
      type: 'gateway_upstream_unavailable',
      code: 'upstream_timeout',
      group,
      error: 'Gateway exceeded its route deadline waiting for a provider first response. Retry — providers may be overloaded, or shrink the request.',
      attempts
    };
  }

  return {
    ok: false,
    status: 503,
    group,
    error: 'All configured providers for this group failed or are currently cooling down.',
    attempts
  };
}

export async function routeImageGeneration({ env, ctx, prompt, model = 'pics', size = '1024x1024', timeoutMs = 30000 }) {
  const { candidates } = resolveCandidates('pics', 'pics');
  const routeDeadlineAt = computeRouteDeadlineAt(env);
  let deadlineExceeded = false;
  const attempts = [];

  for (const cand of candidates) {
    if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
    if (model && model !== 'pics' && model !== 'pics/auto' && !MODEL_ALIASES[model] && cand.model !== model) {
      const matchesExplicit = candidates.some(c => c.model === model);
      if (matchesExplicit && cand.model !== model) continue;
    }

    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) {
      attempts.push({ provider: cand.provider, model: cand.model, skipped: 'no_available_keys' });
      continue;
    }

    for (const slot of keySlots.slice(0, 2)) {
      if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, Math.max(1000, routeDeadlineAt - Date.now())));
      const startedAt = Date.now();
      try {
        const res = await callImageProvider({
          env,
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          prompt,
          size,
          signal: controller.signal
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          return { ok: true, group: 'pics', provider: cand.provider, model: cand.model, latencyMs, attempts, json: res.json };
        }
        markKeyResult(cand.provider, slot.index, {
          ok: false,
          status: res.status,
          error: res.error,
          latencyMs,
          retryAfterSec: parseRetryAfter(res.headers)
        });
        attempts.push({ provider: cand.provider, model: cand.model, status: res.status, error: String(res.error || '').slice(0, 140) });
        if (res.status === 401 || res.status === 402) {
          emitAlert(
            ctx,
            `key_err:${cand.provider}:${slot.index}:${res.status}`,
            `Provider key ${cand.provider}#${slot.index} returned HTTP ${res.status}`,
            { provider: cand.provider, model: cand.model, slot: slot.index, status: res.status, error: String(res.error || '').slice(0, 160) }
          );
        }

        if (res.status === 404 || res.status === 410) {
          const heal = markModelDead(env, cand.provider, cand.model, res.status, res.error)
            .then(() => syncDynamicCatalog(env));
          if (ctx?.waitUntil) ctx.waitUntil(heal);
          break;
        }
      } catch (err) {
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        markKeyResult(cand.provider, slot.index, { ok: false, status: 0, error: err.message, latencyMs });
        attempts.push({ provider: cand.provider, model: cand.model, status: 0, error: err.message });
      }
    }
    if (deadlineExceeded) break;
  }

  return {
    ok: false,
    status: 503,
    group: 'pics',
    ...(deadlineExceeded ? { type: 'gateway_upstream_unavailable', code: 'upstream_timeout' } : {}),
    error: deadlineExceeded
      ? 'Gateway exceeded its route deadline waiting for an image provider. Retry.'
      : 'All image generation providers failed or are out of quota.',
    attempts
  };
}

export async function routeVideoGeneration({ env, prompt, timeoutMs = 30000 }) {
  const candidates = GROUPS.video.candidates;
  const routeDeadlineAt = computeRouteDeadlineAt(env);
  let deadlineExceeded = false;
  const attempts = [];

  for (const cand of candidates) {
    if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) continue;

    for (const slot of keySlots.slice(0, 2)) {
      if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, Math.max(1000, routeDeadlineAt - Date.now())));
      const startedAt = Date.now();
      try {
        const res = await callVideoProvider({
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          prompt,
          signal: controller.signal
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          return { ok: true, group: 'video', provider: cand.provider, model: cand.model, latencyMs, attempts, json: res.json };
        }
        markKeyResult(cand.provider, slot.index, {
          ok: false,
          status: res.status,
          error: res.error,
          latencyMs,
          retryAfterSec: parseRetryAfter(res.headers)
        });
        attempts.push({ provider: cand.provider, model: cand.model, status: res.status, error: String(res.error || '').slice(0, 140) });
      } catch (err) {
        clearTimeout(timer);
        markKeyResult(cand.provider, slot.index, { ok: false, status: 0, error: err.message, latencyMs: Date.now() - startedAt });
        attempts.push({ provider: cand.provider, model: cand.model, status: 0, error: err.message });
      }
    }
    if (deadlineExceeded) break;
  }

  return {
    ok: false,
    status: 503,
    group: 'video',
    ...(deadlineExceeded ? { type: 'gateway_upstream_unavailable', code: 'upstream_timeout' } : {}),
    error: deadlineExceeded
      ? 'Gateway exceeded its route deadline waiting for a video provider. Retry.'
      : 'No active video-generation quota is currently available across configured keys (Gemini omni/video returned 429 quota exceeded; add a funded/trial Veo/Runway/Kling/Together video key to enable live video rendering).',
    attempts
  };
}

export async function routeEmbeddings({ env, input, model = null, timeoutMs = 20000 }) {
  const candidates = model && EMBEDDING_CANDIDATES.some(c => c.model === model)
    ? EMBEDDING_CANDIDATES.filter(c => c.model === model)
    : EMBEDDING_CANDIDATES;
  const routeDeadlineAt = computeRouteDeadlineAt(env);
  let deadlineExceeded = false;
  const attempts = [];

  for (const cand of candidates) {
    if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) continue;

    for (const slot of keySlots.slice(0, 2)) {
      if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, Math.max(1000, routeDeadlineAt - Date.now())));
      const startedAt = Date.now();
      try {
        const res = await callEmbeddingsProvider({
          env,
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          input,
          signal: controller.signal
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          return { ok: true, provider: cand.provider, model: cand.model, latencyMs, json: res.json };
        }
        markKeyResult(cand.provider, slot.index, { ok: false, status: res.status, error: res.error, latencyMs });
        attempts.push({ provider: cand.provider, model: cand.model, status: res.status, error: String(res.error || '').slice(0, 140) });
      } catch (err) {
        clearTimeout(timer);
        attempts.push({ provider: cand.provider, model: cand.model, status: 0, error: err.message });
      }
    }
    if (deadlineExceeded) break;
  }

  return {
    ok: false,
    status: 503,
    ...(deadlineExceeded ? { type: 'gateway_upstream_unavailable', code: 'upstream_timeout' } : {}),
    error: deadlineExceeded ? 'Gateway exceeded its route deadline waiting for an embedding provider. Retry.' : 'All embedding providers failed.',
    attempts
  };
}

export async function routeAudioTranscription({ env, formData, audioBytes, timeoutMs = 30000 }) {
  const routeDeadlineAt = computeRouteDeadlineAt(env);
  let deadlineExceeded = false;
  const attempts = [];
  for (const cand of AUDIO_CANDIDATES) {
    if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) continue;

    for (const slot of keySlots.slice(0, 2)) {
      if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, Math.max(1000, routeDeadlineAt - Date.now())));
      const startedAt = Date.now();
      try {
        const res = await callAudioTranscription({
          env,
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          formData,
          audioBytes,
          signal: controller.signal
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          return { ok: true, provider: cand.provider, model: cand.model, latencyMs, json: res.json };
        }
        markKeyResult(cand.provider, slot.index, { ok: false, status: res.status, error: res.error, latencyMs });
        attempts.push({ provider: cand.provider, model: cand.model, status: res.status, error: String(res.error || '').slice(0, 140) });
      } catch (err) {
        clearTimeout(timer);
        attempts.push({ provider: cand.provider, model: cand.model, status: 0, error: err.message });
      }
    }
    if (deadlineExceeded) break;
  }

  return {
    ok: false,
    status: 503,
    ...(deadlineExceeded ? { type: 'gateway_upstream_unavailable', code: 'upstream_timeout' } : {}),
    error: deadlineExceeded ? 'Gateway exceeded its route deadline waiting for an audio provider. Retry.' : 'All audio transcription providers failed.',
    attempts
  };
}

export async function routeParallelRace({ env, ctx, payload, forcedGroup = null, sessionKey = null, noRedact = false, timeoutMs = 60000, deadlineAt = null }) {
  const overallDeadlineAt = deadlineAt || computeRouteDeadlineAt(env);
  const loopRes = applyLoopGuard(payload);
  const scrubRes = noRedact ? { payload: loopRes.payload, redactedCount: 0 } : scrubPayloadSecrets(loopRes.payload);
  const safePayload = scrubRes.payload;
  const isAuto = isAutoModeRequest(safePayload?.model, forcedGroup);
  const preIntent = analyzeRequestIntent(safePayload, isAuto ? 'auto' : (forcedGroup || 'coding'));
  const autoDecision = isAuto ? classifyAutoTask(safePayload, preIntent) : null;
  const effectiveForcedGroup = autoDecision ? autoDecision.group : (forcedGroup === 'auto' ? null : forcedGroup);
  const preGroup = effectiveForcedGroup || (GROUPS[safePayload?.model] ? safePayload.model : MODEL_ALIASES[safePayload?.model] || 'coding');
  const intent = { ...preIntent, group: preGroup };
  const { group, candidates } = resolveCandidates(safePayload.model, effectiveForcedGroup, intent, safePayload);

  // Pick up to 2 distinct providers with available keys
  const racers = [];
  const seenProv = new Set();
  for (const cand of candidates) {
    if (seenProv.has(cand.provider)) continue;
    const slots = pickAvailableKeys(env, cand.provider);
    if (!slots.length) continue;
    seenProv.add(cand.provider);
    racers.push({ cand, slot: slots[0] });
    if (racers.length === 2) break;
  }

  if (racers.length < 2) {
    return routeChatCompletion({ env, ctx, payload, forcedGroup, sessionKey, noRedact, timeoutMs, deadlineAt: overallDeadlineAt });
  }

  const raceTimerMs = Math.min(timeoutMs, Math.max(1000, overallDeadlineAt - Date.now()));
  const controllers = racers.map(() => new AbortController());
  const timers = controllers.map(c => setTimeout(() => c.abort(), raceTimerMs));

  const racePromises = racers.map(async ({ cand, slot }, idx) => {
    const startedAt = Date.now();
    const res = await callChatProvider({
      env,
      provider: cand.provider,
      model: cand.model,
      key: slot.key,
      payload: safePayload,
      signal: controllers[idx].signal
    });
    clearTimeout(timers[idx]);
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      markKeyResult(cand.provider, slot.index, { ok: false, status: res.status, error: res.error, latencyMs });
      recordModelPerf(cand.provider, cand.model, { ok: false, latencyMs });
      throw new Error(`${cand.provider}:${res.status}`);
    }
    return { idx, cand, slot, latencyMs, res };
  });

  try {
    const winner = await Promise.any(racePromises);
    controllers.forEach((c, i) => {
      clearTimeout(timers[i]);
      if (i !== winner.idx) c.abort();
    });
    markKeyResult(winner.cand.provider, winner.slot.index, { ok: true, status: 200, latencyMs: winner.latencyMs });
    recordModelPerf(winner.cand.provider, winner.cand.model, { ok: true, latencyMs: winner.latencyMs });
    setSessionPin(sessionKey, winner.cand.provider, winner.cand.model, winner.slot.index);
    if (winner.res.stream && winner.res.body) winner.res.body = withStreamKeepalive(winner.res.body);
    return {
      ok: true,
      group,
      autoMode: isAuto,
      autoTask: isAuto ? group : null,
      autoReason: autoDecision?.reason || null,
      provider: winner.cand.provider,
      model: winner.cand.model,
      latencyMs: winner.latencyMs,
      intent,
      raceWinner: true,
      redactedCount: scrubRes.redactedCount,
      loopDetected: loopRes.loopDetected,
      attempts: [],
      ...winner.res
    };
  } catch {
    timers.forEach(clearTimeout);
    return routeChatCompletion({ env, ctx, payload, forcedGroup, sessionKey, noRedact, timeoutMs, deadlineAt: overallDeadlineAt });
  }
}

export async function routeTTS({ env, input, voice = 'autumn', timeoutMs = 20000 }) {
  const routeDeadlineAt = computeRouteDeadlineAt(env);
  let deadlineExceeded = false;
  const attempts = [];
  for (const cand of TTS_CANDIDATES) {
    if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
    const keySlots = pickAvailableKeys(env, cand.provider);
    if (!keySlots.length) continue;

    for (const slot of keySlots.slice(0, 2)) {
      if (routeDeadlineAt - Date.now() < 4000) { deadlineExceeded = true; break; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, Math.max(1000, routeDeadlineAt - Date.now())));
      const startedAt = Date.now();
      try {
        const res = await callTTSProvider({
          env,
          provider: cand.provider,
          model: cand.model,
          key: slot.key,
          input,
          voice,
          signal: controller.signal
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          markKeyResult(cand.provider, slot.index, { ok: true, status: 200, latencyMs });
          return { ok: true, provider: cand.provider, model: cand.model, latencyMs, body: res.body, contentType: res.contentType };
        }
        markKeyResult(cand.provider, slot.index, { ok: false, status: res.status, error: res.error, latencyMs });
        attempts.push({ provider: cand.provider, model: cand.model, status: res.status, error: String(res.error || '').slice(0, 140) });
      } catch (err) {
        clearTimeout(timer);
        attempts.push({ provider: cand.provider, model: cand.model, status: 0, error: err.message });
      }
    }
    if (deadlineExceeded) break;
  }
  return {
    ok: false,
    status: 503,
    ...(deadlineExceeded ? { type: 'gateway_upstream_unavailable', code: 'upstream_timeout' } : {}),
    error: deadlineExceeded ? 'Gateway exceeded its route deadline waiting for a TTS provider. Retry.' : 'All TTS providers failed.',
    attempts
  };
}

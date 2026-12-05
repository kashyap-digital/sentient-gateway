/**
 * Proactive Quota Manager & Quota Saver - PHASE 1 UPGRADE
 * - Tracks daily per-key requests/tokens & Workers AI Neurons in isolate memory + KV
 * - Parses upstream x-ratelimit-* headers to rest keys BEFORE hitting 429
 * - Compacts stale middle tool outputs in long coding sessions to cut token burn
 * - Clamps oversized max_tokens on lightweight turns to preserve TPM headroom
 * - PHASE 1: Per-key RPM limits + Predictive quota exhaustion
 */

let quotaConfig = {
  enabled: true,
  compactHistory: true,
  compactTriggerTokens: 28000,
  clampMaxTokens: true,
  workersAiSoftCapNeurons: 8500,
  // PHASE 1: Per-key RPM limits (requests per minute per key slot)
  // Format: { provider: { slotIndex: rpmLimit } }
  keyRpmLimits: {},
  // PHASE 1: Predictive exhaustion settings
  predictExhaustionEnabled: true,
  predictionWindowMinutes: 60, // look ahead N minutes
  exhaustionConfidenceThreshold: 0.6, // min confidence to flag
};

let quotaState = {
  day: new Date().toISOString().slice(0, 10),
  workersAiNeuronsToday: 0,
  savedTokensEst: 0,
  compactedRequests: 0,
  providers: {}, // "provider#slot" -> { reqToday, tokensToday, reqMin, minWindowStart, remainingReq, remainingTok, restUntil }
  // PHASE 1: Hourly usage buckets for prediction
  hourlyUsage: {}, // "provider#slot#hour" -> count
  // PHASE 1: Last known key health scores
  keyHealthScores: {}, // "provider#slot" -> { score, lastUpdated }
  // PHASE 2: Usage analytics tracking
  analytics: {
    // "provider" -> { hourly: { hour: { reqs, tokens, errors, latencySum } }, daily: { date: { reqs, tokens, errors } } }
    providers: {},
    // Global error tracking: "provider#slot" -> { errors: [], lastError, errorRate }
    errorTracking: {},
    // Latency samples: "provider" -> [latencyMs, ...]
    latencySamples: {},
    // Alert history: [{ ts, type, provider, slot, message }]
    alerts: []
  },
  // PHASE 3: Quota budget management
  budgets: {
    // "provider" -> { daily: { limit, used, resetAt }, weekly: { limit, used, resetAt }, monthly: { limit, used, resetAt } }
    providers: {},
    // Global budget settings
    globalDailyLimit: 0, // 0 = unlimited
    globalDailyUsed: 0,
    globalDailyResetAt: 0,
    // Budget alert thresholds
    alertThresholds: [0.5, 0.8, 0.95],
    // Auto-downgrade settings
    autoDowngrade: true,
    downgradeThreshold: 0.9 // downgrade models when budget > 90% used
  }
};

let quotaLoadedAt = 0;
let lastQuotaFlushAt = 0;
let lastQuotaWriteHash = '';

// PHASE 9: Cloudflare KV free tier = 100k reads / 1k writes per DAY. Track every
// operation, coalesce redundant writes, and hard-cap writes so the account never
// gets throttled or billed overage.
const KV_LIMITS = { reads: 100000, writes: 1000 };
const KV_WRITE_CAP = 600;            // safety margin below the 1,000/day limit
const KV_FLUSH_MS = 120_000;         // was 25s → 120s (5x fewer writes)
const KV_HYDRATE_MS = 300_000;       // was 60s → 300s (5x fewer reads)
let kvOps = {
  day: new Date().toISOString().slice(0, 10),
  reads: 0,
  writes: 0,
  skippedWrites: 0,
  blockedWrites: 0,
  lastWriteAt: 0
};

function kvResetIfNewDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (kvOps.day !== today) {
    kvOps = { day: today, reads: 0, writes: 0, skippedWrites: 0, blockedWrites: 0, lastWriteAt: 0 };
  }
}

export function noteKvRead(n = 1) {
  kvResetIfNewDay();
  kvOps.reads += n;
}

// Returns true when the write is allowed by the daily cap. Does not perform it.
export function kvWriteAllowed() {
  kvResetIfNewDay();
  return kvOps.writes < KV_WRITE_CAP;
}

// PHASE 9: Coalesced KV write — skips when nothing changed or when the daily cap
// is reached. Returns whether the write actually happened.
export function kvWriteMaybe(env, key, value) {
  if (!env?.GATEWAY_KV) return false;
  kvResetIfNewDay();
  if (kvOps.writes >= KV_WRITE_CAP) {
    kvOps.blockedWrites += 1;
    return false;
  }
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  const hash = `${key}:${serialized.length}:${simpleHash(serialized)}`;
  if (hash === lastQuotaWriteHash && Date.now() - kvOps.lastWriteAt < KV_FLUSH_MS) {
    kvOps.skippedWrites += 1;
    return false;
  }
  lastQuotaWriteHash = hash;
  kvOps.writes += 1;
  kvOps.lastWriteAt = Date.now();
  const p = env.GATEWAY_KV.put(key, serialized).catch(() => {});
  return true;
}

function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) { h = ((h << 5) - h) + str.charCodeAt(i); h |= 0; }
  return h;
}

export function getKvUsage() {
  kvResetIfNewDay();
  return {
    day: kvOps.day,
    limits: KV_LIMITS,
    writeCap: KV_WRITE_CAP,
    used: {
      reads: kvOps.reads,
      writes: kvOps.writes,
      percentOfFreeWriteLimit: Number(((kvOps.writes / KV_LIMITS.writes) * 100).toFixed(1))
    },
    saved: {
      skippedDuplicateWrites: kvOps.skippedWrites,
      blockedByCap: kvOps.blockedWrites
    },
    note: 'Per-isolate counters: a Cloudflare Worker may run several isolates, so totals under-report real usage. The 600/day write cap is the real guard.'
  };
}

function ensureCurrentDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (quotaState.day !== today) {
    quotaState = {
      day: today,
      workersAiNeuronsToday: 0,
      savedTokensEst: 0,
      compactedRequests: 0,
      providers: {},
      hourlyUsage: {},
      keyHealthScores: {},
      analytics: {
        providers: {},
        errorTracking: {},
        latencySamples: {},
        alerts: quotaState.analytics?.alerts || []
      },
      budgets: {
        providers: quotaState.budgets?.providers || {},
        globalDailyLimit: quotaState.budgets?.globalDailyLimit || 0,
        globalDailyUsed: 0,
        globalDailyResetAt: new Date(new Date().setHours(24, 0, 0, 0)).getTime(),
        alertThresholds: quotaState.budgets?.alertThresholds || [0.5, 0.8, 0.95],
        autoDowngrade: quotaState.budgets?.autoDowngrade !== false,
        downgradeThreshold: quotaState.budgets?.downgradeThreshold || 0.9
      }
    };
  }
}

export async function hydrateQuotaFromKV(env) {
  ensureCurrentDay();
  if (!env?.GATEWAY_KV) return;
  if (Date.now() - quotaLoadedAt < KV_HYDRATE_MS) return;
  try {
    noteKvRead(2);
    const [cfg, st] = await Promise.all([
      env.GATEWAY_KV.get('quota_cfg:v1', 'json'),
      env.GATEWAY_KV.get('quota:v1', 'json')
    ]);
    if (cfg && typeof cfg === 'object') quotaConfig = { ...quotaConfig, ...cfg };
    if (st && st.day === quotaState.day && typeof st.providers === 'object') {
      // PHASE 4: Deep merge analytics and budgets from KV
      const mergedAnalytics = st.analytics && typeof st.analytics === 'object'
        ? {
            providers: { ...(quotaState.analytics?.providers || {}), ...(st.analytics.providers || {}) },
            errorTracking: { ...(quotaState.analytics?.errorTracking || {}), ...(st.analytics.errorTracking || {}) },
            latencySamples: { ...(quotaState.analytics?.latencySamples || {}), ...(st.analytics.latencySamples || {}) },
            alerts: [...(st.analytics.alerts || []), ...(quotaState.analytics?.alerts || [])].slice(0, 50)
          }
        : quotaState.analytics;

      const mergedBudgets = st.budgets && typeof st.budgets === 'object'
        ? {
            providers: { ...(quotaState.budgets?.providers || {}), ...(st.budgets.providers || {}) },
            globalDailyLimit: st.budgets.globalDailyLimit || quotaState.budgets?.globalDailyLimit || 0,
            globalDailyUsed: Math.max(quotaState.budgets?.globalDailyUsed || 0, st.budgets.globalDailyUsed || 0),
            globalDailyResetAt: st.budgets.globalDailyResetAt || quotaState.budgets?.globalDailyResetAt || 0,
            alertThresholds: st.budgets.alertThresholds || quotaState.budgets?.alertThresholds || [0.5, 0.8, 0.95],
            autoDowngrade: st.budgets.autoDowngrade !== undefined ? st.budgets.autoDowngrade : (quotaState.budgets?.autoDowngrade !== false),
            downgradeThreshold: st.budgets.downgradeThreshold || quotaState.budgets?.downgradeThreshold || 0.9
          }
        : quotaState.budgets;

      quotaState = {
        ...quotaState,
        ...st,
        workersAiNeuronsToday: Math.max(quotaState.workersAiNeuronsToday, st.workersAiNeuronsToday || 0),
        savedTokensEst: Math.max(quotaState.savedTokensEst, st.savedTokensEst || 0),
        compactedRequests: Math.max(quotaState.compactedRequests, st.compactedRequests || 0),
        analytics: mergedAnalytics || quotaState.analytics,
        budgets: mergedBudgets || quotaState.budgets
      };
    }
    quotaLoadedAt = Date.now();
  } catch {}
}

// Merge incoming per-key RPM limits into the existing map, one provider at a time.
function mergeKeyRpmLimits(existing, incoming) {
  if (!incoming) return existing;
  const merged = { ...(existing || {}) };
  for (const [prov, slots] of Object.entries(incoming)) {
    if (slots === null) { delete merged[prov]; continue; }
    merged[prov] = { ...(merged[prov] || {}), ...slots };
  }
  return merged;
}

export async function saveQuotaConfig(env, next) {
  quotaConfig = {
    enabled: next?.enabled !== undefined ? Boolean(next.enabled) : quotaConfig.enabled,
    compactHistory: next?.compactHistory !== undefined ? Boolean(next.compactHistory) : quotaConfig.compactHistory,
    compactTriggerTokens: Number(next?.compactTriggerTokens) > 4000 ? Number(next.compactTriggerTokens) : quotaConfig.compactTriggerTokens,
    clampMaxTokens: next?.clampMaxTokens !== undefined ? Boolean(next.clampMaxTokens) : quotaConfig.clampMaxTokens,
    workersAiSoftCapNeurons: Number(next?.workersAiSoftCapNeurons) > 500 ? Number(next.workersAiSoftCapNeurons) : quotaConfig.workersAiSoftCapNeurons,
    // PHASE 1 — merge per-provider RPM limits instead of replacing the whole object,
    // so updating one provider never wipes another provider's limits.
    keyRpmLimits: mergeKeyRpmLimits(quotaConfig.keyRpmLimits, next?.keyRpmLimits),
    predictExhaustionEnabled: next?.predictExhaustionEnabled !== undefined ? Boolean(next.predictExhaustionEnabled) : quotaConfig.predictExhaustionEnabled,
    predictionWindowMinutes: Number(next?.predictionWindowMinutes) > 0 ? Number(next.predictionWindowMinutes) : quotaConfig.predictionWindowMinutes,
    exhaustionConfidenceThreshold: Number(next?.exhaustionConfidenceThreshold) > 0 ? Number(next.exhaustionConfidenceThreshold) : quotaConfig.exhaustionConfidenceThreshold
  };
  // PHASE 3: Budget settings
  if (next?.budgets) {
    if (next.budgets.globalDailyLimit !== undefined) {
      quotaState.budgets.globalDailyLimit = Math.max(0, Number(next.budgets.globalDailyLimit) || 0);
    }
    if (next.budgets.autoDowngrade !== undefined) {
      quotaState.budgets.autoDowngrade = Boolean(next.budgets.autoDowngrade);
    }
    if (next.budgets.downgradeThreshold !== undefined) {
      quotaState.budgets.downgradeThreshold = Number(next.budgets.downgradeThreshold) || 0.9;
    }
    if (next.budgets.alertThresholds) {
      quotaState.budgets.alertThresholds = next.budgets.alertThresholds;
    }
  }
  if (next?.providerBudgets) {
    for (const [prov, b] of Object.entries(next.providerBudgets)) {
      setProviderBudget(prov, b);
    }
  }
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('quota_cfg:v1', JSON.stringify(quotaConfig));
    quotaLoadedAt = Date.now();
  }
  return quotaConfig;
}

function getSlotRecord(provider, slotIndex) {
  ensureCurrentDay();
  const k = `${provider}#${slotIndex}`;
  if (!quotaState.providers[k]) {
    quotaState.providers[k] = {
      reqToday: 0,
      tokensToday: 0,
      reqMin: 0,
      minWindowStart: Date.now(),
      remainingReq: null,
      remainingTok: null,
      restUntil: 0
    };
  }
  const rec = quotaState.providers[k];
  if (Date.now() - rec.minWindowStart > 60_000) {
    rec.minWindowStart = Date.now();
    rec.reqMin = 0;
  }
  return rec;
}

export function isSlotResting(provider, slotIndex) {
  const rec = getSlotRecord(provider, slotIndex);
  if (rec.restUntil && Date.now() < rec.restUntil) return true;
  if (rec.restUntil && Date.now() >= rec.restUntil) rec.restUntil = 0;

  // PHASE 1: Per-key RPM limit check
  const rpmLimit = quotaConfig.keyRpmLimits?.[provider]?.[slotIndex];
  if (rpmLimit && rec.reqMin >= rpmLimit) return true;

  // Soft per-minute cap on single key to avoid bursting into 429
  if (provider === 'groq' && rec.reqMin >= 25) return true;
  if (provider === 'mistral' && rec.reqMin >= 15) return true;
  if (provider === 'gemini' && rec.reqMin >= 12) return true;
  return false;
}

export function getSlotReqToday(provider, slotIndex) {
  return getSlotRecord(provider, slotIndex).reqToday;
}

// PHASE 1: Get RPM limit for a key slot
export function getKeyRpmLimit(provider, slotIndex) {
  return quotaConfig.keyRpmLimits?.[provider]?.[slotIndex] ?? null;
}

// PHASE 1: Set RPM limit for a key slot
export async function setKeyRpmLimit(env, provider, slotIndex, rpmLimit) {
  if (!quotaConfig.keyRpmLimits) quotaConfig.keyRpmLimits = {};
  if (!quotaConfig.keyRpmLimits[provider]) quotaConfig.keyRpmLimits[provider] = {};
  quotaConfig.keyRpmLimits[provider][slotIndex] = rpmLimit;

  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('quota_cfg:v1', JSON.stringify(quotaConfig));
    quotaLoadedAt = Date.now();
  }
  return quotaConfig.keyRpmLimits[provider][slotIndex];
}

// PHASE 1: Record hourly usage bucket for prediction
function recordHourlyUsage(provider, slotIndex) {
  if (!quotaConfig.predictExhaustionEnabled) return;
  const hour = Math.floor(Date.now() / 3600_000);
  const k = `${provider}#${slotIndex}#${hour}`;
  if (!quotaState.hourlyUsage[k]) quotaState.hourlyUsage[k] = 0;
  quotaState.hourlyUsage[k] += 1;

  // Clean up old hourly buckets (keep last 48 hours)
  const cutoffHour = hour - 48;
  for (const key of Object.keys(quotaState.hourlyUsage)) {
    const parts = key.split('#');
    const h = Number(parts[parts.length - 1]);
    if (h < cutoffHour) delete quotaState.hourlyUsage[key];
  }
}

// PHASE 1: Predict key exhaustion based on recent hourly usage
export function predictKeyExhaustion(provider, slotIndex) {
  if (!quotaConfig.predictExhaustionEnabled) return null;

  const hour = Math.floor(Date.now() / 3600_000);
  const windowMinutes = quotaConfig.predictionWindowMinutes;
  const currentTime = Date.now();

  // Collect recent usage across last few hours
  let totalUsage = 0;
  let hoursWithData = 0;
  for (let h = hour - 3; h <= hour; h++) {
    const k = `${provider}#${slotIndex}#${h}`;
    if (quotaState.hourlyUsage[k]) {
      totalUsage += quotaState.hourlyUsage[k];
      hoursWithData += 1;
    }
  }

  if (hoursWithData === 0) return null;

  // Calculate average requests per minute from recent hours
  const totalMinutes = hoursWithData * 60;
  const avgRpm = totalUsage / totalMinutes;

  if (avgRpm <= 0) return null;

  // Check if RPM limit exists
  const rpmLimit = quotaConfig.keyRpmLimits?.[provider]?.[slotIndex];
  if (!rpmLimit) {
    // No RPM limit set - predict based on daily patterns instead
    return {
      provider,
      slotIndex,
      avgRpm: Number(avgRpm.toFixed(2)),
      predictedExhaustionMinutes: null,
      remainingMinutes: null,
      confidence: 0.3,
      message: 'No RPM limit set - using historical average only'
    };
  }

  // Current minute usage
  const rec = getSlotRecord(provider, slotIndex);
  const usedThisMinute = rec.reqMin;
  const remainingThisMinute = Math.max(0, rpmLimit - usedThisMinute);

  // Time until RPM window resets (up to 60 seconds)
  const secondsUntilReset = Math.max(0, 60_000 - (currentTime - rec.minWindowStart));
  const minutesUntilReset = secondsUntilReset / 60_000;

  // Predict exhaustion: at current rate, when will we hit the limit?
  // If we've used X requests this minute and rate is avgRpm/min:
  const minutesToLimit = (rpmLimit - usedThisMinute) / avgRpm;

  // Confidence based on data availability
  const confidence = Math.min(0.95, 0.3 + (hoursWithData * 0.2));

  return {
    provider,
    slotIndex,
    rpmLimit,
    usedThisMinute,
    remainingThisMinute,
    avgRpm: Number(avgRpm.toFixed(2)),
    minutesUntilReset: Number(minutesUntilReset.toFixed(2)),
    predictedExhaustionMinutes: Number(Math.max(0, minutesToLimit).toFixed(2)),
    confidence: Number(confidence.toFixed(2)),
    willExhaustWithinWindow: minutesToLimit <= windowMinutes && confidence >= quotaConfig.exhaustionConfidenceThreshold
  };
}

// PHASE 1: Get all keys predicted to exhaust soon
export function getPredictedExhaustions(provider = null) {
  if (!quotaConfig.predictExhaustionEnabled) return [];

  const results = [];
  const now = Date.now();
  const hour = Math.floor(now / 3600_000);

  // Check all slot keys that have usage data
  for (const key of Object.keys(quotaState.providers)) {
    const parts = key.split('#');
    const prov = parts[0];
    const slot = Number(parts[1]);

    if (provider && prov !== provider) continue;

    // Also check hourly usage keys for keys that might not have provider records yet
    const pred = predictKeyExhaustion(prov, slot);
    if (pred && pred.willExhaustWithinWindow) {
      results.push(pred);
    }
  }

  // Sort by predicted exhaustion time (soonest first)
  results.sort((a, b) => (a.predictedExhaustionMinutes || 999) - (b.predictedExhaustionMinutes || 999));
  return results;
}

// PHASE 2: Record analytics for a request
export function recordAnalytics(provider, slotIndex, { ok, latencyMs = 0, tokens = 0, error = null }) {
  ensureCurrentDay();
  if (!quotaState.analytics) {
    quotaState.analytics = { providers: {}, errorTracking: {}, latencySamples: {}, alerts: [] };
  }
  const hour = Math.floor(Date.now() / 3600_000);
  const date = new Date().toISOString().slice(0, 10);
  const slotKey = `${provider}#${slotIndex}`;

  // Initialize provider analytics
  if (!quotaState.analytics.providers[provider]) {
    quotaState.analytics.providers[provider] = { hourly: {}, daily: {} };
  }
  const pa = quotaState.analytics.providers[provider];

  // Hourly tracking
  if (!pa.hourly[hour]) {
    pa.hourly[hour] = { reqs: 0, tokens: 0, errors: 0, latencySum: 0 };
  }
  pa.hourly[hour].reqs += 1;
  pa.hourly[hour].tokens += tokens;
  if (!ok) pa.hourly[hour].errors += 1;
  pa.hourly[hour].latencySum += latencyMs;

  // Daily tracking
  if (!pa.daily[date]) {
    pa.daily[date] = { reqs: 0, tokens: 0, errors: 0 };
  }
  pa.daily[date].reqs += 1;
  pa.daily[date].tokens += tokens;
  if (!ok) pa.daily[date].errors += 1;

  // Error tracking per slot
  if (!quotaState.analytics.errorTracking[slotKey]) {
    quotaState.analytics.errorTracking[slotKey] = { errors: [], lastError: null, errorRate: 0, totalReqs: 0 };
  }
  const et = quotaState.analytics.errorTracking[slotKey];
  et.totalReqs += 1;
  if (!ok) {
    et.errors.push({ ts: Date.now(), error: String(error || '').slice(0, 100) });
    et.lastError = String(error || '').slice(0, 100);
    // Keep last 20 errors
    if (et.errors.length > 20) et.errors = et.errors.slice(-20);
  }
  et.errorRate = et.totalReqs > 0 ? et.errors.length / et.totalReqs : 0;

  // Latency samples per provider
  if (!quotaState.analytics.latencySamples[provider]) {
    quotaState.analytics.latencySamples[provider] = [];
  }
  if (latencyMs > 0) {
    const samples = quotaState.analytics.latencySamples[provider];
    samples.push(latencyMs);
    // Keep last 100 samples
    if (samples.length > 100) samples.shift();
  }

  // Clean up old hourly data (keep last 48 hours)
  const cutoffHour = hour - 48;
  for (const h of Object.keys(pa.hourly)) {
    if (Number(h) < cutoffHour) delete pa.hourly[h];
  }

  // Clean up old daily data (keep last 30 days)
  const cutoffDate = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  for (const d of Object.keys(pa.daily)) {
    if (d < cutoffDate) delete pa.daily[d];
  }
}

// PHASE 2: Get usage analytics summary
export function getUsageAnalytics(provider = null) {
  ensureCurrentDay();
  if (!quotaState.analytics) {
    quotaState.analytics = { providers: {}, errorTracking: {}, latencySamples: {}, alerts: [] };
  }
  const now = Date.now();
  const hour = Math.floor(now / 3600_000);
  const date = new Date().toISOString().slice(0, 10);
  const last24h = hour - 24;

  const result = {
    timestamp: new Date().toISOString(),
    providers: {}
  };

  const providers = provider ? [provider] : Object.keys(quotaState.analytics.providers);

  for (const prov of providers) {
    const pa = quotaState.analytics.providers[prov];
    if (!pa) continue;

    // Last 24h hourly data
    const hourlyData = [];
    for (let h = last24h; h <= hour; h++) {
      const hd = pa.hourly[h];
      hourlyData.push({
        hour: h,
        hourLabel: new Date(h * 3600_000).toISOString().slice(11, 16),
        reqs: hd?.reqs || 0,
        tokens: hd?.tokens || 0,
        errors: hd?.errors || 0,
        avgLatency: hd && hd.reqs > 0 ? Math.round(hd.latencySum / hd.reqs) : 0
      });
    }

    // Today's totals
    const todayData = pa.daily[date] || { reqs: 0, tokens: 0, errors: 0 };

    // Latency percentiles
    const samples = (quotaState.analytics.latencySamples[prov] || []).sort((a, b) => a - b);
    const p50 = samples.length ? samples[Math.floor(samples.length * 0.5)] : 0;
    const p95 = samples.length ? samples[Math.floor(samples.length * 0.95)] : 0;
    const p99 = samples.length ? samples[Math.floor(samples.length * 0.99)] : 0;
    const avgLatency = samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : 0;

    // Error rate across all slots for this provider
    let totalErrors = 0;
    let totalReqs = 0;
    const slotErrors = {};
    for (const [slotKey, et] of Object.entries(quotaState.analytics.errorTracking)) {
      if (slotKey.startsWith(prov + '#')) {
        totalErrors += et.errors.length;
        totalReqs += et.totalReqs;
        slotErrors[slotKey] = {
          errorRate: Number((et.errorRate * 100).toFixed(1)),
          lastError: et.lastError,
          recentErrors: et.errors.slice(-5)
        };
      }
    }

    result.providers[prov] = {
      hourly24h: hourlyData,
      today: {
        reqs: todayData.reqs,
        tokens: todayData.tokens,
        errors: todayData.errors,
        errorRate: todayData.reqs > 0 ? Number(((todayData.errors / todayData.reqs) * 100).toFixed(1)) : 0
      },
      latency: {
        samples: samples.length,
        avg: avgLatency,
        p50,
        p95,
        p99
      },
      slots: slotErrors,
      totalErrors,
      totalReqs,
      overallErrorRate: totalReqs > 0 ? Number(((totalErrors / totalReqs) * 100).toFixed(1)) : 0
    };
  }

  return result;
}

// PHASE 4: Get 30-day analytics history summary
export function getAnalyticsHistory(days = 30) {
  ensureCurrentDay();
  if (!quotaState.analytics) {
    quotaState.analytics = { providers: {}, errorTracking: {}, latencySamples: {}, alerts: [] };
  }
  const result = { days: [], providers: {} };
  const now = Date.now();
  const cutoffDate = new Date(now - days * 86400_000).toISOString().slice(0, 10);

  // Collect all dates
  const allDates = new Set();
  for (const pa of Object.values(quotaState.analytics.providers)) {
    for (const d of Object.keys(pa.daily || {})) {
      if (d >= cutoffDate) allDates.add(d);
    }
  }

  const sortedDates = [...allDates].sort();

  for (const prov of Object.keys(quotaState.analytics.providers)) {
    const pa = quotaState.analytics.providers[prov];
    const dailyData = [];
    let totalReqs = 0, totalTokens = 0, totalErrors = 0;

    for (const d of sortedDates) {
      const dd = pa.daily?.[d] || { reqs: 0, tokens: 0, errors: 0 };
      dailyData.push({ date: d, reqs: dd.reqs, tokens: dd.tokens, errors: dd.errors });
      totalReqs += dd.reqs;
      totalTokens += dd.tokens;
      totalErrors += dd.errors;
    }

    result.providers[prov] = {
      daily: dailyData,
      totals: { reqs: totalReqs, tokens: totalTokens, errors: totalErrors },
      errorRate: totalReqs > 0 ? Number(((totalErrors / totalReqs) * 100).toFixed(1)) : 0
    };
  }

  result.dates = sortedDates;
  return result;
}

// PHASE 2: Get provider health report
export function getProviderHealthReport() {
  ensureCurrentDay();
  if (!quotaState.analytics) {
    quotaState.analytics = { providers: {}, errorTracking: {}, latencySamples: {}, alerts: [] };
  }
  const analytics = getUsageAnalytics();
  const predictions = getPredictedExhaustions();
  const quotaSnap = getQuotaSnapshot();

  const providers = {};
  for (const [prov, data] of Object.entries(analytics.providers)) {
    const quotaProv = quotaSnap.byProvider?.[prov];
    providers[prov] = {
      status: data.overallErrorRate > 20 ? 'degraded' : (data.today.reqs > 0 ? 'active' : 'idle'),
      todayReqs: data.today.reqs,
      todayErrors: data.today.errors,
      errorRate: data.overallErrorRate,
      avgLatency: data.latency.avg,
      p95Latency: data.latency.p95,
      activeKeys: quotaProv?.availableKeys || 0,
      totalKeys: quotaProv?.totalKeys || 0,
      restingSlots: quotaProv?.restingSlots || 0,
      predictions: predictions.filter(p => p.provider === prov)
    };
  }

  return {
    timestamp: new Date().toISOString(),
    providers,
    totalPredictions: predictions.length,
    criticalPredictions: predictions.filter(p => p.willExhaustWithinWindow).length
  };
}

// PHASE 2: Check exhaustion alerts and return alerts to send
export function checkExhaustionAlerts() {
  if (!quotaState.analytics) {
    quotaState.analytics = { providers: {}, errorTracking: {}, latencySamples: {}, alerts: [] };
  }
  if (!quotaConfig.predictExhaustionEnabled) return [];

  const predictions = getPredictedExhaustions();
  const alerts = [];

  for (const pred of predictions) {
    if (pred.willExhaustWithinWindow) {
      alerts.push({
        type: 'quota_exhaustion',
        provider: pred.provider,
        slotIndex: pred.slotIndex,
        severity: pred.predictedExhaustionMinutes <= 5 ? 'critical' : 'warning',
        message: `Key ${pred.provider}#${pred.slotIndex} predicted to exhaust in ${pred.predictedExhaustionMinutes} min (avg ${pred.avgRpm} RPM, limit ${pred.rpmLimit})`,
        prediction: pred
      });
    }
  }

  // Check provider health degradation
  const health = getProviderHealthReport();
  for (const [prov, data] of Object.entries(health.providers)) {
    if (data.status === 'degraded' && data.todayReqs > 10) {
      alerts.push({
        type: 'provider_degradation',
        provider: prov,
        severity: 'warning',
        message: `Provider ${prov} degraded: ${data.errorRate}% error rate (${data.todayErrors}/${data.todayReqs} requests failed)`,
        health: data
      });
    }
  }

  // Store alerts in history
  for (const alert of alerts) {
    quotaState.analytics.alerts.unshift({
      ts: new Date().toISOString(),
      ...alert
    });
  }
  // Keep last 50 alerts
  if (quotaState.analytics.alerts.length > 50) {
    quotaState.analytics.alerts = quotaState.analytics.alerts.slice(0, 50);
  }

  return alerts;
}

// PHASE 2: Get alert history
export function getAlertHistory(limit = 20) {
  return (quotaState.analytics.alerts || []).slice(0, limit);
}

// PHASE 3: Set budget for a provider
export function setProviderBudget(provider, { daily = 0, weekly = 0, monthly = 0 } = {}) {
  if (!quotaState.budgets.providers[provider]) {
    quotaState.budgets.providers[provider] = {
      daily: { limit: 0, used: 0, resetAt: 0 },
      weekly: { limit: 0, used: 0, resetAt: 0 },
      monthly: { limit: 0, used: 0, resetAt: 0 }
    };
  }
  const b = quotaState.budgets.providers[provider];
  if (daily > 0) b.daily.limit = daily;
  if (weekly > 0) b.weekly.limit = weekly;
  if (monthly > 0) b.monthly.limit = monthly;

  // Set reset times
  const now = Date.now();
  if (!b.daily.resetAt || b.daily.resetAt < now) {
    b.daily.resetAt = new Date(new Date().setHours(24, 0, 0, 0)).getTime();
    b.daily.used = 0;
  }
  if (!b.weekly.resetAt || b.weekly.resetAt < now) {
    const d = new Date();
    d.setDate(d.getDate() + (7 - d.getDay()));
    d.setHours(0, 0, 0, 0);
    b.weekly.resetAt = d.getTime();
    b.weekly.used = 0;
  }
  if (!b.monthly.resetAt || b.monthly.resetAt < now) {
    const d = new Date();
    d.setMonth(d.getMonth() + 1, 1);
    d.setHours(0, 0, 0, 0);
    b.monthly.resetAt = d.getTime();
    b.monthly.used = 0;
  }

  return b;
}

// PHASE 3: Record budget usage
export function recordBudgetUsage(provider, tokens = 1) {
  const now = Date.now();
  const b = quotaState.budgets.providers[provider];
  if (!b) return { allowed: true };

  // Reset if needed
  if (b.daily.resetAt && now >= b.daily.resetAt) {
    b.daily.used = 0;
    b.daily.resetAt = new Date(new Date().setHours(24, 0, 0, 0)).getTime();
  }
  if (b.weekly.resetAt && now >= b.weekly.resetAt) {
    b.weekly.used = 0;
    const d = new Date();
    d.setDate(d.getDate() + (7 - d.getDay()));
    d.setHours(0, 0, 0, 0);
    b.weekly.resetAt = d.getTime();
  }
  if (b.monthly.resetAt && now >= b.monthly.resetAt) {
    b.monthly.used = 0;
    const d = new Date();
    d.setMonth(d.getMonth() + 1, 1);
    d.setHours(0, 0, 0, 0);
    b.monthly.resetAt = d.getTime();
  }

  // Check budgets
  let allowed = true;
  let reason = '';
  if (b.daily.limit > 0 && b.daily.used + tokens > b.daily.limit) {
    allowed = false;
    reason = 'daily_budget_exceeded';
  }
  if (b.weekly.limit > 0 && b.weekly.used + tokens > b.weekly.limit) {
    allowed = false;
    reason = 'weekly_budget_exceeded';
  }
  if (b.monthly.limit > 0 && b.monthly.used + tokens > b.monthly.limit) {
    allowed = false;
    reason = 'monthly_budget_exceeded';
  }

  if (allowed) {
    b.daily.used += tokens;
    b.weekly.used += tokens;
    b.monthly.used += tokens;
  }

  // Global budget check
  if (quotaState.budgets.globalDailyLimit > 0) {
    if (quotaState.budgets.globalDailyResetAt && now >= quotaState.budgets.globalDailyResetAt) {
      quotaState.budgets.globalDailyUsed = 0;
      quotaState.budgets.globalDailyResetAt = new Date(new Date().setHours(24, 0, 0, 0)).getTime();
    }
    if (quotaState.budgets.globalDailyUsed + tokens > quotaState.budgets.globalDailyLimit) {
      allowed = false;
      reason = 'global_daily_budget_exceeded';
    } else if (allowed) {
      quotaState.budgets.globalDailyUsed += tokens;
    }
  }

  return { allowed, reason, budget: b };
}

// PHASE 3: Get budget status
export function getBudgetStatus(provider = null) {
  if (!quotaState.budgets) {
    quotaState.budgets = { providers: {}, globalDailyLimit: 0, globalDailyUsed: 0, globalDailyResetAt: 0, alertThresholds: [0.5, 0.8, 0.95], autoDowngrade: true, downgradeThreshold: 0.9 };
  }
  const now = Date.now();
  const result = { global: {}, providers: {} };

  // Global budget
  result.global = {
    dailyLimit: quotaState.budgets.globalDailyLimit,
    dailyUsed: quotaState.budgets.globalDailyUsed,
    dailyRemaining: Math.max(0, quotaState.budgets.globalDailyLimit - quotaState.budgets.globalDailyUsed),
    dailyPercent: quotaState.budgets.globalDailyLimit > 0
      ? Number(((quotaState.budgets.globalDailyUsed / quotaState.budgets.globalDailyLimit) * 100).toFixed(1))
      : 0,
    resetAt: quotaState.budgets.globalDailyResetAt
  };

  const providers = provider ? [provider] : Object.keys(quotaState.budgets.providers);
  for (const prov of providers) {
    const b = quotaState.budgets.providers[prov];
    if (!b) continue;
    result.providers[prov] = {
      daily: {
        limit: b.daily.limit,
        used: b.daily.used,
        remaining: Math.max(0, b.daily.limit - b.daily.used),
        percent: b.daily.limit > 0 ? Number(((b.daily.used / b.daily.limit) * 100).toFixed(1)) : 0,
        resetAt: b.daily.resetAt
      },
      weekly: {
        limit: b.weekly.limit,
        used: b.weekly.used,
        remaining: Math.max(0, b.weekly.limit - b.weekly.used),
        percent: b.weekly.limit > 0 ? Number(((b.weekly.used / b.weekly.limit) * 100).toFixed(1)) : 0,
        resetAt: b.weekly.resetAt
      },
      monthly: {
        limit: b.monthly.limit,
        used: b.monthly.used,
        remaining: Math.max(0, b.monthly.limit - b.monthly.used),
        percent: b.monthly.limit > 0 ? Number(((b.monthly.used / b.monthly.limit) * 100).toFixed(1)) : 0,
        resetAt: b.monthly.resetAt
      }
    };
  }

  return result;
}

// PHASE 3: Check if budget allows request (for auto-downgrade)
export function shouldDowngradeModel(provider) {
  if (!quotaState.budgets.autoDowngrade) return false;
  const b = quotaState.budgets.providers[provider];
  if (!b || b.daily.limit === 0) return false;
  const percent = b.daily.limit > 0 ? b.daily.used / b.daily.limit : 0;
  return percent >= quotaState.budgets.downgradeThreshold;
}

// PHASE 3: Set global daily budget
export function setGlobalDailyBudget(limit) {
  quotaState.budgets.globalDailyLimit = Math.max(0, Number(limit) || 0);
  if (quotaState.budgets.globalDailyLimit > 0 && !quotaState.budgets.globalDailyResetAt) {
    quotaState.budgets.globalDailyResetAt = new Date(new Date().setHours(24, 0, 0, 0)).getTime();
  }
  return quotaState.budgets.globalDailyLimit;
}

// PHASE 3: Get budget alerts
export function getBudgetAlerts() {
  if (!quotaState.budgets) {
    quotaState.budgets = { providers: {}, globalDailyLimit: 0, globalDailyUsed: 0, globalDailyResetAt: 0, alertThresholds: [0.5, 0.8, 0.95], autoDowngrade: true, downgradeThreshold: 0.9 };
  }
  const alerts = [];
  const status = getBudgetStatus();

  // Global budget alerts
  if (status.global.dailyLimit > 0) {
    for (const threshold of quotaState.budgets.alertThresholds) {
      if (status.global.dailyPercent / 100 >= threshold) {
        alerts.push({
          type: 'budget_alert',
          scope: 'global',
          severity: threshold >= 0.95 ? 'critical' : (threshold >= 0.8 ? 'warning' : 'info'),
          message: `Global daily budget at ${status.global.dailyPercent}% (${status.global.dailyUsed}/${status.global.dailyLimit})`,
          threshold
        });
        break; // Only highest threshold
      }
    }
  }

  // Per-provider budget alerts
  for (const [prov, data] of Object.entries(status.providers)) {
    if (data.daily.limit > 0) {
      for (const threshold of quotaState.budgets.alertThresholds) {
        if (data.daily.percent / 100 >= threshold) {
          alerts.push({
            type: 'budget_alert',
            scope: prov,
            severity: threshold >= 0.95 ? 'critical' : (threshold >= 0.8 ? 'warning' : 'info'),
            message: `Provider ${prov} daily budget at ${data.daily.percent}% (${data.daily.used}/${data.daily.limit})`,
            threshold
          });
          break;
        }
      }
    }
  }

  return alerts;
}

export function isWorkersAISoftCapped() {
  ensureCurrentDay();
  return quotaConfig.enabled && quotaState.workersAiNeuronsToday >= quotaConfig.workersAiSoftCapNeurons;
}

export function markWorkersAIExhausted() {
  ensureCurrentDay();
  quotaState.workersAiNeuronsToday = Math.max(
    quotaState.workersAiNeuronsToday,
    quotaConfig.workersAiSoftCapNeurons || 8500
  );
}

export function recordQuotaUsage(env, ctx, { provider, slotIndex, headers, usage, model }) {
  ensureCurrentDay();

  // PHASE 1: Record hourly usage for prediction
  recordHourlyUsage(provider, slotIndex);

  // PHASE 2: Record analytics (will be updated with ok/latency by caller via recordAnalytics)
  // Note: recordAnalytics is called separately by router with full context

  const rec = getSlotRecord(provider, slotIndex);
  rec.reqToday += 1;
  rec.reqMin += 1;
  const tok = (usage?.total_tokens) || ((usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0)) || 0;
  rec.tokensToday += tok;

  if (provider === 'workers_ai' || provider === 'workers_ai_image' || provider === 'workers_ai_embed' || provider === 'workers_ai_tts' || provider === 'workers_ai_audio') {
    const estNeurons = provider === 'workers_ai_image' ? 25 : (provider === 'workers_ai_embed' ? 2 : Math.max(5, Math.ceil((tok || 300) / 80)));
    quotaState.workersAiNeuronsToday += estNeurons;
  }

  if (headers && typeof headers.get === 'function') {
    const remReq = headers.get('x-ratelimit-remaining-requests');
    const remTok = headers.get('x-ratelimit-remaining-tokens');
    const resetReq = headers.get('x-ratelimit-reset-requests');
    if (remReq !== null && Number.isFinite(Number(remReq))) {
      rec.remainingReq = Number(remReq);
      if (rec.remainingReq <= 2) {
        const waitMs = resetReq && /(\d+)/.test(resetReq) ? Math.min(Number(resetReq.match(/(\d+)/)[1]) * 1000, 90_000) : 30_000;
        rec.restUntil = Date.now() + waitMs;
      }
    }
    if (remTok !== null && Number.isFinite(Number(remTok))) {
      rec.remainingTok = Number(remTok);
      if (rec.remainingTok <= 1500) {
        rec.restUntil = Math.max(rec.restUntil, Date.now() + 30_000);
      }
    }
  }

  if (env?.GATEWAY_KV && Date.now() - lastQuotaFlushAt > KV_FLUSH_MS) {
    lastQuotaFlushAt = Date.now();
    // PHASE 9: coalesced write — duplicate state no longer costs a KV write.
    kvWriteMaybe(env, 'quota:v1', quotaState);
    if (ctx?.waitUntil) ctx.waitUntil(Promise.resolve());
  }
}

export function applyQuotaSaver(payload, group, intent, groupDefaultMax = 4096) {
  let working = payload;
  let savedTokens = 0;
  let clampedMaxTokens = false;
  let compacted = false;

  // 0. Output budget floor
  const rawMax = working.max_tokens ?? working.max_completion_tokens;
  const reqMax = rawMax !== undefined ? Number(rawMax) : 0;
  const needsToolFloor = Boolean(intent?.hasTools) || ((group === 'agent' || group === 'coding') && (intent?.estimatedTokens || 0) > 1000);
  if (!reqMax || !Number.isFinite(reqMax)) {
    const defaultMax = needsToolFloor ? Math.max(groupDefaultMax || 8192, 4096) : (groupDefaultMax || 4096);
    working = { ...working, max_tokens: defaultMax };
  } else if (needsToolFloor && reqMax < 4096) {
    working = { ...working, max_tokens: 4096 };
    if (working.max_completion_tokens !== undefined && Number(working.max_completion_tokens) < 4096) {
      delete working.max_completion_tokens;
    }
  }

  if (!quotaConfig.enabled) {
    return { payload: working, savedTokens: 0, clampedMaxTokens: false, compacted: false };
  }

  // 1. Smart max_tokens clamp
  if (quotaConfig.clampMaxTokens && working.max_tokens) {
    const curMax = Number(working.max_tokens);
    let cap = curMax;
    if (group === 'text' && !intent?.hasTools && curMax > 2048) cap = 2048;
    else if (group === 'assistant' && !intent?.hasTools && curMax > 4096) cap = 4096;
    else if (group === 'coding' && intent?.isLightweight && !intent?.hasTools && curMax > 2048) cap = 2048;
    else if (curMax > 8192 && !intent?.hasTools) cap = 8192;

    if (cap < curMax) {
      working = { ...working, max_tokens: cap };
      clampedMaxTokens = true;
    }
  }

  // 2. Compact stale middle tool outputs
  if (quotaConfig.compactHistory && intent?.estimatedTokens > quotaConfig.compactTriggerTokens && Array.isArray(working.messages)) {
    const msgs = working.messages;
    const keepTail = 6;
    const cutoff = Math.max(1, msgs.length - keepTail);
    let charsSaved = 0;
    const nextMsgs = msgs.map((m, idx) => {
      if (idx > 0 && idx < cutoff && m.role === 'tool' && typeof m.content === 'string' && m.content.length > 1800) {
        const compactedStr = `${m.content.slice(0, 600)}\n...[quota-saver compacted ${m.content.length - 900} chars from older tool turn]...\n${m.content.slice(-300)}`;
        charsSaved += m.content.length - compactedStr.length;
        return { ...m, content: compactedStr };
      }
      return m;
    });
    if (charsSaved > 0) {
      compacted = true;
      savedTokens = Math.ceil(charsSaved / 3.8);
      quotaState.savedTokensEst += savedTokens;
      quotaState.compactedRequests += 1;
      working = { ...working, messages: nextMsgs };
    }
  }

  // 2b. Deep compaction for very large agent transcripts. Hour-long coding
  // sessions can reach 80k+ tokens; shipping that whole payload to every
  // candidate provider blows TTFB budgets and TPM rate limits, which the
  // client then sees as "no answer". Trim oversized middle turns (keeping the
  // leading system prompt and the recent tail verbatim) when the transcript is
  // far beyond the compact trigger.
  const DEEP_COMPACT_TOKENS = 30000;
  if (quotaConfig.compactHistory && intent?.estimatedTokens > DEEP_COMPACT_TOKENS && Array.isArray(working.messages)) {
    const msgs = working.messages;
    const keepTail = 8;
    const cutoff = Math.max(1, msgs.length - keepTail);
    let deepSaved = 0;
    const deepNext = msgs.map((m, idx) => {
      if (idx >= cutoff) return m;
      if (idx === 0 && m.role === 'system') return m;
      if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 1200) {
        const c = `${m.content.slice(0, 300)}\n...[quota-saver deep-compacted ${m.content.length - 500} chars]...\n${m.content.slice(-200)}`;
        deepSaved += m.content.length - c.length;
        return { ...m, content: c };
      }
      if ((m.role === 'user' || m.role === 'assistant') && !Array.isArray(m.tool_calls)) {
        const text = typeof m.content === 'string'
          ? m.content
          : (Array.isArray(m.content) ? m.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : '');
        if (text.length > 4000) {
          const c = `${text.slice(0, 1500)}\n...[quota-saver deep-compacted ${text.length - 1900} chars]...\n${text.slice(-400)}`;
          deepSaved += text.length - c.length;
          return { ...m, content: c };
        }
      }
      return m;
    });
    if (deepSaved > 0) {
      compacted = true;
      const deepTokens = Math.ceil(deepSaved / 3.8);
      savedTokens += deepTokens;
      quotaState.savedTokensEst += deepTokens;
      quotaState.compactedRequests += 1;
      working = { ...working, messages: deepNext };
    }
  }

  // 2c. Few-but-huge transcripts: a short message list where one or two turns
  // carry tens of thousands of tokens (pasted files, long tool dumps). The
  // tail-preserving pass above keeps every message verbatim in that shape, so
  // trim oversized non-system turns directly when the whole request is far
  // beyond any provider's sane TTFB budget.
  const HUGE_FEW_MSGS_TOKENS = 60000;
  if (
    quotaConfig.compactHistory
    && intent?.estimatedTokens > HUGE_FEW_MSGS_TOKENS
    && Array.isArray(working.messages)
    && working.messages.length <= 10
  ) {
    let hugeSaved = 0;
    const hugeNext = working.messages.map((m, idx) => {
      if (idx === 0 && m.role === 'system') return m;
      if (Array.isArray(m.tool_calls)) return m;
      const text = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : '');
      if (text.length > 6000) {
        const c = `${text.slice(0, 3000)}\n...[quota-saver trimmed ${text.length - 3600} chars from oversized turn]...\n${text.slice(-600)}`;
        hugeSaved += text.length - c.length;
        return { ...m, content: c };
      }
      return m;
    });
    if (hugeSaved > 0) {
      compacted = true;
      const hugeTokens = Math.ceil(hugeSaved / 3.8);
      savedTokens += hugeTokens;
      quotaState.savedTokensEst += hugeTokens;
      quotaState.compactedRequests += 1;
      working = { ...working, messages: hugeNext };
    }
  }

  // 2d. Emergency sliding-window trim for 95k+ token sessions so huge chats still fit free-tier windows
  const EMERGENCY_SLIDING_TOKENS = 95000;
  if (quotaConfig.compactHistory && intent?.estimatedTokens > EMERGENCY_SLIDING_TOKENS && Array.isArray(working.messages) && working.messages.length > 14) {
    const msgs = working.messages;
    const head = msgs.slice(0, 2);
    let tailStart = Math.max(2, msgs.length - 10);
    // Avoid slicing in the middle of an assistant tool_calls -> tool result sequence
    while (tailStart > 2 && msgs[tailStart]?.role === 'tool') tailStart--;
    const dropped = tailStart - 2;
    if (dropped > 0) {
      const droppedChars = msgs.slice(2, tailStart).reduce((acc, m) => acc + JSON.stringify(m).length, 0);
      const marker = {
        role: 'system',
        content: `[Gateway emergency context trim: omitted ${dropped} stale middle turns (~${Math.ceil(droppedChars / 3.8)} tokens) to stay within model context limits]`
      };
      compacted = true;
      const winTokens = Math.ceil(droppedChars / 3.8);
      savedTokens += winTokens;
      quotaState.savedTokensEst += winTokens;
      quotaState.compactedRequests += 1;
      working = { ...working, messages: [...head, marker, ...msgs.slice(tailStart)] };
    }
  }

  return { payload: working, savedTokens, clampedMaxTokens, compacted };
}

// Rough token estimate for a whole chat payload. Deliberately cheap: the point
// is to catch "this will never fit" requests before they reach a provider, not
// to bill tokens accurately.
export function estimatePayloadTokens(payload) {
  if (!payload) return 0;
  let chars = 0;
  try {
    chars = JSON.stringify({
      messages: payload.messages || [],
      tools: payload.tools || null,
      system: payload.system || null
    }).length;
  } catch {
    return 0;
  }
  return Math.ceil(chars / 3.8);
}

// Hard context fit. applyQuotaSaver() only compacts once a request crosses
// fixed thresholds, which assumes every provider has a large window. Pinned
// small-window models still reject those payloads, the router fails over, and
// the client sees either a wrong model or a dead socket. This trims the
// transcript until it actually fits the candidate's context window.
export function fitPayloadToContext(payload, maxContextTokens, opts = {}) {
  // Note: 1-2 message payloads must NOT early-return. pi-ai compaction sends
  // [system, one giant transcript user message]; skipping the fit there
  // shipped the raw transcript to every provider, all of which rejected it
  // on context length, so compaction could never succeed. The turn-dropping
  // loop below no-ops for tiny lists and the shrink pass trims the blob.
  if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) return payload;
  const maxCtx = Number(maxContextTokens);
  if (!Number.isFinite(maxCtx) || maxCtx <= 0) return payload;

  const targetRatio = Number(opts.targetRatio) > 0 ? Number(opts.targetRatio) : 0.8;
  const budget = Math.max(1500, Math.floor(maxCtx * targetRatio));
  if (estimatePayloadTokens(payload) <= budget) return payload;

  const keepTailStart = Number(opts.keepTail) > 0 ? Math.floor(Number(opts.keepTail)) : 8;
  const headLen = payload.messages[0]?.role === 'system' ? 1 : 0;
  let tailLen = Math.min(keepTailStart, Math.max(1, payload.messages.length - headLen - 1));
  let working = payload.messages.slice();
  let dropped = 0;
  let droppedChars = 0;

  for (let pass = 0; pass < 6; pass++) {
    let tailStart = Math.max(headLen, working.length - tailLen);
    // Never start the kept tail on a tool result: a tool message without its
    // parent assistant tool_calls is rejected by most providers.
    while (tailStart > headLen && working[tailStart]?.role === 'tool') tailStart--;
    const middle = working.slice(headLen, tailStart);

    if (!middle.length) {
      if (tailLen > 2) {
        tailLen--;
        continue;
      }
      break;
    }

    const cut = Math.max(1, Math.ceil(middle.length / 2));
    const removed = middle.slice(0, cut);
    dropped += removed.length;
    droppedChars += removed.reduce((acc, m) => {
      try { return acc + JSON.stringify(m).length; } catch { return acc; }
    }, 0);

    const marker = {
      role: 'system',
      content: `[Gateway context fit: omitted ${dropped} earlier turns (~${Math.ceil(droppedChars / 3.8)} tokens) so this request fits the model context window]`
    };
    working = [...working.slice(0, headLen), marker, ...working.slice(tailStart)];

    const candidate = { ...payload, messages: working };
    if (estimatePayloadTokens(candidate) <= budget) {
      return { ...candidate, _contextFitted: true, _contextDroppedTurns: dropped };
    }
  }

  // Still over budget (a few enormous turns): shrink the largest messages.
  let candidate = { ...payload, messages: working };
  let est = estimatePayloadTokens(candidate);
  if (est > budget) {
    const ratio = Math.max(0.05, budget / est);
    const shrunk = working.map((m, idx) => {
      if (idx === 0 && m.role === 'system') return m;
      if (Array.isArray(m.tool_calls)) return m;
      const text = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content.map(p => (typeof p === 'string' ? p : p?.text || '')).join('') : '');
      if (text.length < 2000) return m;
      const keep = Math.max(1200, Math.floor(text.length * ratio));
      if (keep >= text.length) return m;
      // Keep head AND tail: for compaction transcripts the instruction and
      // the most recent turns live at the end of the blob.
      const headKeep = Math.ceil(keep * 0.5);
      const tailKeep = keep - headKeep;
      return { ...m, content: `${text.slice(0, headKeep)}\n...[gateway context fit truncated ${text.length - keep} chars]...\n${text.slice(-tailKeep)}` };
    });
    const shrunkPayload = { ...candidate, messages: shrunk };
    if (estimatePayloadTokens(shrunkPayload) < est) candidate = shrunkPayload;
  }

  return { ...candidate, _contextFitted: dropped > 0, _contextDroppedTurns: dropped };
}

export function getQuotaSnapshot() {
  ensureCurrentDay();
  const byProvider = {};
  for (const [slotKey, rec] of Object.entries(quotaState.providers)) {
    const prov = slotKey.split('#')[0];
    if (!byProvider[prov]) {
      byProvider[prov] = { reqToday: 0, tokensToday: 0, restingSlots: 0, slots: {} };
    }
    byProvider[prov].reqToday += rec.reqToday;
    byProvider[prov].tokensToday += rec.tokensToday;
    if (rec.restUntil && Date.now() < rec.restUntil) byProvider[prov].restingSlots += 1;
    byProvider[prov].slots[slotKey] = {
      reqToday: rec.reqToday,
      tokensToday: rec.tokensToday,
      reqMin: rec.reqMin,
      remainingReq: rec.remainingReq,
      remainingTok: rec.remainingTok,
      restingSec: rec.restUntil > Date.now() ? Math.ceil((rec.restUntil - Date.now()) / 1000) : 0,
      // PHASE 1: RPM limit info
      rpmLimit: quotaConfig.keyRpmLimits?.[prov]?.[Number(slotKey.split('#')[1])] ?? null,
      rpmRemaining: quotaConfig.keyRpmLimits?.[prov]?.[Number(slotKey.split('#')[1])]
        ? Math.max(0, quotaConfig.keyRpmLimits[prov][Number(slotKey.split('#')[1])] - rec.reqMin)
        : null
    };
  }

  // PHASE 1: Add exhaustion predictions to snapshot
  const predictions = getPredictedExhaustions();

  return {
    day: quotaState.day,
    config: quotaConfig,
    workersAiNeuronsToday: quotaState.workersAiNeuronsToday,
    workersAiSoftCap: quotaConfig.workersAiSoftCapNeurons,
    workersAiReserveActive: isWorkersAISoftCapped(),
    savedTokensEst: quotaState.savedTokensEst,
    compactedRequests: quotaState.compactedRequests,
    byProvider,
    // PHASE 1
    predictedExhaustions: predictions,
    predictExhaustionEnabled: quotaConfig.predictExhaustionEnabled
  };
}

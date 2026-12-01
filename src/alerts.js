/**
 * KV-backed Webhook & Telegram alerting with per-event deduplication cooldown.
 */

let alertsConfig = {
  webhookUrl: '',
  telegramBotToken: '',
  telegramChatId: '',
  enabled: false
};
let alertsLoadedAt = 0;
const alertCooldowns = new Map(); // eventKey -> untilMs

export async function hydrateAlertsFromKV(env) {
  if (!env?.GATEWAY_KV) return;
  if (Date.now() - alertsLoadedAt < 60_000) return;
  try {
    const raw = await env.GATEWAY_KV.get('alerts:v1', 'json');
    if (raw && typeof raw === 'object') {
      alertsConfig = { ...alertsConfig, ...raw };
    }
    alertsLoadedAt = Date.now();
  } catch {}
}

export function getAlertsConfigSnapshot() {
  return {
    enabled: Boolean(alertsConfig.enabled),
    hasWebhookUrl: Boolean(alertsConfig.webhookUrl),
    webhookPreview: alertsConfig.webhookUrl ? `${alertsConfig.webhookUrl.slice(0, 28)}...` : '',
    hasTelegram: Boolean(alertsConfig.telegramBotToken && alertsConfig.telegramChatId),
    telegramChatId: alertsConfig.telegramChatId || ''
  };
}

export async function saveAlertsConfig(env, next) {
  alertsConfig = {
    webhookUrl: String(next?.webhookUrl ?? alertsConfig.webhookUrl ?? '').trim(),
    telegramBotToken: String(next?.telegramBotToken ?? alertsConfig.telegramBotToken ?? '').trim(),
    telegramChatId: String(next?.telegramChatId ?? alertsConfig.telegramChatId ?? '').trim(),
    enabled: Boolean(next?.enabled ?? (next?.webhookUrl || (next?.telegramBotToken && next?.telegramChatId)))
  };
  if (env?.GATEWAY_KV) {
    await env.GATEWAY_KV.put('alerts:v1', JSON.stringify(alertsConfig));
    alertsLoadedAt = Date.now();
  }
  return getAlertsConfigSnapshot();
}

export async function sendAlertNow(title, details = {}) {
  const results = [];
  const textMsg = `[Unified AI Gateway] ${title}\n${typeof details === 'string' ? details : JSON.stringify(details)}`;

  if (alertsConfig.webhookUrl) {
    try {
      const r = await fetch(alertsConfig.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: textMsg, // Discord compat
          text: textMsg,    // Slack compat
          title,
          details,
          timestamp: new Date().toISOString()
        })
      });
      results.push({ target: 'webhook', ok: r.ok, status: r.status });
    } catch (e) {
      results.push({ target: 'webhook', ok: false, error: e.message });
    }
  }

  if (alertsConfig.telegramBotToken && alertsConfig.telegramChatId) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${encodeURIComponent(alertsConfig.telegramBotToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: alertsConfig.telegramChatId,
          text: textMsg.slice(0, 4000)
        })
      });
      results.push({ target: 'telegram', ok: r.ok, status: r.status });
    } catch (e) {
      results.push({ target: 'telegram', ok: false, error: e.message });
    }
  }

  return results;
}

// PHASE 2: Send quota exhaustion alert
export async function sendQuotaExhaustionAlert(provider, slotIndex, prediction) {
  const severity = prediction.predictedExhaustionMinutes <= 5 ? '🚨 CRITICAL' : '⚠️ WARNING';
  const title = `${severity}: Quota Exhaustion Predicted`;
  const details = {
    provider,
    slot: slotIndex,
    rpmLimit: prediction.rpmLimit,
    usedThisMinute: prediction.usedThisMinute,
    avgRpm: prediction.avgRpm,
    predictedExhaustionMinutes: prediction.predictedExhaustionMinutes,
    confidence: prediction.confidence
  };
  const textMsg = `[Unified AI Gateway] ${title}\n${JSON.stringify(details, null, 2)}`;

  // Send via Telegram if configured
  if (alertsConfig.telegramBotToken && alertsConfig.telegramChatId) {
    try {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(alertsConfig.telegramBotToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: alertsConfig.telegramChatId,
          text: textMsg.slice(0, 4000),
          parse_mode: 'HTML'
        })
      });
    } catch {}
  }

  // Send via webhook if configured
  if (alertsConfig.webhookUrl) {
    try {
      await fetch(alertsConfig.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: textMsg, title, details, timestamp: new Date().toISOString() })
      });
    } catch {}
  }
}

// PHASE 2: Send provider health degradation alert
export async function sendProviderHealthAlert(provider, healthData) {
  const title = `⚠️ Provider Degradation: ${provider}`;
  const textMsg = `[Unified AI Gateway] ${title}\nError rate: ${healthData.errorRate}% (${healthData.todayErrors}/${healthData.todayReqs} requests failed)\nAvg latency: ${healthData.avgLatency}ms`;

  if (alertsConfig.telegramBotToken && alertsConfig.telegramChatId) {
    try {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(alertsConfig.telegramBotToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: alertsConfig.telegramChatId,
          text: textMsg.slice(0, 4000)
        })
      });
    } catch {}
  }

  if (alertsConfig.webhookUrl) {
    try {
      await fetch(alertsConfig.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: textMsg, title, details: healthData, timestamp: new Date().toISOString() })
      });
    } catch {}
  }
}

export function emitAlert(ctx, eventKey, title, details = {}, dedupeMs = 6 * 60 * 60 * 1000) {
  if (!alertsConfig.enabled) return;
  if (!alertsConfig.webhookUrl && !(alertsConfig.telegramBotToken && alertsConfig.telegramChatId)) return;

  const until = alertCooldowns.get(eventKey) || 0;
  if (Date.now() < until) return;
  alertCooldowns.set(eventKey, Date.now() + dedupeMs);

  const p = sendAlertNow(title, details).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

> **The Sentient Project** — an AI gateway that knows its own state: it tracks
> quota per key, predicts exhaustion before it happens, adapts model choice from
> measured latency, detects anomalies, and alerts. Not a proxy — a nervous system.

# The Sentient Project

### A self-aware, 100% free-tier AI gateway for Cloudflare Workers

A production-grade, **100% free-tier** AI gateway for Cloudflare Workers. One OpenAI-compatible endpoint smart-routes across 20+ free providers, with per-key rate limits, budget caps, usage analytics, semantic caching, anomaly detection, A/B testing, and a frontier-model fallback via Puter.js.

**No paid API keys required.** Groq, Gemini, OpenRouter, NVIDIA NIM, Mistral, GitHub Models, Cohere, Workers AI, Pollinations, and more — all free tiers, load-balanced.

---

## Features

### Routing
- **Smart auto-router** — classifies each request (chat / coding / agent / fast-text / vision / pics / video) and picks the best free model
- **Graceful failover** — 12 candidates per group, per-key cooldowns, recovery for context-length and rate-limit errors
- **Session pinning** — sticky sessions keep a conversation on one model until it degrades
- **Parallel race mode** — fire 2 providers at once, take the fastest answer
- **Adaptive performance sorting** — EWMA latency + success rate reorders candidates at runtime
- **Streaming** — SSE for every provider, with a normalizer that repairs malformed upstream chunks

### Quota & Budget
- **Per-key RPM limits** — set an individual requests-per-minute cap on each key slot
- **Predictive exhaustion** — hourly usage buckets forecast when a key will hit its cap, minutes ahead
- **Budget management** — daily/weekly/monthly budgets per provider + global, with alerts at 50 / 80 / 95 %
- **Auto-downgrade** — past 90 % of budget, routing prefers fast/cheap models
- **Quota saver** — compacts stale tool history, clamps oversized `max_tokens`, protects Workers AI neuron headroom

### Observability
- **Usage analytics** — per-provider reqs / tokens / errors, hourly and daily
- **Latency percentiles** — avg, p50, p95, p99 per provider
- **Provider health** — active / degraded / idle per provider, with live key counts
- **Security** — audit log of admin actions, anomaly detection (request spikes, error-rate spikes, IP floods)
- **Alerts** — Telegram + webhook for key errors, quota exhaustion, budget thresholds, provider degradation
- **Dashboard** — full control panel served at `/dashboard`

### Performance
- **Semantic cache** — normalizes prompts (case, whitespace) and caches deterministic responses, 5-min TTL
- **Edge cache** — exact-match cache for `temperature: 0` requests
- **Cache warming** — pre-generate common responses off-peak

### Experimentation
- **A/B testing** — weighted variants per group, live results, automatic winner selection
- **Model leaderboard** — EWMA-ranked model performance

### Frontier models (free)
- **Puter.js provider** — one free account unlocks 957 models: GPT-6, Claude Opus/Sonnet 5, Gemini 4, Grok, DeepSeek V4, Kimi K3.1, GLM 5.3, Qwen 3.8
- Public catalogue is auto-discovered every sync, so newly released models appear without code changes

---

## Quick start

```bash
git clone https://github.com/kashyap-digital/sentient-gateway.git
cd sentient-gateway
cp .env.example .env       # fill in your keys
npm install
```

### 1. Get the free-tier keys

| Provider | Free tier | Where |
|---|---|---|
| Groq | Generous, very fast | https://console.groq.com/keys |
| Google Gemini | Free tier | https://aistudio.google.com/apikey |
| OpenRouter | `:free` models only | https://openrouter.ai/keys |
| NVIDIA NIM | Free credits | https://build.nvidia.com |
| Mistral | Free tier | https://console.mistral.ai/api-keys |
| GitHub Models | Free with a PAT | https://github.com/settings/tokens |
| Cohere | Free trial keys | https://dashboard.cohere.com/api-keys |
| Cloudflare Workers AI | Free neurons | Bound in the dashboard |

Keys go in `.env` as comma-separated lists — the gateway round-robins across them:

```bash
GROQ_KEYS=gsk_aaa,gsk_bbb,gsk_ccc
NVIDIA_KEYS=nvapi-xxx,nvapi-yyy
```

### 2. Add Puter.js (frontier models, optional)

```bash
node scripts/puter-auth.mjs      # serves http://localhost:8788
```

Open that URL, sign in with a **free** Puter account, and the token is captured. Add it at runtime:

```bash
curl -X POST https://<your-gateway>/v1/admin/keys \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"provider":"puter","keys":["<token>"]}'
```

### 3. Deploy to Cloudflare

```bash
# bundles src/*.js, PUTs the worker, re-backs-up everything to KV
CF_ACCOUNT_ID=... CF_EMAIL=... CF_GLOBAL_API_KEY=... node scripts/deploy-and-backup.mjs
```

The script sets `compatibility_date` and the `streams_enable_constructors` flag for you — **streaming breaks without them**.

Bindings to add in the dashboard (Workers & Pages → your worker → Settings → Variables):

| Name | Type |
|---|---|
| `GATEWAY_KV` | KV Namespace (create one named `ai-gateway-state`) |
| `AI` | Workers AI |
| `<PROVIDER>_KEYS` | Secret text (e.g. `GROQ_KEYS`) |

---

## Using it

OpenAI-compatible — point any client at it:

```bash
curl https://<your-gateway>/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role":"user","content":"hi"}]
  }'
```

| Model value | Behaviour |
|---|---|
| `auto` | Smart router — picks the group from the request |
| `assistant` / `agent` / `coding` / `text` | Force a group |
| `groq:openai/gpt-oss-120b` | Direct provider:model |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | provider/model shorthand |
| `puter:gpt-6-luna` | Any Puter model |
| `race/coding` | Parallel race, fastest wins |
| `skill:<id>` | A saved cloud skill |

**Anthropic-compatible** (`/v1/messages`) and **MCP** (`/mcp`) endpoints are included — Claude Code and MCP clients work out of the box.

---

## API

### Inference
```
POST /v1/chat/completions          OpenAI chat
POST /v1/messages                  Anthropic messages
POST /v1/group/:group/chat/completions
POST /v1/group/:group/messages
POST /v1/embeddings
POST /v1/audio/transcriptions
POST /v1/audio/speech
POST /v1/images/generations
POST /v1/structured                JSON-schema-enforced output
POST /v1/vision/ocr
POST /v1/agent/run                 Autonomous tool-use loop
POST /mcp                          Model Context Protocol
GET  /v1/models                    List every reachable model
GET  /v1/groups                    Groups + aliases
GET  /v1/status                    Live health snapshot
GET  /v1/skills                    Cloud skills
```

### Admin — quota & budgets
```
GET/POST /v1/admin/quota            RPM limits, exhaustion config
GET/POST /v1/admin/budgets          Provider budgets, auto-downgrade
GET     /v1/admin/budgets/alerts    Budget threshold alerts
```

### Admin — observability
```
GET /v1/admin/analytics             Per-provider usage (?provider=nvidia)
GET /v1/admin/analytics/health      Provider health report
GET /v1/admin/analytics/alerts      Alert history
GET /v1/admin/analytics/history     30-day history (?days=7)
POST /v1/admin/analytics/check-alerts
GET /v1/admin/security/audit        Admin action audit log
GET /v1/admin/security/anomalies    Anomaly report
GET /v1/admin/cache                 Cache stats
POST /v1/admin/cache/warm           Warm the cache
GET/POST /v1/admin/ab-tests         A/B test management
GET/POST /v1/admin/ab-tests/:id     Results / stop
```

### Admin — keys & config
```
GET/POST /v1/admin/keys             Provider keys in KV (runtime, no redeploy)
GET/POST /v1/admin/tokens           Scoped virtual tokens
GET/POST /v1/admin/alerts           Telegram / webhook alerts
GET/POST /v1/admin/mcps             Remote MCP servers
GET/POST /v1/skills                 Cloud skills
POST /v1/sync                       Force a catalog re-sync
```

### Backup (survive a wiped machine)
```
GET /v1/admin/backup                Manifest of everything stored in Cloudflare
GET /v1/admin/backup/src/<file>     Download a source file
GET /v1/admin/backup/worker         Download the deployable bundle
GET /v1/admin/backup/credentials    Cloudflare credentials (admin only)
GET /v1/admin/backup/providers      Provider key vault (admin only)
GET /v1/admin/backup/restore-script Self-contained restorer
```

---

## Architecture

```
src/
  worker.js        entry point, routing table, admin API, backup + restore-script generator
  config.js        groups, aliases, provider metadata, context limits
  router.js        auto-classification, candidate resolution, failover loop, A/B hooks
  providers.js     per-protocol upstream calls + Puter.js driver-call + SSE normalizers
  state.js         key health, cooldowns, session pins, telemetry, security, A/B tests
  quota.js         RPM limits, exhaustion prediction, analytics, budgets
  sync.js          free-model catalogue discovery (incl. Puter's public catalogue)
  alerts.js        Telegram / webhook dispatch with dedupe cooldowns
  guardrails.js    secret scrubbing + tool-loop detection
  anthropic.js     Anthropic ⇄ OpenAI translator
  structured.js    JSON-schema-enforced generation with one repair pass
  agent.js         autonomous tool-use loop
  skills.js        cloud skills registry + remote MCP hub
  mcp.js           MCP protocol handler
  dashboard.js     control panel UI
scripts/
  deploy-and-backup.mjs   bundle → deploy → back up to KV
  backup-to-cloudflare.mjs upload the source tree to KV
  puter-auth.mjs          capture a Puter token via browser sign-in
  nove-pipeline.mjs       multi-step chapter generation pipeline
  prepare-github.mjs      build a secret-free copy for publishing
  test-gateway.mjs        full smoke + QA suite
```

---

## Security notes

- **Never commit `.secrets.local.json` or `.env`** — `.gitignore` covers both, and `scripts/prepare-github.mjs` hard-fails on anything resembling a key, token, account ID, email, or chat ID.
- The gateway **scrubs outbound secrets** — anything matching a GitHub / AWS / Google / Groq / OpenAI / Anthropic / PEM pattern is redacted before it reaches an upstream provider.
- `POST /v1/admin/keys` lets you rotate provider keys **at runtime** with no redeploy.
- Virtual tokens (`/v1/admin/tokens`) give clients scoped, rate-limited keys instead of your master token.

---

## License

MIT

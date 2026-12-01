> **The Sentient Project** — an AI gateway that knows its own state: it tracks quota per key, predicts exhaustion before it happens, adapts model choice from measured latency, detects anomalies, and alerts. Not a proxy — a nervous system.

# The Sentient Project

### A self-aware, 100% free-tier AI gateway for Cloudflare Workers

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform: Cloudflare Workers](https://img.shields.io/badge/Platform-Cloudflare%20Workers-orange)](https://workers.cloudflare.com)
[![Free Tier](https://img.shields.io/badge/Cost-100%25%20free-green)](https://github.com/kashyap-digital/sentient-gateway)
[![Deployed](https://img.shields.io/badge/Live-Gateway-blue)](https://ai-gateway.shashikantkashyap900.workers.dev)
[![Website](https://img.shields.io/badge/Website-thesentientproject.github.io-purple)](https://thesentientproject.github.io/)
[![PRs Welcome](https://img.shields.io/badge/PRs-Welcome-brightgreen)](CONTRIBUTING.md)
[![Open Issues](https://img.shields.io/github/issues/kashyap-digital/sentient-gateway)](https://github.com/kashyap-digital/sentient-gateway/issues)

## What makes this "sentient"?

Most AI gateways are dumb proxies: they forward requests, they don't know what they've used, and they break the moment a key runs out of quota.

**The Sentient Project is aware of itself:**

| Capability | What it does |
|------------|--------------|
| **Per-key RPM limits** | Every individual key tracks its own requests-per-minute |
| **Predictive exhaustion** | Forecasts when each key will run dry — minutes before it happens |
| **Adaptive routing** | Learns provider latency & success rate, routes to the fastest free path |
| **Anomaly detection** | Flags request spikes, error bursts, and IP floods in real time |
| **Budget management** | Hard caps per key/provider; auto-downgrades models when budget nears |
| **Semantic caching** | Caches equivalent prompts so repeated questions cost nothing |
| **A/B testing** | Route traffic to model variants and measure which wins |
| **Puter.js fallback** | Frontier models (gpt-6-luna, claude-opus-5-5, grok-4.3…) when free providers exhaust |
| **KV persistence** | All state lives on Cloudflare KV — survives phone wipes, redeploys, crashes |
| **Backup/restore** | Self-contained endpoint rebuilds the entire gateway from KV |

## Architecture

```
┌─────────────┐     ┌─────────────────────────────────────────┐
│   Client    │────▶│  Cloudflare Worker (The Sentient Project)│
└─────────────┘     │  • Smart router                         │
                    │  • Per-key quota tracker                │
                    │  • Predictive exhaustion engine         │
                    │  • Anomaly detector                     │
                    │  • Semantic cache                       │
                    │  • A/B test selector                    │
                    └──────────────┬──────────────────────────┘
                                   │ routes to
                    ┌──────────────┼──────────────┬───────────┐
                    ▼              ▼              ▼           ▼
              ┌─────────┐    ┌──────────┐  ┌──────────┐ ┌─────────┐
              │  NVIDIA │    │   Groq   │  │  Together│ │  Puter  │
              │  (free) │    │  (free)  │  │  (free)  │ │ frontier│
              └─────────┘    └──────────┘  └──────────┘ └─────────┘
                    │
                    └──────────────────────▶ Cloudflare KV (state + backup)
```

## Supported providers (20+, all free tier)

**Chat / completion:** NVIDIA Nemotron, Groq Llama, Together AI, Cerebras, DeepInfra, Fireworks, OpenRouter, Hyperbolic, Perplexity, Mistral AI, OpenAI-compatible endpoints, Anthropic-compatible endpoints

**Frontier fallback (Puter.js):** gpt-6-luna, claude-opus-5-5, grok-4.3, gemini-4-argon, deepseek-v4-pro, kimi-k3.1-pro

**Routing groups:** `assistant`, `coding`, `text`, `image` — each auto-selects the best available provider.

## Quick start

### 1. Call the live gateway

```bash
curl https://ai-gateway.shashikantkashyap900.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer YOUR_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"assistant","messages":[{"role":"user","content":"Say hi"}]}'
```

### 2. Route by model group

```bash
curl ... -d '{"model":"coding","messages":[{"role":"user","content":"Write a Python function"}]}'   # fastest code model
curl ... -d '{"model":"text","messages":[{"role":"user","content":"Summarise this"}]}'          # cheapest text model
```

### 3. Stream responses

```bash
curl -N ... -d '{"model":"assistant","messages":[{"role":"user","content":"Count to 10"}],"stream":true}'
```

## Deploy your own copy

The gateway is 100% Cloudflare-resident — no server, no phone dependency, nothing to host yourself.

```bash
git clone https://github.com/kashyap-digital/sentient-gateway.git
cd sentient-gateway

# Configure your free provider keys in .env (see .env.example)
cp .env.example .env
# edit .env with your keys

# Bundle, deploy to Cloudflare Workers, and back up to KV
node scripts/deploy-and-backup.mjs
```

The deploy script reads your Cloudflare credentials from `.secrets.local.json` (never committed) and pushes the bundled worker to `https://ai-gateway.shashikantkashyap900.workers.dev` (or your own subdomain).

## Project website

Visit the project landing page at **[thesentientproject.github.io](https://thesentientproject.github.io/)** — hosted on GitHub Pages.

## Project structure

```
src/          — Worker source: worker.js, quota.js, router.js, state.js,
               config.js, providers.js, sync.js, alerts.js, dashboard.js,
               nove-ai-companion.js (NoveLand novel pipeline)
scripts/      — deploy-and-backup.mjs, backup-to-cloudflare.mjs,
               prepare-github.mjs, test-gateway.mjs, puter-auth.mjs, …
.env.example  — Every env var documented (copy to .env)
LICENSE       — MIT
```

## Why free forever

Every provider used has a genuine free tier. There are no paid keys, no credit cards, and no usage tiers behind a paywall. When one provider's free quota is nearing exhaustion, the gateway routes to another automatically. Puter.js is the final fallback for frontier models.

## Contributing

Issues and PRs are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the setup guide. The public repo is intentionally secret-free — all credentials live in `.secrets.local.json` locally and in the private mirror.

## License

MIT — use it, modify it, deploy it, sell it. No strings.

---

**The Sentient Project** — because an AI gateway should know its own mind.

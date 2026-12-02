export function renderDashboardHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unified AI Gateway — Cloudflare Control Center</title>
<style>
  :root { --bg: #0b1020; --card: #131a2e; --border: #232d4b; --text: #e6ecff; --muted: #8b99c2; --accent: #f38020; --ok: #22c55e; --bad: #ef4444; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .wrap { max-width: 1100px; margin: 0 auto; padding: 20px; }
  h1 { margin: 0 0 6px; font-size: 1.45rem; display: flex; align-items: center; gap: 10px; }
  .badge { font-size: 0.72rem; padding: 3px 8px; border-radius: 999px; background: rgba(243,128,32,.18); color: var(--accent); border: 1px solid rgba(243,128,32,.4); }
  .sub { color: var(--muted); font-size: 0.9rem; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 16px; margin-bottom: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 1rem; color: #fff; }
  label { display: block; font-size: 0.8rem; color: var(--muted); margin: 10px 0 4px; }
  input, select, textarea { width: 100%; padding: 9px 11px; border-radius: 8px; border: 1px solid var(--border); background: #0a0f1d; color: var(--text); font: inherit; font-size: 0.9rem; }
  textarea { min-height: 82px; resize: vertical; }
  button { margin-top: 10px; padding: 9px 14px; border-radius: 8px; border: 0; background: var(--accent); color: #111; font-weight: 600; cursor: pointer; font-size: 0.88rem; }
  button.sec { background: #1e2947; color: var(--text); border: 1px solid var(--border); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  pre { background: #070b16; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; font-size: 0.8rem; max-height: 300px; white-space: pre-wrap; word-break: break-word; }
  table { width: 100%; border-collapse: collapse; font-size: 0.83rem; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; }
  .ok { background: var(--ok); } .bad { background: var(--bad); }
  img.preview { max-width: 100%; border-radius: 10px; margin-top: 10px; border: 1px solid var(--border); }
</style>
</head>
<body>
<div class="wrap">
  <h1>Unified AI Gateway <span class="badge">Cloudflare Workers + Workers AI + KV</span></h1>
  <div class="sub">Permanent cloud control panel — test sections, inspect live providers, and store extra API keys directly in Cloudflare KV.</div>

  <div class="card" style="margin-bottom:16px">
    <div class="row">
      <div style="flex:1;min-width:240px">
        <label style="margin-top:0">Gateway Bearer Token</label>
        <input id="token" type="password" placeholder="Paste GATEWAY_TOKEN (saved locally in this browser)">
      </div>
      <div style="padding-top:18px" class="row">
        <button onclick="saveToken()">Connect</button>
        <button class="sec" onclick="refreshAll()">Refresh Status</button>
        <button class="sec" onclick="triggerSync()">Sync :free Catalog</button>
      </div>
    </div>
    <div id="connMsg" class="sub" style="margin:8px 0 0"></div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Playground (Chat &amp; Pics)</h2>
      <label>Section / Group</label>
      <select id="group">
        <option value="auto" selected>auto — Smart Auto-Router (Switches by Task)</option>
        <option value="assistant">assistant — General Assistant</option>
        <option value="agent">agent — Agent + Assistant (Tools &amp; Reasoning)</option>
        <option value="coding">coding — Coding Agents (Code &amp; Claude Code)</option>
        <option value="text">text — Fast Text</option>
        <option value="pics">pics — Image Generation (FLUX / Pollinations)</option>
      </select>
      <label>Prompt</label>
      <textarea id="prompt">Write a 3-line TypeScript binary search function.</textarea>
      <div class="row">
        <button onclick="runTest()">Send Request</button>
      </div>
      <div id="testMeta" class="sub" style="margin-top:8px"></div>
      <pre id="testOut">Ready.</pre>
      <img id="picOut" class="preview" style="display:none" alt="Generated output">
    </div>

    <div class="card">
      <h2>Add / Update Keys in Cloudflare KV</h2>
      <div class="sub" style="margin-bottom:6px">Stored permanently in Cloudflare KV alongside Worker Secrets. One key per line (empty clears KV override).</div>
      <label>Provider</label>
      <select id="kvProv">
        <option value="groq">groq</option>
        <option value="gemini">gemini</option>
        <option value="openrouter">openrouter</option>
        <option value="nvidia">nvidia</option>
        <option value="mistral">mistral</option>
        <option value="github">github</option>
        <option value="cohere">cohere</option>
        <option value="xkiro">xkiro</option>
        <option value="freemodel">freemodel</option>
        <option value="anyapi">anyapi</option>
        <option value="puter">puter (Puter.js)</option>
      </select>
      <label>API Keys (one per line)</label>
      <textarea id="kvKeys" placeholder="sk-..."></textarea>
      <button onclick="saveKVKeys()">Save to Cloudflare KV</button>
      <pre id="kvOut" style="margin-top:10px">No changes yet.</pre>
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Virtual Client Keys (Scoped &amp; Rate-Limited)</h2>
      <div class="sub" style="margin-bottom:6px">Create separate keys for OpenCode, Kilo Code, or teammates without sharing your master token.</div>
      <label>Label</label>
      <input id="vtLabel" placeholder="e.g. OpenCode Phone">
      <label>Allowed Groups (comma-separated, blank = all)</label>
      <input id="vtGroups" placeholder="coding,agent,assistant,text">
      <label>RPM Limit</label>
      <input id="vtRpm" type="number" value="60">
      <button onclick="createVToken()">Create Virtual Key</button>
      <pre id="vtOut" style="margin-top:10px">No token created in this session.</pre>
      <div id="vtList" class="sub" style="margin-top:8px"></div>
    </div>

    <div class="card">
      <h2>1-Click IDE &amp; MCP Config Snippets</h2>
      <div class="sub" style="margin-bottom:6px">Uses this server URL and the token entered above.</div>
      <div class="row">
        <button class="sec" onclick="showCfg('opencode')">OpenCode</button>
        <button class="sec" onclick="showCfg('claude')">Claude Code</button>
        <button class="sec" onclick="showCfg('continue')">Continue</button>
        <button class="sec" onclick="showCfg('mcp')">Remote MCP</button>
      </div>
      <pre id="cfgOut" style="margin-top:10px">Click a preset above to generate config.</pre>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Webhook &amp; Telegram Alerts (401/402 &amp; Model Updates)</h2>
    <div class="grid" style="margin-bottom:0">
      <div>
        <label style="margin-top:0">Discord / Slack / Webhook URL</label>
        <input id="alWebhook" placeholder="https://discord.com/api/webhooks/...">
      </div>
      <div>
        <label style="margin-top:0">Telegram Bot Token</label>
        <input id="alTgTok" type="password" placeholder="123456:ABC...">
        <label>Telegram Chat ID</label>
        <input id="alTgChat" placeholder="e.g. 123456789">
      </div>
    </div>
    <div class="row">
      <button onclick="saveAlerts()">Save Alert Settings</button>
      <button class="sec" onclick="testAlert()">Send Test Alert</button>
    </div>
    <pre id="alOut" style="margin-top:10px">Alerts not configured.</pre>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Cloud Skills Registry (skills:v1)</h2>
      <div class="sub" style="margin-bottom:6px">Use any skill via <code>"model": "skill:&lt;id&gt;"</code>, MCP prompts/resources, or <code>/v1/agent/run</code>.</div>
      <label>Skill ID</label>
      <input id="skId" placeholder="e.g. nextjs-expert">
      <label>Preferred Group</label>
      <select id="skGroup"><option value="coding">coding</option><option value="agent">agent</option><option value="assistant">assistant</option></select>
      <label>System Instructions</label>
      <textarea id="skPrompt" placeholder="You are an expert in..."></textarea>
      <button onclick="saveSkillUI()">Save Cloud Skill</button>
      <div id="skList" class="sub" style="margin-top:10px"></div>
    </div>

    <div class="card">
      <h2>Remote MCP Server Hub (mcps:v1)</h2>
      <div class="sub" style="margin-bottom:6px">Register public <code>https://</code> MCP servers for autonomous execution via <code>POST /v1/agent/run</code>.</div>
      <label>MCP Server ID</label>
      <input id="mcpId" placeholder="e.g. docs-mcp">
      <label>Remote MCP URL (https://)</label>
      <input id="mcpUrl" placeholder="https://example.com/mcp">
      <label>Optional Bearer Token</label>
      <input id="mcpTok" type="password" placeholder="Optional">
      <button onclick="saveMcpUI()">Register Remote MCP</button>
      <div id="mcpList" class="sub" style="margin-top:10px"></div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Whole-Server Manager &amp; Live Control Plane</h2>
    <div class="sub" style="margin-bottom:8px">Master switches controlling every server subsystem, routing strategy, safety guardrails, endpoints, and instant maintenance actions.</div>
    <div class="grid" style="margin-bottom:8px">
      <div>
        <label>Server Routing Mode</label>
        <select id="mgrRoutingMode">
          <option value="adaptive">adaptive — Balanced EWMA Latency + Success</option>
          <option value="fastest">fastest — Aggressively Lowest Latency First</option>
          <option value="resilient">resilient — Highest Reliability / Success Rate First</option>
          <option value="quality">quality — Curated Frontier Order</option>
        </select>
        <label>Default Persona &amp; Auto-Skills</label>
        <div class="row">
          <select id="mgrPersona" style="flex:1"><option value="kawaii">kawaii (Cute &amp; Smart ✿)</option><option value="off">off (Neutral)</option></select>
          <select id="mgrAutoSkills" style="flex:1"><option value="true">Auto-Skills: ON</option><option value="false">Auto-Skills: OFF</option></select>
        </div>
        <label>Disabled Providers (comma-separated, e.g. puter,workers_ai)</label>
        <input id="mgrDisabledProv" placeholder="none">
        <label>Provider Priority Boost (comma-separated, e.g. groq,cohere)</label>
        <input id="mgrPriorityProv" placeholder="auto">
      </div>
      <div>
        <label>Global RPM Limit (0 = unlimited) / Timeout ms / Max Candidates</label>
        <div class="row">
          <input id="mgrGlobalRpm" type="number" value="0" placeholder="Global RPM" style="flex:1">
          <input id="mgrTimeoutMs" type="number" value="20000" placeholder="Timeout ms" style="flex:1">
          <input id="mgrMaxCands" type="number" value="12" placeholder="Max Cands" style="flex:1">
        </div>
        <label>Global Flags (checked = active)</label>
        <div class="row" style="gap:12px;font-size:0.83rem;margin-top:4px">
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrMaint" type="checkbox" style="width:auto"> Maintenance Mode</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrForceAuto" type="checkbox" style="width:auto"> Force Auto Mode</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrEdgeCache" type="checkbox" checked style="width:auto"> Edge Cache</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrSemCache" type="checkbox" checked style="width:auto"> Semantic Cache</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrRedact" type="checkbox" checked style="width:auto"> Secret Redact</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrVerified" type="checkbox" checked style="width:auto"> Verified Tools Gate</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="mgrLowReason" type="checkbox" checked style="width:auto"> Fast Thinking</label>
        </div>
        <label>Enabled Endpoints</label>
        <div class="row" style="gap:10px;font-size:0.82rem;margin-top:4px">
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_chat" type="checkbox" checked style="width:auto"> chat</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_anthropic" type="checkbox" checked style="width:auto"> anthropic</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_responses" type="checkbox" checked style="width:auto"> responses</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_agent" type="checkbox" checked style="width:auto"> agent</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_pipelines" type="checkbox" checked style="width:auto"> pipelines</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_mcp" type="checkbox" checked style="width:auto"> mcp</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_pics" type="checkbox" checked style="width:auto"> pics</label>
          <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="ep_videos" type="checkbox" checked style="width:auto"> videos</label>
        </div>
      </div>
    </div>
    <div class="row">
      <button onclick="saveManagerUI()">Apply Whole-Server Policy</button>
      <button class="sec" onclick="mgrAction('clear_cooldowns')">Clear All Cooldowns</button>
      <button class="sec" onclick="mgrAction('clear_dead_models')">Reset Dead Models</button>
      <button class="sec" onclick="mgrAction('clear_sticky_sessions')">Clear Sticky Pins</button>
      <button class="sec" onclick="mgrAction('flush_cache')">Flush Edge Cache</button>
      <button class="sec" onclick="mgrAction('reset_telemetry')">Reset Telemetry</button>
    </div>
    <pre id="mgrOut" style="margin-top:10px">Manager synced.</pre>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Smart Pipeline Runner</h2>
      <div class="sub" style="margin-bottom:6px">Execute multi-stage pipelines (parallel branches, skill chaining, structured JSON &amp; agents).</div>
      <label>Pipeline</label>
      <select id="pipeSelect"></select>
      <label>Input Prompt / Payload</label>
      <textarea id="pipeInput" placeholder="Enter code, feature idea, or problem to run through multi-stage pipeline..."></textarea>
      <button onclick="runPipelineUI()">Run Smart Pipeline</button>
      <div id="pipeMeta" class="sub" style="margin-top:8px"></div>
      <pre id="pipeOut" style="margin-top:8px">Ready.</pre>
    </div>

    <div class="card">
      <h2>Create / Manage Custom Pipelines</h2>
      <div class="sub" style="margin-bottom:6px">Save custom multi-stage workflows in Cloudflare KV (supports <code>llm</code>, <code>parallel</code>, <code>json</code>, <code>agent</code>).</div>
      <label>Pipeline ID</label>
      <input id="pipeNewId" placeholder="e.g. pr-release-check">
      <label>Pipeline Name</label>
      <input id="pipeNewName" placeholder="PR Release Readiness">
      <label>Steps JSON</label>
      <textarea id="pipeNewSteps">[{"id":"s1","type":"llm","group":"coding","skill":"code-review","promptTemplate":"Summarize risks in:\n{{input}}"},{"id":"s2","type":"json","group":"agent","promptTemplate":"Output JSON {ready:boolean,notes:string} from:\n{{prev}}"}]</textarea>
      <button onclick="savePipelineUI()">Save Pipeline</button>
      <div id="pipeList" class="sub" style="margin-top:10px"></div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Evolution, Feature Synthesizer &amp; Client Sync (<code>evolution:v1</code>)</h2>
    <div class="sub" style="margin-bottom:8px">Synchronizes tool telemetry, promotes/quarantines models safely, synthesizes new Skills/Pipelines via AI into staging, and exports live client sync bundles.</div>
    <div id="evoSummary" class="sub" style="margin-bottom:8px">Connect to inspect evolution state.</div>
    <label>Goal / Capability to Synthesize (Skill or Multi-Stage Pipeline)</label>
    <div class="row">
      <input id="evoGoal" placeholder="e.g. Kubernetes YAML validator skill, or Novel chapter consistency checker pipeline" style="flex:3;min-width:240px">
      <select id="evoKind" style="flex:1;min-width:130px"><option value="auto">auto</option><option value="skill">skill</option><option value="pipeline">pipeline</option></select>
    </div>
    <div class="row">
      <button onclick="synthesizeUI()">Synthesize Feature</button>
      <button class="sec" onclick="runEvoCycleUI()">Run Evolution Cycle</button>
      <button class="sec" onclick="rollbackEvoUI()">Rollback Snapshot</button>
      <button class="sec" onclick="viewClientSyncUI()">View Client Sync Bundle</button>
    </div>
    <div id="evoStaging" class="sub" style="margin-top:10px"></div>
    <pre id="evoOut" style="margin-top:8px">Ready.</pre>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Render.com Companion &amp; Cron Scheduler</h2>
      <div id="renderInfo" class="sub" style="margin-bottom:6px">Connect to inspect Render companion status.</div>
      <label>Render Service URL (optional override)</label>
      <input id="rbUrl" placeholder="https://ai-gateway-render.onrender.com">
      <div class="row" style="gap:10px;font-size:0.82rem;margin-top:6px">
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="rbKeepWarm" type="checkbox" checked style="width:auto"> Keep-Warm (10m)</label>
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="rbOffPipe" type="checkbox" checked style="width:auto"> Offload Pipelines</label>
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input id="rbOffAgent" type="checkbox" checked style="width:auto"> Offload Deep Agents</label>
      </div>
      <div class="row">
        <button onclick="saveRenderBridgeUI()">Save Render Bridge</button>
        <button class="sec" onclick="pingRenderUI()">Ping /health</button>
        <button class="sec" onclick="probeRenderUI()">Run 26-Provider Probe</button>
      </div>
      <label>Add Recurring Cron Job (KV <code>schedules:v1</code>)</label>
      <div class="row">
        <input id="scId" placeholder="job-id" style="flex:1">
        <select id="scType" style="flex:1"><option value="novel_publish_prep">novel_publish_prep</option><option value="probe_all">probe_all</option><option value="pipeline">pipeline</option><option value="agent">agent</option><option value="evolve_cycle">evolve_cycle</option></select>
        <input id="scDaily" placeholder="UTC HH:MM (e.g. 11:45)" style="flex:1">
      </div>
      <input id="scInput" placeholder="Chapter title/notes or prompt..." style="margin-top:6px">
      <button class="sec" onclick="saveScheduleUI()">Save Cron Schedule</button>
      <div id="scList" class="sub" style="margin-top:8px"></div>
    </div>

    <div class="card">
      <h2>Novel Publish-Prep Pack (Royal Road / ScribbleHub / Inkstone)</h2>
      <div class="sub" style="margin-bottom:6px">Polishes chapter text and generates ready-to-paste Royal Road HTML, ScribbleHub, Inkstone &amp; announcement posts (ban-safe, zero bot login).</div>
      <div class="row">
        <input id="pubChNum" type="number" placeholder="Ch #" style="width:90px">
        <input id="pubTitle" placeholder="Chapter Title" style="flex:1">
      </div>
      <label>Chapter Content / Draft</label>
      <textarea id="pubContent" placeholder="Paste chapter text here..."></textarea>
      <div class="row">
        <button onclick="genPublishPackUI()">Generate Publish Pack</button>
        <button class="sec" onclick="copyPackField('royalRoadHtml')">Copy Royal Road HTML</button>
        <button class="sec" onclick="copyPackField('announcementPost')">Copy Teaser</button>
      </div>
      <pre id="pubOut" style="margin-top:8px">No publish packs generated yet.</pre>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Quota Manager &amp; Saver</h2>
    <div id="quotaInfo" class="sub">Loading quota state...</div>
    <div class="row">
      <button onclick="toggleQuotaSaver(true)">Enable Quota Saver</button>
      <button class="sec" onclick="toggleQuotaSaver(false)">Disable Quota Saver</button>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Phase 2: Usage Analytics &amp; Health</h2>
    <div id="analyticsInfo" class="sub">Loading analytics...</div>
    <div id="providerHealth" style="margin-top:10px"></div>
    <div id="exhaustionAlerts" style="margin-top:10px"></div>
    <div class="row" style="margin-top:10px">
      <button class="sec" onclick="refreshAnalytics()">Refresh Analytics</button>
      <button class="sec" onclick="checkAlerts()">Check Alerts</button>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Telemetry &amp; Adaptive Performance</h2>
    <div id="telemetryInfo" class="sub">No telemetry loaded yet.</div>
    <div id="leaderboard" class="sub" style="margin:0"></div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <h2>Recent Requests (Live Audit Log)</h2>
    <div style="overflow:auto">
      <table>
        <thead><tr><th>Time</th><th>Group</th><th>Provider / Model</th><th>Latency</th><th>Flags</th><th>Status</th></tr></thead>
        <tbody id="auditRows"></tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <h2>Live Provider &amp; Binding Health</h2>
    <div id="bindingsInfo" class="sub">Connect with your Gateway Token to load live status.</div>
    <div style="overflow:auto">
      <table>
        <thead><tr><th>Provider</th><th>Active / Total Keys</th><th>KV Keys</th><th>OK / Fail</th><th>Last Status</th></tr></thead>
        <tbody id="statusRows"></tbody>
      </table>
    </div>
  </div>
</div>

<script>
const $ = id => document.getElementById(id);
$('token').value = localStorage.getItem('gw_token') || '';

function headers() {
  const t = $('token').value.trim();
  return { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) };
}

function saveToken() {
  localStorage.setItem('gw_token', $('token').value.trim());
  refreshAll();
}

async function refreshAll() {
  try {
    const r = await fetch('/v1/status', { headers: headers() });
    const j = await r.json();
    if (!r.ok) {
      $('connMsg').textContent = 'Auth error: ' + (j.error?.message || r.status);
      return;
    }
    $('connMsg').textContent = 'Connected at ' + j.now;
    $('bindingsInfo').textContent =
      'Workers AI: ' + (j.bindings?.workersAI ? 'ACTIVE' : 'OFF') +
      ' | KV Persistence: ' + (j.bindings?.kvState ? 'ACTIVE' : 'OFF') +
      ' | Last Auto-Update: ' + (j.autoUpdate?.syncedAt || 'pending') +
      ' | Sources: ' + ((j.autoUpdate?.sources || []).join(', ') || 'none') +
      ' | Auto-Discovered — Coding: ' + (j.autoUpdate?.groupDiscoveryCounts?.coding || 0) +
      ', Agent: ' + (j.autoUpdate?.groupDiscoveryCounts?.agent || 0) +
      ', Assistant: ' + (j.autoUpdate?.groupDiscoveryCounts?.assistant || 0) +
      ', Text: ' + (j.autoUpdate?.groupDiscoveryCounts?.text || 0) +
      ' | Pruned: ' + ((j.autoUpdate?.changes?.pruned || []).length + (j.autoUpdate?.deadModels || []).length);

    const q = j.quota || {};
    $('quotaInfo').textContent =
      'Quota Saver: ' + (q.config?.enabled ? 'ACTIVE' : 'OFF') +
      ' | Day: ' + (q.day || '-') +
      ' | Workers AI Neurons: ' + (q.workersAiNeuronsToday || 0) + ' / ' + (q.workersAiSoftCap || 8500) +
      (q.workersAiReserveActive ? ' (RESERVE MODE)' : '') +
      ' | Compacted Requests: ' + (q.compactedRequests || 0) +
      ' | Saved Est. Tokens: ' + (q.savedTokensEst || 0);

    const t = j.telemetry || {};
    $('telemetryInfo').textContent =
      'Requests: ' + (t.totalRequests || 0) + ' (OK: ' + (t.ok || 0) + ', Fail: ' + (t.fail || 0) + ')' +
      ' | Edge Cache Hits: ' + (t.cacheHits || 0) +
      ' | Sticky Sessions: ' + (j.activeStickySessions || 0) +
      ' | Tokens: ' + ((t.promptTokens || 0) + (t.completionTokens || 0));
    const lb = (j.modelLeaderboard || []).slice(0, 6).map(m =>
      m.target + ' (' + m.ewmaLatencyMs + 'ms, ' + Math.round(m.ewmaSuccess * 100) + '% ok)'
    ).join(' · ');
    $('leaderboard').textContent = lb ? ('Fastest EWMA Models: ' + lb) : 'Fastest EWMA Models: collecting samples...';

    const rows = Object.entries(j.providers || {}).map(([id, p]) => {
      const healthy = p.availableKeys > 0;
      const statusTxt = p.lastStatus ? ('HTTP ' + p.lastStatus + (p.lastLatencyMs ? ' (' + p.lastLatencyMs + 'ms)' : '')) : (p.cooldowns?.length ? p.cooldowns[0].reason : 'Idle');
      return '<tr><td><span class="dot ' + (healthy ? 'ok' : 'bad') + '"></span>' + p.label + ' <small style="color:#8b99c2">(' + id + ')</small></td>' +
        '<td>' + p.availableKeys + ' / ' + p.totalKeys + ' (' + (p.liveCatalogModels || 0) + ' live)</td>' +
        '<td>' + (p.kvKeysCount || 0) + '</td>' +
        '<td>' + p.ok + ' / ' + p.fail + '</td>' +
        '<td>' + statusTxt + '</td></tr>';
    }).join('');
    $('statusRows').innerHTML = rows;

    const aRows = (j.recentLogs || []).map(l => {
      const flags = [l.sticky ? 'sticky' : '', l.redacted ? ('redacted:' + l.redacted) : ''].filter(Boolean).join(', ') || '-';
      return '<tr><td>' + (l.ts || '').slice(11, 19) + '</td><td>' + l.group + '</td><td>' + l.provider + ' / ' + l.model + '</td><td>' + (l.latencyMs ?? '-') + 'ms</td><td>' + flags + '</td><td>' + l.status + '</td></tr>';
    }).join('');
    $('auditRows').innerHTML = aRows || '<tr><td colspan="6" style="color:#8b99c2">No requests logged on this isolate yet.</td></tr>';
    loadVTokens();
    loadSkillsAndMcps();
    loadManagerAndPipelines();
    loadEvolutionUI();
    loadRenderAndSchedulesUI();
  } catch (e) {
    $('connMsg').textContent = 'Error: ' + e.message;
  }
}

async function loadVTokens() {
  try {
    const r = await fetch('/v1/admin/tokens', { headers: headers() });
    if (!r.ok) return;
    const j = await r.json();
    $('vtList').innerHTML = (j.tokens || []).map(t =>
      '<div>• <b>' + t.label + '</b> (' + t.prefix + ') — ' + t.rpmLimit + ' RPM [' + t.allowedGroups.join(',') + '] <button class="sec" style="margin:2px 0 2px 6px;padding:2px 8px" onclick="delVToken(\\'' + t.id + '\\')">Revoke</button></div>'
    ).join('') || 'No virtual keys created yet.';
  } catch {}
}

async function createVToken() {
  const label = $('vtLabel').value.trim() || 'Client Key';
  const allowedGroups = $('vtGroups').value.split(',').map(s => s.trim()).filter(Boolean);
  const rpmLimit = Number($('vtRpm').value) || 60;
  const r = await fetch('/v1/admin/tokens', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ label, allowedGroups, rpmLimit })
  });
  const j = await r.json();
  $('vtOut').textContent = j.created?.token ? ('SAVE NOW (shown once):\\n' + j.created.token) : JSON.stringify(j, null, 2);
  loadVTokens();
}

async function delVToken(id) {
  await fetch('/v1/admin/tokens/' + encodeURIComponent(id), { method: 'DELETE', headers: headers() });
  loadVTokens();
}

function showCfg(kind) {
  const origin = location.origin;
  const tok = $('token').value.trim() || '<GATEWAY_TOKEN>';
  if (kind === 'opencode') {
    $('cfgOut').textContent = JSON.stringify({
      provider: {
        'cf-gateway': {
          npm: '@ai-sdk/openai-compatible',
          name: 'Cloudflare AI Gateway',
          options: { baseURL: origin + '/v1', apiKey: tok },
          models: {
            auto: { name: 'Smart Auto-Router (Dynamic Task Switching)' },
            coding: { name: 'Coding Agents' },
            agent: { name: 'Agent + Assistant' },
            assistant: { name: 'Assistant' },
            text: { name: 'Fast Text' }
          }
        }
      },
      model: 'cf-gateway/auto',
      small_model: 'cf-gateway/text'
    }, null, 2);
  } else if (kind === 'claude') {
    $('cfgOut').textContent = 'export ANTHROPIC_BASE_URL="' + origin + '"\\nexport ANTHROPIC_AUTH_TOKEN="' + tok + '"\\nexport ANTHROPIC_MODEL="coding"\\nexport ANTHROPIC_SMALL_FAST_MODEL="text"';
  } else if (kind === 'mcp') {
    $('cfgOut').textContent = JSON.stringify({
      mcpServers: {
        'cf-ai-gateway': {
          type: 'http',
          url: origin + '/mcp',
          headers: { Authorization: 'Bearer ' + tok }
        }
      }
    }, null, 2);
  } else {
    $('cfgOut').textContent = 'models:\\n  - name: CF Gateway Coding\\n    provider: openai\\n    model: coding\\n    apiBase: ' + origin + '/v1\\n    apiKey: ' + tok;
  }
}

async function saveAlerts() {
  const r = await fetch('/v1/admin/alerts', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      webhookUrl: $('alWebhook').value.trim(),
      telegramBotToken: $('alTgTok').value.trim(),
      telegramChatId: $('alTgChat').value.trim(),
      enabled: true
    })
  });
  $('alOut').textContent = JSON.stringify(await r.json(), null, 2);
}

async function testAlert() {
  const r = await fetch('/v1/admin/alerts/test', { method: 'POST', headers: headers(), body: '{}' });
  $('alOut').textContent = JSON.stringify(await r.json(), null, 2);
}

async function toggleQuotaSaver(enabled) {
  await fetch('/v1/admin/quota', { method: 'POST', headers: headers(), body: JSON.stringify({ enabled }) });
  refreshAll();
}

async function loadSkillsAndMcps() {
  try {
    const [skR, mcR] = await Promise.all([
      fetch('/v1/skills', { headers: headers() }),
      fetch('/v1/admin/mcps', { headers: headers() })
    ]);
    if (skR.ok) {
      const skJ = await skR.json();
      $('skList').innerHTML = (skJ.skills || []).map(s =>
        '<div>• <b>' + s.id + '</b> [' + s.group + '] — ' + (s.description || '').slice(0, 80) + '</div>'
      ).join('');
    }
    if (mcR.ok) {
      const mcJ = await mcR.json();
      $('mcpList').innerHTML = (mcJ.mcps || []).map(m =>
        '<div>• <b>' + m.id + '</b> (' + m.url + ') <button class="sec" style="margin:2px;padding:2px 8px" onclick="delMcp(\\'' + m.id + '\\')">Remove</button></div>'
      ).join('') || 'No external MCP servers registered yet.';
    }
  } catch {}
}

async function saveSkillUI() {
  const id = $('skId').value.trim();
  const group = $('skGroup').value;
  const systemPrompt = $('skPrompt').value.trim();
  await fetch('/v1/skills', { method: 'POST', headers: headers(), body: JSON.stringify({ id, name: id, group, systemPrompt }) });
  loadSkillsAndMcps();
}

async function saveMcpUI() {
  const id = $('mcpId').value.trim();
  const url = $('mcpUrl').value.trim();
  const bearerToken = $('mcpTok').value.trim();
  await fetch('/v1/admin/mcps', { method: 'POST', headers: headers(), body: JSON.stringify({ id, name: id, url, ...(bearerToken ? { bearerToken } : {}) }) });
  loadSkillsAndMcps();
}

async function delMcp(id) {
  await fetch('/v1/admin/mcps/' + encodeURIComponent(id), { method: 'DELETE', headers: headers() });
  loadSkillsAndMcps();
}

async function triggerSync() {
  const r = await fetch('/v1/sync', { method: 'POST', headers: headers(), body: '{}' });
  const j = await r.json();
  $('connMsg').textContent = r.ok ? ('Synced: ' + JSON.stringify(j.synced.sources)) : ('Sync failed: ' + r.status);
  refreshAll();
}

async function runTest() {
  const g = $('group').value;
  const prompt = $('prompt').value.trim();
  $('picOut').style.display = 'none';
  $('testMeta').textContent = 'Running...';
  $('testOut').textContent = '';

  if (g === 'pics') {
    const r = await fetch('/v1/pics', { method: 'POST', headers: headers(), body: JSON.stringify({ prompt }) });
    const j = await r.json();
    $('testMeta').textContent = 'Provider: ' + (r.headers.get('x-gateway-provider') || '-') + ' | Model: ' + (r.headers.get('x-gateway-model') || '-');
    if (r.ok && j.data?.[0]?.b64_json) {
      $('picOut').src = 'data:' + (j.data[0].mime_type || 'image/png') + ';base64,' + j.data[0].b64_json;
      $('picOut').style.display = 'block';
      $('testOut').textContent = 'Image generated (' + j.data[0].b64_json.length + ' base64 chars)';
    } else {
      $('testOut').textContent = JSON.stringify(j, null, 2);
    }
    return;
  }

  const r = await fetch('/v1/group/' + g + '/chat/completions', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ model: g, messages: [{ role: 'user', content: prompt }], max_tokens: 512 })
  });
  const j = await r.json();
  $('testMeta').textContent = 'Provider: ' + (r.headers.get('x-gateway-provider') || '-') +
    ' | Model: ' + (r.headers.get('x-gateway-model') || '-') +
    ' | Latency: ' + (r.headers.get('x-gateway-latency-ms') || '-') + 'ms';
  $('testOut').textContent = j.choices?.[0]?.message?.content || JSON.stringify(j, null, 2);
  refreshAll();
}

async function saveKVKeys() {
  const provider = $('kvProv').value;
  const keys = $('kvKeys').value.split(/\\n|,/).map(s => s.trim()).filter(Boolean);
  const r = await fetch('/v1/admin/keys', { method: 'POST', headers: headers(), body: JSON.stringify({ provider, keys }) });
  const j = await r.json();
  $('kvOut').textContent = JSON.stringify(j, null, 2);
  refreshAll();
}

  async function refreshAnalytics() {
    try {
      const r = await fetch('/v1/admin/analytics', { headers: headers() });
      if (!r.ok) return;
      const j = await r.json();
      const a = j.analytics || {};
      const providers = Object.keys(a.providers || {});
      let html = '<b>Usage Analytics (Last 24h)</b><br>';
      for (const p of providers) {
        const d = a.providers[p];
        html += '<div style="margin:4px 0;padding:6px;background:#0a0f1d;border-radius:6px">';
        html += '<b>' + p + '</b>: ' + d.today.reqs + ' reqs, ' + d.today.tokens + ' tokens, ' + d.today.errors + ' errors (' + d.today.errorRate + '%)';
        html += ' | Latency: avg ' + d.latency.avg + 'ms, p95 ' + d.latency.p95 + 'ms';
        html += '</div>';
      }
      $('analyticsInfo').innerHTML = html || 'No analytics data yet.';

      const hr = await fetch('/v1/admin/analytics/health', { headers: headers() });
      if (hr.ok) {
        const hj = await hr.json();
        const h = hj.health || {};
        let hhtml = '<b>Provider Health</b><br>';
        for (const [p, d] of Object.entries(h.providers || {})) {
          const statusColor = d.status === 'degraded' ? '#ef4444' : (d.status === 'active' ? '#22c55e' : '#8b99c2');
          hhtml += '<div style="margin:4px 0;padding:6px;background:#0a0f1d;border-radius:6px">';
          hhtml += '<span style="color:' + statusColor + '">●</span> <b>' + p + '</b>: ' + d.status;
          hhtml += ' | ' + d.todayReqs + ' reqs, ' + d.errorRate + '% errors';
          hhtml += ' | ' + d.activeKeys + '/' + d.totalKeys + ' keys active';
          if (d.predictions && d.predictions.length > 0) {
            hhtml += ' | <span style="color:#f59e0b">' + d.predictions.length + ' exhaustion warning(s)</span>';
          }
          hhtml += '</div>';
        }
        $('providerHealth').innerHTML = hhtml;
      }

      const ar = await fetch('/v1/admin/analytics/alerts', { headers: headers() });
      if (ar.ok) {
        const aj = await ar.json();
        const alerts = aj.alerts || [];
        if (alerts.length > 0) {
          let ahtml = '<b>Recent Alerts</b><br>';
          for (const alert of alerts.slice(0, 5)) {
            ahtml += '<div style="margin:4px 0;padding:6px;background:#0a0f1d;border-radius:6px;font-size:0.8rem">';
            ahtml += '<span style="color:#f59e0b">' + (alert.ts || '').slice(11, 19) + '</span> ';
            ahtml += '[' + (alert.severity || 'info').toUpperCase() + '] ' + (alert.message || '');
            ahtml += '</div>';
          }
          $('exhaustionAlerts').innerHTML = ahtml;
        } else {
          $('exhaustionAlerts').innerHTML = '<span style="color:#22c55e">No alerts</span>';
        }
      }
    } catch (e) {
      $('analyticsInfo').textContent = 'Error: ' + e.message;
    }
  }

  async function checkAlerts() {
    try {
      const r = await fetch('/v1/admin/analytics/check-alerts', { method: 'POST', headers: headers(), body: '{}' });
      const j = await r.json();
      $('exhaustionAlerts').innerHTML = '<b>Alert check complete:</b> ' + j.count + ' alert(s) found';
      if (j.alerts && j.alerts.length > 0) {
        for (const a of j.alerts) {
          $('exhaustionAlerts').innerHTML += '<br>• ' + a.message;
        }
      }
    } catch (e) {
      $('exhaustionAlerts').textContent = 'Error: ' + e.message;
    }
  }

  if ($('token').value) { refreshAll(); refreshAnalytics(); }

async function loadManagerAndPipelines() {
  try {
    const [mr, pr] = await Promise.all([
      fetch('/v1/admin/manager', { headers: headers() }),
      fetch('/v1/pipelines', { headers: headers() })
    ]);
    if (mr.ok) {
      const mj = await mr.json();
      const m = mj.manager || {};
      $('mgrRoutingMode').value = m.routingMode || 'adaptive';
      $('mgrPersona').value = mj.persona?.defaultPersona || 'off';
      $('mgrAutoSkills').value = String(mj.persona?.autoSkills !== false);
      $('mgrDisabledProv').value = (m.disabledProviders || []).join(', ');
      $('mgrPriorityProv').value = (m.providerPriority || []).join(', ');
      $('mgrGlobalRpm').value = m.globalRpmLimit || 0;
      $('mgrTimeoutMs').value = m.defaultTimeoutMs || 20000;
      $('mgrMaxCands').value = m.maxCandidatesPerRequest || 12;
      $('mgrMaint').checked = Boolean(m.maintenanceMode);
      $('mgrForceAuto').checked = Boolean(m.forceAutoMode);
      $('mgrEdgeCache').checked = m.edgeCacheEnabled !== false;
      $('mgrSemCache').checked = m.semanticCacheEnabled !== false;
      $('mgrRedact').checked = m.secretRedactionEnabled !== false;
      $('mgrVerified').checked = m.verifiedToolsOnly !== false;
      $('mgrLowReason').checked = m.autoReasoningLow !== false;
      for (const k of ['chat', 'anthropic', 'responses', 'agent', 'pipelines', 'mcp', 'pics', 'videos']) {
        const el = $('ep_' + k);
        if (el) el.checked = m.enabledEndpoints?.[k] !== false;
      }
      $('mgrOut').textContent = 'Epoch v' + (m.cacheEpoch || 1) + ' | Routing=' + m.routingMode + ' | Maint=' + (m.maintenanceMode ? 'ON' : 'OFF') + (m.updatedAt ? (' | Updated ' + m.updatedAt) : '');
    }
    if (pr.ok) {
      const pj = await pr.json();
      const list = pj.pipelines || [];
      const sel = $('pipeSelect');
      const cur = sel.value;
      sel.innerHTML = list.map(p => '<option value="' + p.id + '">' + p.id + ' (' + p.stepsCount + ' steps) — ' + p.name + '</option>').join('');
      if (cur && list.some(p => p.id === cur)) sel.value = cur;
      $('pipeList').innerHTML = list.map(p =>
        '<div>• <b>' + p.id + '</b> (' + p.stepsCount + ' steps)' + (p.builtin ? ' [built-in]' : ' <button class="sec" style="margin:2px;padding:2px 8px" onclick="delPipeline(\\'' + p.id + '\\')">Delete</button>') + ' — ' + (p.description || '') + '</div>'
      ).join('');
    }
  } catch {}
}

async function saveManagerUI() {
  const enabledEndpoints = {};
  for (const k of ['chat', 'anthropic', 'responses', 'agent', 'pipelines', 'mcp', 'pics', 'videos']) {
    const el = $('ep_' + k);
    if (el) enabledEndpoints[k] = el.checked;
  }
  const body = {
    routingMode: $('mgrRoutingMode').value,
    maintenanceMode: $('mgrMaint').checked,
    forceAutoMode: $('mgrForceAuto').checked,
    edgeCacheEnabled: $('mgrEdgeCache').checked,
    semanticCacheEnabled: $('mgrSemCache').checked,
    secretRedactionEnabled: $('mgrRedact').checked,
    verifiedToolsOnly: $('mgrVerified').checked,
    autoReasoningLow: $('mgrLowReason').checked,
    globalRpmLimit: Number($('mgrGlobalRpm').value) || 0,
    defaultTimeoutMs: Number($('mgrTimeoutMs').value) || 20000,
    maxCandidatesPerRequest: Number($('mgrMaxCands').value) || 12,
    disabledProviders: $('mgrDisabledProv').value.split(',').map(s => s.trim()).filter(Boolean),
    providerPriority: $('mgrPriorityProv').value.split(',').map(s => s.trim()).filter(Boolean),
    enabledEndpoints,
    persona: {
      defaultPersona: $('mgrPersona').value === 'off' ? null : $('mgrPersona').value,
      autoSkills: $('mgrAutoSkills').value === 'true'
    }
  };
  const r = await fetch('/v1/admin/manager', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  $('mgrOut').textContent = JSON.stringify(await r.json(), null, 2);
  refreshAll();
}

async function mgrAction(action) {
  const r = await fetch('/v1/admin/manager/action', { method: 'POST', headers: headers(), body: JSON.stringify({ action }) });
  $('mgrOut').textContent = JSON.stringify(await r.json(), null, 2);
  refreshAll();
}

async function runPipelineUI() {
  const id = $('pipeSelect').value;
  const input = $('pipeInput').value.trim();
  if (!id) return;
  $('pipeMeta').textContent = 'Running pipeline ' + id + '...';
  $('pipeOut').textContent = '';
  const r = await fetch('/v1/pipelines/' + encodeURIComponent(id) + '/run', {
    method: 'POST', headers: headers(), body: JSON.stringify({ input })
  });
  const j = await r.json();
  $('pipeMeta').textContent = j.ok ? ('Done in ' + j.durationMs + 'ms | Steps: ' + j.stepsExecuted) : ('Failed (' + r.status + ')');
  $('pipeOut').textContent = j.ok ? (j.output + '\\n\\n--- Trace ---\\n' + JSON.stringify(j.trace, null, 2)) : JSON.stringify(j, null, 2);
  loadManagerAndPipelines();
}

async function savePipelineUI() {
  let steps;
  try { steps = JSON.parse($('pipeNewSteps').value); } catch (e) { $('pipeOut').textContent = 'Invalid Steps JSON: ' + e.message; return; }
  const r = await fetch('/v1/pipelines', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ id: $('pipeNewId').value.trim(), name: $('pipeNewName').value.trim(), steps })
  });
  $('pipeOut').textContent = JSON.stringify(await r.json(), null, 2);
  loadManagerAndPipelines();
}

async function delPipeline(id) {
  await fetch('/v1/pipelines/' + encodeURIComponent(id), { method: 'DELETE', headers: headers() });
  loadManagerAndPipelines();
}

async function loadEvolutionUI() {
  try {
    const r = await fetch('/v1/admin/evolve', { headers: headers() });
    if (!r.ok) return;
    const j = await r.json();
    const e = j.evolution || {};
    $('evoSummary').textContent =
      'Epoch v' + (e.epoch || 1) +
      ' | Promoted Tool Models: ' + ((e.dynamicVerifiedTools || []).join(', ') || 'none') +
      ' | Quarantined: ' + ((e.quarantinedToolModels || []).join(', ') || 'none') +
      ' | Last Evolved: ' + (e.lastEvolvedAt || 'pending');
    const items = e.staging || [];
    $('evoStaging').innerHTML = items.slice(0, 8).map(p =>
      '<div style="margin:4px 0;padding:6px;background:#0a0f1d;border-radius:6px">' +
      '<b>[' + p.kind + '] ' + p.title + '</b> (' + p.status + ', conf ' + p.confidence + ') — ' + p.reason +
      (p.status === 'pending'
        ? ' <button style="margin:0 4px;padding:2px 8px" onclick="resolveEvoUI(\\'' + p.id + '\\',\\'approve\\')">Approve</button><button class="sec" style="margin:0;padding:2px 8px" onclick="resolveEvoUI(\\'' + p.id + '\\',\\'reject\\')">Reject</button>'
        : '') +
      '</div>'
    ).join('') || 'No staged synthesis proposals yet.';
  } catch {}
}

async function synthesizeUI() {
  const goal = $('evoGoal').value.trim();
  const kind = $('evoKind').value;
  $('evoOut').textContent = 'Synthesizing capability via agent router...';
  const r = await fetch('/v1/admin/evolve/synthesize', {
    method: 'POST', headers: headers(), body: JSON.stringify({ goal, kind })
  });
  $('evoOut').textContent = JSON.stringify(await r.json(), null, 2);
  loadEvolutionUI();
}

async function runEvoCycleUI() {
  const r = await fetch('/v1/admin/evolve/cycle', { method: 'POST', headers: headers(), body: '{}' });
  $('evoOut').textContent = JSON.stringify(await r.json(), null, 2);
  loadEvolutionUI();
}

async function resolveEvoUI(id, decision) {
  const r = await fetch('/v1/admin/evolve/resolve', {
    method: 'POST', headers: headers(), body: JSON.stringify({ id, decision })
  });
  $('evoOut').textContent = JSON.stringify(await r.json(), null, 2);
  loadEvolutionUI();
  loadSkillsAndMcps();
  loadManagerAndPipelines();
}

async function rollbackEvoUI() {
  const r = await fetch('/v1/admin/evolve/rollback', { method: 'POST', headers: headers(), body: '{}' });
  $('evoOut').textContent = JSON.stringify(await r.json(), null, 2);
  loadEvolutionUI();
}

async function viewClientSyncUI() {
  const r = await fetch('/v1/sync/clients', { headers: headers() });
  const j = await r.json();
  $('evoOut').textContent = JSON.stringify({ epoch: j.epoch, counts: j.counts, clients: j.clients }, null, 2);
}

let latestPublishPack = null;
async function loadRenderAndSchedulesUI() {
  try {
    const [rr, sr, pr] = await Promise.all([
      fetch('/v1/admin/render/status', { headers: headers() }),
      fetch('/v1/admin/schedules', { headers: headers() }),
      fetch('/v1/admin/publish-packs', { headers: headers() })
    ]);
    if (rr.ok) {
      const rj = await rr.json();
      const rb = rj.renderBridge || {};
      $('rbUrl').value = rb.url || '';
      $('rbKeepWarm').checked = rb.keepWarm !== false;
      $('rbOffPipe').checked = rb.offloadDeepPipelines !== false;
      $('rbOffAgent').checked = rb.offloadDeepAgents !== false;
      $('renderInfo').textContent = rb.configured
        ? ('URL: ' + rb.url + ' | State: ' + (rb.warm ? 'WARM' : (rb.circuitOpen ? 'WAKING/COOL' : 'IDLE')) + (rb.lastLatencyMs ? (' (' + rb.lastLatencyMs + 'ms)') : ''))
        : 'Render URL not configured yet (set URL above or deploy render/ blueprint + RENDER_URL secret).';
    }
    if (sr.ok) {
      const sj = await sr.json();
      $('scList').innerHTML = (sj.schedules || []).map(s =>
        '<div style="margin:4px 0;padding:5px;background:#0a0f1d;border-radius:6px"><b>' + s.id + '</b> [' + s.taskType + '] ' + (s.dailyUtcHHMM ? ('daily ' + s.dailyUtcHHMM + ' UTC') : ('every ' + s.intervalMinutes + 'm')) + ' — ' + (s.lastStatus || 'pending') +
        ' <button class="sec" style="padding:2px 8px;margin:0 4px" onclick="runScheduleUI(\\'' + s.id + '\\')">Run</button>' +
        '<button class="sec" style="padding:2px 8px;margin:0" onclick="delScheduleUI(\\'' + s.id + '\\')">Del</button></div>'
      ).join('') || 'No cron jobs scheduled yet.';
    }
    if (pr.ok) {
      const pj = await pr.json();
      if (pj.packs?.[0]) {
        latestPublishPack = pj.packs[0];
        $('pubOut').textContent = 'Latest Pack: ' + latestPublishPack.title + ' (' + (latestPublishPack.tags || []).join(', ') + ')\\n\\n' + (latestPublishPack.royalRoadHtml || '').slice(0, 600);
      }
    }
  } catch {}
}

async function saveRenderBridgeUI() {
  const body = {
    renderBridge: {
      url: $('rbUrl').value.trim(),
      keepWarm: $('rbKeepWarm').checked,
      offloadDeepPipelines: $('rbOffPipe').checked,
      offloadDeepAgents: $('rbOffAgent').checked
    }
  };
  await fetch('/v1/admin/manager', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  loadRenderAndSchedulesUI();
}

async function pingRenderUI() {
  const r = await fetch('/v1/admin/render/status?ping=true', { headers: headers() });
  const j = await r.json();
  $('renderInfo').textContent = JSON.stringify(j.renderBridge);
}

async function probeRenderUI() {
  $('renderInfo').textContent = 'Running 26-provider Render probe...';
  const r = await fetch('/v1/admin/render/probe', { method: 'POST', headers: headers(), body: '{}' });
  $('renderInfo').textContent = JSON.stringify(await r.json());
}

async function saveScheduleUI() {
  const body = {
    id: $('scId').value.trim() || undefined,
    name: $('scId').value.trim() || $('scType').value,
    taskType: $('scType').value,
    dailyUtcHHMM: $('scDaily').value.trim() || null,
    input: $('scInput').value.trim(),
    notifyTelegram: true
  };
  await fetch('/v1/admin/schedules', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  loadRenderAndSchedulesUI();
}

async function runScheduleUI(id) {
  await fetch('/v1/admin/schedules/' + encodeURIComponent(id) + '/run', { method: 'POST', headers: headers(), body: '{}' });
  loadRenderAndSchedulesUI();
}

async function delScheduleUI(id) {
  await fetch('/v1/admin/schedules/' + encodeURIComponent(id), { method: 'DELETE', headers: headers() });
  loadRenderAndSchedulesUI();
}

async function genPublishPackUI() {
  $('pubOut').textContent = 'Generating multi-platform publish pack...';
  const r = await fetch('/v1/admin/publish-prep', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      chapterNumber: Number($('pubChNum').value) || null,
      title: $('pubTitle').value.trim() || 'Untitled Chapter',
      content: $('pubContent').value.trim(),
      notifyTelegram: true
    })
  });
  const j = await r.json();
  if (j.ok && j.pack) {
    latestPublishPack = j.pack;
    $('pubOut').textContent = JSON.stringify(j.pack, null, 2);
  } else {
    $('pubOut').textContent = JSON.stringify(j, null, 2);
  }
}

function copyPackField(field) {
  if (!latestPublishPack?.[field]) return;
  navigator.clipboard?.writeText(latestPublishPack[field]);
}
</script>
</body>
</html>`;
}

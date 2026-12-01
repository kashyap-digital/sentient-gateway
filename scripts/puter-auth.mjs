/**
 * Puter.js Auth Token Helper
 *
 * Puter.js uses a "User-Pays" model: no per-model API keys. One Puter account
 * (free to create) gives access to 957 chat models — GPT-6, Claude Opus/Sonnet 5,
 * Gemini 4, Grok, DeepSeek V4, Kimi K3.1, GLM 5.3, Qwen 3.8, and more.
 *
 * This script starts a tiny local server, opens the Puter sign-in page in your
 * browser, and captures the auth token when sign-in completes. The token is then
 * saved to .secrets.local.json so you can paste it into your gateway.
 *
 * Usage:
 *   node scripts/puter-auth.mjs
 *
 * After you get the token, add it to the gateway with:
 *   POST /v1/admin/keys  {"provider": "puter", "keys": ["<token>"]}
 * or paste it in the dashboard at /dashboard (provider: puter).
 *
 * Note: the token belongs to your Puter account. It is how Puter knows whose
 * free allowance to use. Keep it private.
 */

import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SECRETS = join(__dirname, '..', '.secrets.local.json');
const PORT = 8788;

const HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Puter Auth Token</title>
<script src="https://js.puter.com/v2/"></script>
<style>
  body { font-family: system-ui, sans-serif; background:#0b1020; color:#e6ecff; margin:0; padding:24px; }
  .card { max-width:520px; margin:0 auto; background:#131a2e; border:1px solid #232d4b; border-radius:14px; padding:22px; }
  h1 { font-size:1.2rem; margin:0 0 4px; }
  p.sub { color:#8b99c2; font-size:.88rem; margin:0 0 18px; }
  button { width:100%; padding:13px; border:0; border-radius:9px; background:#088ef0; color:#fff; font-weight:600; font-size:1rem; cursor:pointer; }
  button:disabled { opacity:.5; }
  textarea { width:100%; height:88px; margin-top:14px; border-radius:9px; border:1px solid #232d4b; background:#0a0f1d; color:#e6ecff; padding:10px; font-family:monospace; font-size:.8rem; box-sizing:border-box; }
  .row { display:flex; gap:8px; margin-top:10px; }
  .row button { flex:1; }
  .ok { color:#22c55e; font-size:.85rem; margin-top:10px; }
  .err { color:#ef4444; font-size:.85rem; margin-top:10px; }
</style>
</head>
<body>
<div class="card">
  <h1>Get your Puter.js AI token</h1>
  <p class="sub">Free account &rarr; 957 AI models (GPT-6, Claude Opus 5.5, Gemini 4, Grok 4.3, DeepSeek V4, Kimi K3.1...)</p>
  <button id="signin">Sign in / Create free account</button>
  <textarea id="tok" placeholder="Your auth token will appear here after sign-in" readonly></textarea>
  <div class="row">
    <button id="copy" style="background:#1e2947">Copy token</button>
    <button id="save" style="background:#22c55e">Save to gateway</button>
  </div>
  <div id="msg"></div>
</div>
<script>
const $ = id => document.getElementById(id);

$('signin').onclick = async () => {
  $('msg').textContent = 'Opening sign-in window...';
  try {
    const res = await puter.auth.signIn();
    if (res?.token) {
      $('tok').value = res.token;
      $('msg').innerHTML = '<span class="ok">Signed in as ' + (res.user?.username || res.user?.email || 'user') + ' — token captured.</span>';
    } else {
      $('msg').innerHTML = '<span class="err">Signed in but no token returned: ' + JSON.stringify(res) + '</span>';
    }
  } catch (e) {
    $('msg').innerHTML = '<span class="err">' + (e?.msg || e?.message || JSON.stringify(e)) + '</span>';
  }
};

$('copy').onclick = async () => {
  if (!$('tok').value) return;
  await navigator.clipboard.writeText($('tok').value);
  $('msg').innerHTML = '<span class="ok">Copied to clipboard.</span>';
};

$('save').onclick = async () => {
  if (!$('tok').value) return;
  const r = await fetch('/token', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ token: $('tok').value }) });
  const j = await r.json();
  $('msg').innerHTML = '<span class="ok">' + (j.message || 'Saved.') + '</span>';
};

// If already signed in from a previous visit, show the token immediately.
if (puter.isSignedIn && puter.isSignedIn()) {
  $('signin').textContent = 'Signed in — capture token';
}
<\/script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
    return;
  }

  if (req.method === 'POST' && req.url === '/token') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const { token } = JSON.parse(body);
        if (typeof token !== 'string' || token.length < 10) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid token' }));
          return;
        }
        let saved = false;
        try {
          const secrets = existsSync(SECRETS) ? JSON.parse(readFileSync(SECRETS, 'utf-8')) : {};
          secrets.puter = secrets.puter || {};
          secrets.puter.authToken = token;
          secrets.puter.savedAt = new Date().toISOString();
          writeFileSync(SECRETS, JSON.stringify(secrets, null, 2));
          saved = true;
        } catch (e) {
          // still succeed so the user can copy the token manually
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: saved
            ? 'Token saved to .secrets.local.json. Now add it to the gateway: POST /v1/admin/keys {"provider":"puter","keys":["<token>"]}'
            : 'Could not write .secrets.local.json. Copy the token from the box above and add it manually.'
        }));
        console.log('\n=== PUTER TOKEN ===');
        console.log(token);
        console.log('Saved:', saved, '->', SECRETS);
        console.log('====================\n');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad request' }));
      }
    });
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Puter auth helper running.');
  console.log(`Open this URL in your phone browser:\n\n    http://localhost:${PORT}\n`);
  console.log('(On the phone itself http://localhost works. From another device use the phone LAN IP.)');
  console.log('Waiting for sign-in...\n');
});
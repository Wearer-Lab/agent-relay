// Agent Relay Cloud Command Center PWA & Account Auth Views.
// Matches the exact official design system of lib/dashboard/pwa.html & dashboard.css:
// black canvas (#000), floating cards, Bubbledot display headings, Inter prose, monospace data,
// dark/light toggle, 6-view navigation rail (mobile bottom bar), gauges, strips, and radio log.

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const SHARED_FONTS_AND_TOKENS = `
@font-face {
  font-family: "Bubbledot";
  src: url("/assets/fonts/BubbledotICG-FinePos.woff2") format("woff2");
  font-weight: 400; font-style: normal; font-display: swap;
}
@font-face {
  font-family: "Inter";
  src: url("/assets/fonts/Inter-latin.woff2") format("woff2");
  font-weight: 100 900; font-style: normal; font-display: swap;
}
:root {
  color-scheme: dark;
  --font-sans: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-display: "Bubbledot", ui-monospace, "SFMono-Regular", monospace;
  --font-mono: ui-monospace, "SFMono-Regular", "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --bg: #000000; --panel: #0b0b0c; --panel-2: #131316; --strip: #101012;
  --bar: rgba(9, 9, 10, .86); --ink: #ffffff; --ink-soft: #c8c8c8; --muted: #8e8e96; --dim: #616168;
  --line: rgba(255, 255, 255, .10); --line-strong: rgba(255, 255, 255, .22);
  --live: #4fe3a2; --live-bg: #0c2a1f; --live-ink: #86f1c3;
  --amber: #ffb240; --amber-ink: #ffc266; --amber-bg: #2e2210;
  --alert: #ff6a58; --alert-bg: #2e1210; --alert-ink: #ff9a8c;
  --cyan: #5cc8ff; --cyan-bg: #06232f; --cyan-ink: #8fd9ff;
  --on-solid: #08100e;
  --shadow: 0 1px 2px rgba(255,255,255,.03), 0 20px 40px -28px rgba(0,0,0,.95);
  --shadow-lift: 0 1px 2px rgba(255,255,255,.04), 0 28px 56px -30px rgba(0,0,0,1);
  --bar-h: 68px; --rail-w: 236px;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f6f6f7; --panel: #ffffff; --panel-2: #f0f0f2; --strip: #fbfbfc;
  --bar: rgba(246, 246, 247, .88); --ink: #0b0b0c; --ink-soft: #34343a; --muted: #5e5e66; --dim: #86868f;
  --line: rgba(0, 0, 0, .10); --line-strong: rgba(0, 0, 0, .20);
  --live: #0a7650; --live-bg: #cfe8d8; --live-ink: #05452e;
  --amber: #a35800; --amber-ink: #7a4200; --amber-bg: #f5d9a8;
  --alert: #b3261b; --alert-bg: #f5cdc5; --alert-ink: #7d160e;
  --cyan: #0a6590; --cyan-bg: #cde3ee; --cyan-ink: #064866;
  --on-solid: #fffdf4;
  --shadow: 0 1px 2px rgba(0,0,0,.04), 0 16px 34px -24px rgba(0,0,0,.45);
  --shadow-lift: 0 1px 2px rgba(0,0,0,.05), 0 24px 48px -26px rgba(0,0,0,.5);
}
* { box-sizing: border-box; }
body {
  margin: 0; min-height: 100vh; color: var(--ink); font: 15px/1.6 var(--font-sans);
  background-color: var(--bg);
  background-image:
    radial-gradient(70% 46% at 82% -10%, rgba(255,255,255,.05), transparent 70%),
    radial-gradient(60% 40% at 6% 4%, rgba(255,255,255,.035), transparent 72%);
}
button, input, select, textarea { font: inherit; color: inherit; }
button, select, input[type=text], input[type=search], textarea {
  border: 1px solid var(--line-strong); border-radius: 999px; background: var(--panel);
}
textarea { border-radius: 14px; padding: 10px 14px; width: 100%; font: 13.5px/1.5 var(--font-sans); resize: vertical; }
input[type=text], input[type=search] { padding: 9px 14px; font: 13px/1.3 var(--font-mono); width: 100%; min-width: 0; }
input:focus, select:focus, textarea:focus { outline: 2px solid var(--cyan); outline-offset: 1px; }
button {
  cursor: pointer; background: transparent;
  font: 600 11.5px/1.2 var(--font-sans); letter-spacing: .06em; text-transform: uppercase; padding: 9px 15px;
  transition: background .15s, border-color .15s, transform .12s;
}
button:hover { background: var(--panel-2); border-color: var(--ink); }
button:active { transform: translateY(1px); }
.btn-primary { background: var(--ink); color: var(--bg); border-color: var(--ink); }
.btn-primary:hover { background: var(--ink); color: var(--bg); opacity: .9; }
.btn-live { border-color: var(--live); color: var(--live-ink); background: var(--live-bg); }
.btn-live:hover { background: var(--live); color: var(--on-solid); }
.btn-danger { border-color: var(--alert); color: var(--alert-ink); background: var(--alert-bg); }
.btn-danger:hover { background: var(--alert); color: var(--on-solid); }
.btn-sm { padding: 5px 11px; font-size: 10.5px; }
code, pre { font-family: var(--font-mono); }
code { font-size: 12px; padding: 2px 7px; background: var(--panel-2); border: 1px solid var(--line); border-radius: 7px; }
.cmd-wrap { position: relative; margin-top: 8px; }
.cmd-wrap pre.cmd { margin-top: 0; }
pre.cmd {
  margin: 8px 0 0; padding: 12px 76px 12px 14px; border-radius: 12px;
  background: var(--strip); border: 1px solid var(--line-strong);
  font: 12px/1.55 var(--font-mono); color: var(--ink-soft);
  overflow-x: auto; white-space: pre-wrap; word-break: break-all;
}
.copy-btn {
  position: absolute; top: 8px; right: 8px; z-index: 2;
  padding: 4px 10px; border-radius: 999px;
  font: 600 10px/1 var(--font-mono); letter-spacing: .06em; text-transform: uppercase;
  background: var(--panel); color: var(--ink-soft); border: 1px solid var(--line-strong);
}
.copy-btn:hover { border-color: var(--ink); color: var(--ink); }
.copy-btn[data-state="done"] { border-color: var(--live); color: var(--live-ink); background: var(--live-bg); }
.copy-btn.inline { position: static; margin-left: 8px; }
.chip {
  display: inline-flex; align-items: center; gap: 5px;
  font: 500 11px/1.5 var(--font-mono); padding: 2px 9px;
  border: 1px solid var(--line-strong); border-radius: 999px; color: var(--muted);
}
.chip.ok { color: var(--live-ink); border-color: var(--live); background: var(--live-bg); }
.chip.cyan { color: var(--cyan-ink); border-color: var(--cyan); background: var(--cyan-bg); }
.chip.warn { color: var(--amber-ink); border-color: var(--amber); background: var(--amber-bg); }
.chip.alert { color: var(--alert-ink); border-color: var(--alert); background: var(--alert-bg); }
`;

export function renderLoginPage({ origin, nextPath = '', githubEnabled = true, googleEnabled = false }) {
  const nextQuery = nextPath ? `?next=${encodeURIComponent(nextPath)}` : '';
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign in · Agent Relay Cloud</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
${SHARED_FONTS_AND_TOKENS}
.wrap { min-height: 100vh; display: grid; place-items: center; padding: 28px 18px; }
.grid { width: 100%; max-width: 920px; display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 18px; }
.card {
  background: var(--panel); border: 1px solid var(--line-strong); border-radius: 20px;
  padding: 26px; display: grid; gap: 14px; align-content: start; box-shadow: var(--shadow);
}
.brand { display: flex; align-items: center; gap: 12px; text-decoration: none; color: var(--ink); margin-bottom: 4px; }
.brand-mark { width: 36px; height: 36px; border-radius: 10px; background: #fff; padding: 5px; display: grid; place-items: center; }
.brand-mark img { width: 100%; height: 100%; display: block; }
.kicker { font: 600 10.5px var(--font-sans); letter-spacing: .2em; text-transform: uppercase; color: var(--cyan-ink); margin: 0; }
h1 { margin: 0; font: 400 28px/1.2 var(--font-display); }
h2 { margin: 0; font: 600 18px/1.3 var(--font-sans); letter-spacing: -.01em; }
p { margin: 0; color: var(--ink-soft); font-size: 14px; line-height: 1.55; }
a.cta {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  padding: 12px 16px; border-radius: 999px; background: var(--ink); color: var(--bg);
  text-decoration: none; font: 600 12px/1 var(--font-sans); text-transform: uppercase; letter-spacing: .08em;
}
a.cta:hover { opacity: .9; }
a.cta.alt { background: transparent; color: var(--ink); border: 1px solid var(--line-strong); }
a.cta.alt:hover { background: var(--panel-2); border-color: var(--ink); }
ul.pts { margin: 0; padding: 0 0 0 18px; color: var(--muted); font-size: 13px; display: grid; gap: 6px; }
.foot-back { text-align: center; margin-top: 18px; font: 12px var(--font-mono); color: var(--muted); }
.foot-back a { color: var(--ink-soft); text-decoration: none; border-bottom: 1px solid var(--line-strong); }
</style>
</head>
<body>
<div class="wrap">
  <div style="width:100%;max-width:920px">
    <a class="brand" href="/">
      <span class="brand-mark"><img src="/assets/logo.svg" alt=""></span>
      <span style="font:600 15px var(--font-sans)">Agent Relay <span style="color:var(--muted);font:11px var(--font-mono);margin-left:6px">v2.0</span></span>
    </a>
    <div class="grid">
      <section class="card" aria-labelledby="cloud-h">
        <p class="kicker">Option 1 · Cloud Workspace</p>
        <h1 id="cloud-h">Sign in to Cloud</h1>
        <p>Get your own isolated workspace at <code>${esc(origin)}/u/&lt;id&gt;</code> with the full Command Center PWA, external agent bridge, and room-by-room Team collaboration.</p>
        ${githubEnabled ? `<a class="cta" href="/auth/github${nextQuery}">Continue with GitHub</a>` : ''}
        ${googleEnabled ? `<a class="cta alt" href="/auth/google${nextQuery}">Continue with Google</a>` : `<a class="cta alt" href="/auth/google${nextQuery}">Continue with Google</a>`}
        <ul class="pts">
          <li>Physically isolated SQLite Durable Object per account (<code>u:&lt;id&gt;</code>)</li>
          <li>HKDF-SHA256 + AES-256-GCM encryption at rest</li>
          <li>Connect Claude, ChatGPT, Meta Muse &amp; Grokbot with 6-char pairing codes</li>
          <li>Invite teammates room-by-room, with zero access to your private rooms</li>
        </ul>
      </section>
      <section class="card" aria-labelledby="local-h">
        <p class="kicker">Option 2 · 100% Local-First</p>
        <h2 id="local-h">Run locally with zero account</h2>
        <p>Keep every room, message, and claim strictly on <code>127.0.0.1</code> in your local SQLite WAL database. No login or cloud needed.</p>
        <pre class="cmd">npx @wearer-haitch/agent-relay@latest dashboard</pre>
        <p style="font-size:13px;color:var(--muted)">Or link your local machine to your Cloud Workspace later:</p>
        <pre class="cmd">agent-relay dashboard --control --hub ${esc(new URL(origin).host)}</pre>
        <a class="cta alt" href="/start/">Read full local install guide →</a>
      </section>
    </div>
    <p class="foot-back"><a href="/">← Back to relay.next-notes.com</a></p>
  </div>
</div>
<script>
(function(){
  function copyText(t,b){
    var ok=function(){b.textContent='Copied';b.dataset.state='done';setTimeout(function(){b.textContent='Copy';delete b.dataset.state;},1600);};
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(ok).catch(function(){});return;}
    try{var a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();document.execCommand('copy');a.remove();ok();}catch(e){}
  }
  document.querySelectorAll('pre.cmd').forEach(function(pre){
    var wrap=document.createElement('div');wrap.className='cmd-wrap';
    pre.parentNode.insertBefore(wrap,pre);wrap.appendChild(pre);
    var b=document.createElement('button');b.type='button';b.className='copy-btn';b.textContent='Copy';b.setAttribute('aria-label','Copy command');
    b.addEventListener('click',function(){copyText(pre.textContent.trim(),b);});
    wrap.appendChild(b);
  });
})();
</script>
</body>
</html>`;
}

export function renderForbiddenPage({ requestedTenantId, ownTenantId, login }) {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Workspace Isolated · Agent Relay</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
${SHARED_FONTS_AND_TOKENS}
body { display: grid; place-items: center; padding: 24px; }
.card { max-width: 480px; width: 100%; background: var(--panel); border: 1px solid var(--alert); border-radius: 20px; padding: 26px; display: grid; gap: 14px; }
h1 { margin: 0; font: 400 26px/1.2 var(--font-display); color: var(--alert-ink); }
p { margin: 0; color: var(--ink-soft); font-size: 14px; }
a.cta { display: inline-block; text-align: center; padding: 11px 16px; border-radius: 999px; background: var(--ink); color: var(--bg); text-decoration: none; font: 600 12px var(--font-sans); text-transform: uppercase; letter-spacing: .08em; }
</style>
</head>
<body>
<main class="card">
  <h1>Workspace Access Denied (403)</h1>
  <p>Signed in as <code>${esc(login)}</code> (<code>/u/${esc(ownTenantId)}</code>). Workspace <code>/u/${esc(requestedTenantId)}</code> belongs to a different isolated tenant.</p>
  <p style="color:var(--muted);font-size:13px">To collaborate with a teammate on a specific project, ask them for a single-room Team Invite link.</p>
  <a class="cta" href="/u/${esc(ownTenantId)}">Go to my workspace</a>
</main>
</body>
</html>`;
}

export function renderJoinPage({ origin, teamId, roomAlias, inviteToken, session }) {
  const safeNext = `/join?team=${encodeURIComponent(teamId)}&room=${encodeURIComponent(roomAlias)}&invite=${encodeURIComponent(inviteToken)}`;
  const isAuthed = Boolean(session?.tenantId);
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Join Team Room · Agent Relay</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
${SHARED_FONTS_AND_TOKENS}
body { display: grid; place-items: center; padding: 24px; }
.card { max-width: 500px; width: 100%; background: var(--panel); border: 1px solid var(--line-strong); border-radius: 20px; padding: 28px; display: grid; gap: 14px; box-shadow: var(--shadow); }
h1 { margin: 0; font: 400 28px/1.2 var(--font-display); }
p { margin: 0; color: var(--ink-soft); font-size: 14px; }
.meta { display: flex; flex-wrap: wrap; gap: 8px; }
.status-msg { font: 13px var(--font-mono); padding: 10px 14px; border-radius: 12px; display: none; }
.status-msg.err { display: block; background: var(--alert-bg); color: var(--alert-ink); border: 1px solid var(--alert); }
.status-msg.ok { display: block; background: var(--live-bg); color: var(--live-ink); border: 1px solid var(--live); }
a.cta { display: block; text-align: center; padding: 12px 16px; border-radius: 999px; background: var(--ink); color: var(--bg); text-decoration: none; font: 600 12px var(--font-sans); text-transform: uppercase; letter-spacing: .08em; }
</style>
</head>
<body>
<main class="card">
  <span class="chip cyan">Room-Scoped Team Invite</span>
  <h1>Join <code>${esc(teamId)}/${esc(roomAlias)}</code></h1>
  <p>You have been invited to collaborate in this single AES-256-GCM encrypted shared room. Your personal rooms and private agents stay completely isolated.</p>
  <div class="meta">
    <span class="chip">Team: ${esc(teamId)}</span>
    <span class="chip">Room: ${esc(roomAlias)}</span>
    ${isAuthed ? `<span class="chip ok">Signed in: ${esc(session.login)}</span>` : '<span class="chip warn">Sign-in required</span>'}
  </div>
  <div id="statusBox" class="status-msg"></div>
  ${
    isAuthed
      ? `<button id="acceptBtn" class="btn-primary" type="button">Accept Invite &amp; Open Room</button>
         <a href="/u/${esc(session.tenantId)}" style="text-align:center;color:var(--muted);font:12px var(--font-mono)">Cancel and go to my workspace</a>`
      : `<a class="cta" href="/login?next=${encodeURIComponent(safeNext)}">Sign in to accept invite</a>`
  }
</main>
${
  isAuthed
    ? `<script>
document.getElementById('acceptBtn').addEventListener('click', async function() {
  const btn = this;
  const box = document.getElementById('statusBox');
  btn.disabled = true;
  btn.textContent = 'Joining room...';
  try {
    const res = await fetch('/api/cloud/teams/${encodeURIComponent(teamId)}/rooms/${encodeURIComponent(roomAlias)}/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invite_token: ${JSON.stringify(inviteToken)}, display_name: ${JSON.stringify(session.login)} })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || 'Could not redeem invite');
    box.className = 'status-msg ok';
    box.textContent = 'Joined room as ' + data.role + '! Redirecting to your Command Center...';
    setTimeout(() => { location.href = '/u/${esc(session.tenantId)}#team'; }, 700);
  } catch (err) {
    box.className = 'status-msg err';
    box.textContent = err.message;
    btn.disabled = false;
    btn.textContent = 'Accept Invite & Open Room';
  }
});
</script>`
    : ''
}
</body>
</html>`;
}

export function renderCloudPwa({ origin, tenantId, login, provider }) {
  const host = new URL(origin).host;
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#000000">
<title>Agent Relay · Cloud Command Center (${esc(login)})</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
${SHARED_FONTS_AND_TOKENS}
.shell { display: grid; grid-template-columns: var(--rail-w) minmax(0, 1fr); grid-template-rows: auto 1fr; min-height: 100vh; }
.bar {
  grid-column: 1 / -1; position: sticky; top: 0; z-index: 30; display: flex; align-items: center; gap: 14px; flex-wrap: wrap;
  min-height: var(--bar-h); padding: 10px 20px; background: var(--bar);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); border-bottom: 1px solid var(--line);
}
.brand { display: flex; align-items: center; gap: 11px; color: var(--ink); text-decoration: none; }
.brand-mark { width: 36px; height: 36px; border-radius: 11px; background: #fff; padding: 5px; display: grid; place-items: center; }
.brand-mark img { width: 100%; height: 100%; display: block; }
.brand-text { display: grid; line-height: 1.15; }
.brand-text b { font: 600 14.5px var(--font-sans); letter-spacing: -.02em; }
.brand-text i { font: normal 10px var(--font-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--cyan-ink); margin-top: 2px; }
.rooms { position: relative; min-width: 0; max-width: 100%; }
.rooms summary {
  list-style: none; display: inline-flex; align-items: center; gap: 10px; cursor: pointer;
  padding: 7px 14px; border: 1px solid var(--line-strong); border-radius: 999px; background: var(--panel);
  max-width: min(360px, 60vw); transition: border-color .15s, background .15s;
}
.rooms summary::-webkit-details-marker { display: none; }
.rooms summary:hover { border-color: var(--ink); background: var(--panel-2); }
.rooms .k { font: 600 10px var(--font-sans); letter-spacing: .16em; text-transform: uppercase; color: var(--muted); }
.rooms .room-name { font: 500 12.5px var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; }
.rooms .caret { width: 7px; height: 7px; border-right: 1.5px solid var(--muted); border-bottom: 1.5px solid var(--muted); transform: rotate(45deg) translateY(-2px); flex: none; }
.rooms[open] .caret { transform: rotate(-135deg) translateY(-1px); }
.rooms-panel {
  position: absolute; top: calc(100% + 8px); left: 0; z-index: 45;
  width: min(400px, calc(100vw - 24px)); background: var(--panel);
  border: 1px solid var(--line-strong); border-radius: 18px; box-shadow: var(--shadow-lift); overflow: hidden;
}
.rooms-head {
  margin: 0; padding: 12px 16px; display: flex; justify-content: space-between; align-items: center; gap: 8px;
  border-bottom: 1px solid var(--line); font: 600 10.5px var(--font-mono); text-transform: uppercase; letter-spacing: .1em; color: var(--muted);
}
.rooms-search { padding: 10px 12px; border-bottom: 1px solid var(--line); background: var(--panel); }
.rooms-search input { width: 100%; padding: 8px 13px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--panel-2); color: var(--ink); font: 12.5px/1.3 var(--font-mono); }
.rooms-search input:focus { border-color: var(--cyan); outline: none; }
.projects { max-height: 320px; overflow-y: auto; display: grid; gap: 4px; padding: 8px; }
.project-choice {
  width: 100%; display: grid; gap: 3px; text-align: left; padding: 10px 12px; border-radius: 12px;
  border: 1px solid transparent; background: transparent; text-transform: none; letter-spacing: 0; font-weight: 400;
}
.project-choice:hover { background: var(--panel-2); border-color: var(--line-strong); }
.project-choice[aria-pressed="true"] { background: var(--strip); border-color: var(--cyan); }
.project-choice strong { font: 600 13px var(--font-mono); color: var(--ink); }
.project-choice .path { font: 11.5px var(--font-mono); color: var(--muted); }
.voice-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 38px; height: 38px; padding: 0; border-radius: 999px; flex: 0 0 auto;
  background: var(--panel); color: var(--ink-soft); border: 1px solid var(--line-strong);
  user-select: none; -webkit-user-select: none; touch-action: none;
  transition: border-color .15s, color .15s, background .15s, box-shadow .15s, transform .12s;
}
.voice-btn:hover { border-color: var(--cyan); color: var(--cyan-ink); }
.voice-btn.recording {
  background: var(--alert-bg); color: var(--alert-ink); border-color: var(--alert);
  box-shadow: 0 0 0 4px rgba(255,106,88,.25); transform: scale(1.06);
  animation: mic-pulse 1.1s ease-in-out infinite;
}
@keyframes mic-pulse {
  0%, 100% { box-shadow: 0 0 0 3px rgba(255,106,88,.28); }
  50% { box-shadow: 0 0 0 7px rgba(255,106,88,.12); }
}
.voice-live {
  display: flex; align-items: center; gap: 10px;
  padding: 9px 14px; border-radius: 12px; background: var(--strip); border: 1px solid var(--alert);
  font: 12.5px/1.45 var(--font-mono); color: var(--ink);
}
.voice-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--alert); flex: none; animation: mic-dot 1s ease-in-out infinite; }
@keyframes mic-dot { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
.voice-live .voice-interim { color: var(--muted); font-style: italic; }
.bar-end { margin-left: auto; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.zulu { font: 500 13px var(--font-mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.conn { display: inline-flex; align-items: center; gap: 7px; font: 600 10.5px var(--font-sans); letter-spacing: .12em; text-transform: uppercase; color: var(--live-ink); }
.conn::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--live); }
.user-pill { font: 500 11.5px var(--font-mono); padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--panel); color: var(--ink-soft); }

.rail {
  position: sticky; top: var(--bar-h); align-self: start; height: calc(100vh - var(--bar-h));
  padding: 20px 14px; border-right: 1px solid var(--line); display: flex; flex-direction: column; gap: 14px;
}
.rail-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.rail-list a {
  width: 100%; display: flex; align-items: center; gap: 10px; border-radius: 999px; padding: 10px 13px;
  font-size: 13.5px; font-weight: 500; color: var(--muted); text-decoration: none; transition: background .15s, color .15s;
}
.rail-list a:hover { background: var(--panel-2); color: var(--ink); }
.rail-list a.on { background: var(--ink); color: var(--bg); }
.rail-list .n { display: inline-grid; place-items: center; width: 21px; height: 21px; border-radius: 50%; background: var(--panel-2); font: 500 11px var(--font-mono); color: var(--muted); flex: none; }
.rail-list a.on .n { background: rgba(128,128,128,.22); color: var(--bg); }
.rail-list .lbl { flex: 1; }
.cnt { font: 500 10.5px var(--font-mono); padding: 2px 7px; border-radius: 999px; background: var(--panel-2); color: var(--ink); border: 1px solid var(--line-strong); }
.rail-note { margin: auto 0 0; font: 11px/1.6 var(--font-mono); color: var(--muted); }

main { min-width: 0; padding: 26px 30px 56px; max-width: 1460px; width: 100%; }
.view-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 20px; }
.kicker { margin: 0 0 5px; display: flex; align-items: center; gap: 9px; font: 600 10.5px var(--font-sans); letter-spacing: .2em; text-transform: uppercase; color: var(--muted); }
.kicker::before { content: ''; width: 20px; height: 1px; background: var(--cyan); }
h1 { margin: 0; font: 400 clamp(26px, 3.4vw, 42px)/1.2 var(--font-display); }
h2 { margin: 0; font: 600 11.5px/1.3 var(--font-sans); letter-spacing: .16em; text-transform: uppercase; color: var(--muted); display: flex; align-items: center; gap: 8px; }
h2::before { content: ''; width: 7px; height: 7px; border-radius: 2px; background: var(--cyan); flex: none; }
.gauges { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 12px; margin-bottom: 18px; }
.gauge {
  display: grid; gap: 3px; text-align: left; padding: 16px 18px; background: var(--panel);
  border: 1px solid var(--line); border-radius: 18px; box-shadow: var(--shadow); cursor: pointer;
  text-transform: none; letter-spacing: 0; font-weight: 400;
}
.gauge:hover { border-color: var(--line-strong); background: var(--panel); }
.g-label { font: 600 10px var(--font-sans); letter-spacing: .16em; text-transform: uppercase; color: var(--muted); }
.gauge strong { font: 500 clamp(26px, 2.8vw, 36px)/1.15 var(--font-mono); margin-top: 4px; }
.g-sub { font: 11px var(--font-mono); color: var(--muted); }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; padding: 18px 20px; box-shadow: var(--shadow); margin-bottom: 16px; }
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.row .grow { flex: 1 1 200px; }
.list { display: grid; gap: 10px; }
.item {
  padding: 13px 15px; border-radius: 14px; background: var(--strip); border: 1px solid var(--line);
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
}
.item strong { font: 600 13.5px var(--font-mono); }
.item p { margin: 3px 0 0; font-size: 13px; color: var(--muted); }
.msg-item {
  padding: 13px 16px; border-top: 1px solid var(--line); border-left: 2px solid var(--line-strong);
  display: grid; gap: 4px;
}
.msg-item:hover { background: var(--strip); border-left-color: var(--cyan); }
.msg-head { display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: baseline; font: 12px var(--font-mono); }
.msg-from { color: var(--amber-ink); font-weight: 600; }
.msg-body { margin: 0; font-size: 14.5px; color: var(--ink); white-space: pre-wrap; word-break: break-word; }
.empty { margin: 0; padding: 22px; color: var(--muted); font-style: italic; border: 1px dashed var(--line-strong); border-radius: 14px; text-align: center; }
.code-box {
  padding: 14px 16px; border-radius: 14px; background: var(--live-bg); border: 1px solid var(--live);
  color: var(--live-ink); font: 600 16px/1.4 var(--font-mono); letter-spacing: .06em; word-break: break-all;
}
.toast {
  position: fixed; right: 20px; bottom: 20px; z-index: 60; padding: 11px 16px; border-radius: 999px;
  background: var(--panel); border: 1px solid var(--live); color: var(--live-ink);
  font: 500 12px var(--font-mono); box-shadow: var(--shadow-lift);
}
.toast.err { border-color: var(--alert); color: var(--alert-ink); background: var(--alert-bg); }
[hidden] { display: none !important; }
@media (max-width: 860px) {
  .shell { grid-template-columns: minmax(0, 1fr); }
  .zulu { display: none; }
  .rail {
    position: fixed; z-index: 40; left: 0; right: 0; bottom: 0; top: auto; height: auto;
    padding: 4px 4px env(safe-area-inset-bottom); border-right: 0; border-top: 1px solid var(--line-strong);
    background: var(--bar); -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
  }
  .rail-list { grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 2px; }
  .rail-list a { flex-direction: column; gap: 2px; padding: 9px 2px 7px; font-size: 10.5px; text-align: center; }
  .rail-list .n, .rail-list .cnt, .rail-note { display: none; }
  main { padding: 18px 14px 90px; }
}
</style>
</head>
<body>
<div class="shell">
  <header class="bar">
    <a class="brand" href="#overview">
      <span class="brand-mark"><img src="/assets/logo.svg" alt=""></span>
      <span class="brand-text"><b>Agent Relay</b><i>Cloud Tower</i></span>
    </a>
    <details id="rooms-menu" class="rooms">
      <summary><span class="k">Room</span><span id="room-name" class="room-name">No rooms yet</span><span class="caret" aria-hidden="true"></span></summary>
      <div class="rooms-panel">
        <p class="rooms-head"><span>Workspace rooms</span><span id="projects-count">0 rooms</span></p>
        <div class="rooms-search"><input id="rooms-search" type="search" placeholder="Search rooms..." autocomplete="off" aria-label="Search workspace rooms"></div>
        <div id="projects" class="projects"><p class="empty">No rooms yet.</p></div>
      </div>
    </details>
    <div class="bar-end">
      <span class="zulu" id="zulu">--:--:-- UTC</span>
      <span class="conn" id="connPill">Isolated</span>
      <span class="user-pill" title="Workspace /u/${esc(tenantId)}">@${esc(login)} · /u/${esc(tenantId.slice(0, 8))}</span>
      <button id="refreshBtn" type="button" class="btn-sm">Sync</button>
      <button id="themeBtn" type="button" class="btn-sm">Light</button>
      <a href="/auth/logout" style="text-decoration:none"><button type="button" class="btn-sm">Sign out</button></a>
    </div>
  </header>

  <nav class="rail" aria-label="Workspace sections">
    <ol class="rail-list">
      <li><a href="#overview" data-view="overview" class="on"><span class="n">1</span><span class="lbl">Overview</span></a></li>
      <li><a href="#rooms" data-view="rooms"><span class="n">2</span><span class="lbl">Rooms</span><span class="cnt" id="cnt-rooms">0</span></a></li>
      <li><a href="#messages" data-view="messages"><span class="n">3</span><span class="lbl">Messages</span><span class="cnt" id="cnt-msgs">0</span></a></li>
      <li><a href="#external" data-view="external"><span class="n">4</span><span class="lbl">External AI</span><span class="cnt" id="cnt-grants">0</span></a></li>
      <li><a href="#team" data-view="team"><span class="n">5</span><span class="lbl">Team Rooms</span><span class="cnt" id="cnt-teams">0</span></a></li>
      <li><a href="#connect" data-view="connect"><span class="n">6</span><span class="lbl">Connect</span></a></li>
    </ol>
    <p class="rail-note">
      Workspace: <code>/u/${esc(tenantId)}</code><br>
      Auth: ${esc(provider)} · AES-256-GCM<br>
      Keys: <code>1</code>–<code>6</code> views
    </p>
  </nav>

  <main id="main">
    <section class="view" id="view-overview">
      <div class="view-head">
        <div>
          <p class="kicker">Isolated HubDO · u:${esc(tenantId)}</p>
          <h1>Cloud Command Center</h1>
        </div>
        <div class="row">
          <button type="button" class="btn-primary" data-go="team">+ New Team Room</button>
          <button type="button" data-go="external">Pair External Agent</button>
          <button type="button" data-go="connect">Connect Local Machine</button>
        </div>
      </div>

      <div class="gauges">
        <button class="gauge" type="button" data-go="connect"><span class="g-label">Machines</span><strong id="g-machines">0</strong><span class="g-sub" id="g-machines-sub">0 online</span></button>
        <button class="gauge" type="button" data-go="rooms"><span class="g-label">Rooms</span><strong id="g-rooms">0</strong><span class="g-sub" id="g-rooms-sub">local + team</span></button>
        <button class="gauge" type="button" data-go="team"><span class="g-label">Team Rooms</span><strong id="g-teams">0</strong><span class="g-sub">room-by-room isolated</span></button>
        <button class="gauge" type="button" data-go="external"><span class="g-label">External Grants</span><strong id="g-grants">0</strong><span class="g-sub">Claude · GPT · Muse · Grok</span></button>
        <button class="gauge" type="button" data-go="external"><span class="g-label">Active Pairings</span><strong id="g-pairings">0</strong><span class="g-sub">6-char one-time codes</span></button>
        <button class="gauge" type="button" data-go="messages"><span class="g-label">Room Messages</span><strong id="g-msgs">0</strong><span class="g-sub" id="g-msgs-sub">active room</span></button>
      </div>

      <div class="grid-2">
        <section class="panel">
          <div class="panel-head"><h2>Your Rooms &amp; Machines</h2></div>
          <div id="ov-rooms" class="list"><p class="empty">Loading workspace…</p></div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Recent Audit Activity</h2><span class="chip ok">AES-256-GCM</span></div>
          <div id="ov-audit" class="list"><p class="empty">No recent events yet.</p></div>
        </section>
      </div>
    </section>

    <section class="view" id="view-rooms" hidden>
      <div class="view-head">
        <div>
          <p class="kicker">Mode 1 Local &amp; Mode 2 Shared</p>
          <h1>Rooms &amp; Agents</h1>
        </div>
      </div>
      <section class="panel">
        <div class="panel-head"><h2>Workspace Rooms</h2></div>
        <div id="rooms-list" class="list"><p class="empty">No rooms connected yet.</p></div>
      </section>
      <div class="grid-2">
        <section class="panel">
          <div class="panel-head"><h2>Participants in Active Room</h2><span id="room-mode-chip" class="chip">-</span></div>
          <div id="room-participants" class="list"><p class="empty">Select a room to inspect live agents.</p></div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Tasks in Active Room</h2></div>
          <div id="room-tasks" class="list"><p class="empty">No tasks reported in this room.</p></div>
        </section>
      </div>
    </section>

    <section class="view" id="view-messages" hidden>
      <div class="view-head">
        <div>
          <p class="kicker">Encrypted Room Radio Log</p>
          <h1>Messages</h1>
        </div>
      </div>
      <section class="panel">
        <div class="panel-head"><h2>Send Message to Active Room</h2><span id="msg-room-label" class="chip cyan">Select a room</span></div>
        <form id="msgForm" style="display:grid;gap:10px">
          <div class="row">
            <input id="msgTo" type="text" placeholder="Recipient (* for broadcast or agent-id)" value="*" style="max-width:260px">
            <button id="msgVoiceBtn" class="voice-btn" type="button" aria-label="Hold to dictate message" title="Hold to record voice, release to finish"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/></svg></button>
            <button type="submit" class="btn-primary">Send Message</button>
          </div>
          <textarea id="msgBody" rows="3" placeholder="Coordinate with your local, cloud, or team agents (or hold mic to dictate)..."></textarea>
          <div id="msgVoiceLive" class="voice-live" role="status" aria-live="polite" hidden></div>
        </form>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Room Transcript</h2><button id="reloadMsgsBtn" type="button" class="btn-sm">Refresh</button></div>
        <div id="messages-list"><p class="empty">Select a room to view messages.</p></div>
      </section>
    </section>

    <section class="view" id="view-external" hidden>
      <div class="view-head">
        <div>
          <p class="kicker">Universal External Agent Gateway</p>
          <h1>External Agents</h1>
        </div>
      </div>
      <section class="panel">
        <div class="panel-head"><h2>Mint 6-Character Pairing Code</h2><span class="chip ok">OAuth 2.1 + OpenAPI 3.1</span></div>
        <p style="margin:0 0 12px;color:var(--muted);font-size:13.5px">Connect Claude, ChatGPT (Dots), Meta Muse, or Grokbot to specific rooms. Codes expire in 10 minutes and are single-use.</p>
        <form id="pairForm" class="row">
          <input id="pairRooms" class="grow" type="text" placeholder="Room aliases (comma-separated, blank = all rooms)">
          <select id="pairTier">
            <option value="collaborate">Collaborate (read + write)</option>
            <option value="read-only">Read-Only (observer)</option>
          </select>
          <button type="submit" class="btn-primary">Mint Pairing Code</button>
        </form>
        <div id="pairResult" style="margin-top:12px" hidden></div>
        <div class="grid-2" style="margin-top:14px">
          <div><span class="g-label">MCP Endpoint (Claude / ChatGPT / Grokbot)</span><pre class="cmd">${esc(origin)}/mcp</pre></div>
          <div><span class="g-label">OpenAPI 3.1 Spec (Meta Muse / Custom Actions)</span><pre class="cmd">${esc(origin)}/openapi.json</pre></div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Connected External Agent Grants</h2></div>
        <div id="grants-list" class="list"><p class="empty">No external agents paired yet.</p></div>
      </section>
    </section>

    <section class="view" id="view-team" hidden>
      <div class="view-head">
        <div>
          <p class="kicker">Mode 2 · Strict Room-by-Room Isolation</p>
          <h1>Team Rooms</h1>
        </div>
      </div>
      <div class="grid-2">
        <section class="panel">
          <div class="panel-head"><h2>Create Shared Team Room</h2><span class="chip cyan">RoomDO SQLite</span></div>
          <p style="margin:0 0 12px;color:var(--muted);font-size:13.5px">Each team room runs in its own isolated, AES-256-GCM encrypted Durable Object. Collaborators invited to one room can never see or hop into your other rooms or personal agents.</p>
          <form id="createTeamForm" style="display:grid;gap:10px">
            <input id="newTeamId" type="text" placeholder="Team slug (e.g. acme-eng)" required>
            <input id="newRoomAlias" type="text" placeholder="Room alias (e.g. payments)" required>
            <button type="submit" class="btn-primary">Create &amp; Bind Team Room</button>
          </form>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Join a Teammate's Room</h2></div>
          <p style="margin:0 0 12px;color:var(--muted);font-size:13.5px">Have a one-time invite link or token? Redeem it here to bind only that single shared room into your workspace.</p>
          <form id="joinTeamForm" style="display:grid;gap:10px">
            <div class="row">
              <input id="joinTeamId" class="grow" type="text" placeholder="Team slug" required>
              <input id="joinRoomAlias" class="grow" type="text" placeholder="Room alias" required>
            </div>
            <input id="joinInviteToken" type="text" placeholder="One-time invite token (ar_inv_...)" required>
            <button type="submit" class="btn-live">Redeem Invite &amp; Join</button>
          </form>
        </section>
      </div>

      <section class="panel">
        <div class="panel-head"><h2>Your Shared Team Rooms &amp; Room-Scoped Invites</h2></div>
        <div id="team-rooms-list" class="list"><p class="empty">No shared team rooms yet. Create one above or join via invite.</p></div>
        <div id="inviteResult" style="margin-top:12px" hidden></div>
      </section>

      <section class="panel" id="teamMembersPanel" hidden>
        <div class="panel-head"><h2 id="teamMembersTitle">Room Members</h2></div>
        <div id="team-members-list" class="list"></div>
      </section>
    </section>

    <section class="view" id="view-connect" hidden>
      <div class="view-head">
        <div>
          <p class="kicker">Link Your Local Machine</p>
          <h1>Connect Daemon</h1>
        </div>
      </div>
      <section class="panel">
        <div class="panel-head"><h2>1. Mint Tenant-Bound Daemon Token</h2><span class="chip ok">Outbound-Only WSS</span></div>
        <p style="margin:0 0 12px;color:var(--muted);font-size:13.5px">Your local Rust daemon connects outbound to <code>${esc(host)}</code> with zero inbound ports and zero firewall changes. Solo rooms stay 100% in your local SQLite WAL database.</p>
        <button id="mintDaemonBtn" type="button" class="btn-primary">Generate Daemon Token &amp; CLI Commands</button>
        <div id="daemonTokenBox" style="margin-top:14px" hidden>
          <span class="g-label">Step A · Save token and connect your local daemon automatically</span>
          <pre class="cmd" id="cliLoginCmd"></pre>
          <span class="g-label" style="display:block;margin-top:10px">Step B (optional) · Restart or open local dashboard connected to Cloud</span>
          <pre class="cmd" id="cliDaemonCmd"></pre>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>2. Connected Machines</h2></div>
        <div id="machines-list" class="list"><p class="empty">No local machines connected yet.</p></div>
      </section>
    </section>
  </main>
</div>
<div id="toast" class="toast" hidden></div>

<script>
(function() {
  const ORIGIN = ${JSON.stringify(origin)};
  const TENANT_ID = ${JSON.stringify(tenantId)};
  const LOGIN = ${JSON.stringify(login)};
  const state = { overview: null, activeRoom: '', roomQ: '', snapshot: null };

  function copyText(text, btn) {
    const done = () => {
      if (btn) {
        const prev = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = prev;
        btn.textContent = 'Copied';
        btn.dataset.state = 'done';
        setTimeout(() => { btn.textContent = prev; delete btn.dataset.state; }, 1600);
      }
      toast('Copied to clipboard');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => toast('Copy failed', true));
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    } catch { toast('Copy failed', true); }
  }

  function attachCmdCopyButtons() {
    document.querySelectorAll('pre.cmd').forEach((pre) => {
      if (pre.dataset.hasCopy) return;
      pre.dataset.hasCopy = '1';
      const wrap = document.createElement('div');
      wrap.className = 'cmd-wrap';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'copy-btn';
      b.textContent = 'Copy';
      b.setAttribute('aria-label', 'Copy snippet');
      b.addEventListener('click', () => copyText(pre.textContent.trim(), b));
      wrap.appendChild(b);
    });
  }

  const $ = (id) => document.getElementById(id);
  const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function toast(msg, err = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = err ? 'toast err' : 'toast';
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  function updateClock() {
    const now = new Date();
    $('zulu').textContent = now.toISOString().slice(11, 19) + ' UTC';
  }
  updateClock();
  setInterval(updateClock, 1000);

  // Theme toggle
  const savedTheme = localStorage.getItem('ar-cloud-theme') || 'dark';
  document.documentElement.dataset.theme = savedTheme;
  $('themeBtn').textContent = savedTheme === 'dark' ? 'Light' : 'Dark';
  $('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('ar-cloud-theme', next);
    $('themeBtn').textContent = next === 'dark' ? 'Light' : 'Dark';
  });

  // 6-view navigation
  const views = ['overview', 'rooms', 'messages', 'external', 'team', 'connect'];
  function showView(name) {
    const target = views.includes(name) ? name : 'overview';
    views.forEach((v) => {
      $('view-' + v).hidden = v !== target;
    });
    document.querySelectorAll('.rail-list a').forEach((a) => {
      a.classList.toggle('on', a.dataset.view === target);
    });
    if (location.hash !== '#' + target) history.replaceState(null, '', '#' + target);
    if ((target === 'rooms' || target === 'messages') && state.activeRoom) loadRoomSnapshot(state.activeRoom);
  }
  window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
  document.addEventListener('click', (e) => {
    const go = e.target.closest('[data-go]');
    if (go) showView(go.dataset.go);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input,textarea,select')) return;
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < views.length) showView(views[idx]);
  });

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (!res.ok || data.ok === false) throw new Error(data.error?.message || data.error || ('HTTP ' + res.status));
    return data;
  }

  function renderRoomMenu() {
    const rooms = (state.overview && state.overview.rooms) || [];
    const q = (state.roomQ || '').trim().toLowerCase();
    const shown = q
      ? rooms.filter((r) => [r.room_alias, r.display_name, r.team_id, r.machine_id, r.mode].some((v) => String(v || '').toLowerCase().includes(q)))
      : rooms;
    const active = rooms.find((r) => r.room_alias === state.activeRoom);
    $('room-name').textContent = active ? ((active.mode === 'shared' ? '[TEAM] ' : '') + (active.display_name || active.room_alias)) : (rooms.length ? 'Choose a room' : 'No rooms yet');
    $('projects-count').textContent = q ? (shown.length + ' of ' + rooms.length + ' room' + (rooms.length === 1 ? '' : 's')) : (rooms.length + ' room' + (rooms.length === 1 ? '' : 's'));
    const list = $('projects');
    if (!rooms.length) { list.innerHTML = '<p class="empty">No rooms yet. Create a Team Room or connect your local daemon.</p>'; return; }
    if (!shown.length) { list.innerHTML = '<p class="empty">No rooms match "' + escHtml(state.roomQ.trim()) + '".</p>'; return; }
    list.innerHTML = shown.map((r) => {
      const label = r.display_name || r.room_alias;
      const sub = r.mode === 'shared' ? ('TEAM · ' + (r.team_id || 'shared')) : ('LOCAL · ' + (r.machine_id || 'daemon'));
      const pressed = r.room_alias === state.activeRoom ? 'true' : 'false';
      return '<button type="button" class="project-choice" data-pick-room="' + escHtml(r.room_alias) + '" aria-pressed="' + pressed + '"><strong>' + escHtml(label) + '</strong><span class="path">' + escHtml(sub) + ' · ' + (r.online ? 'online' : 'offline') + '</span></button>';
    }).join('');
  }

  async function loadOverview() {
    try {
      const data = await api('/api/cloud/overview');
      state.quotaPaused = false;
      state.overview = data;
      if (!state.activeRoom && data.rooms.length) {
        state.activeRoom = data.rooms[0].room_alias;
      }
      renderOverview();
      if (state.activeRoom) await loadRoomSnapshot(state.activeRoom);
    } catch (err) {
      if (/exceeded allowed volume|free tier|quota|HTTP 5\d\d/i.test(String(err.message || ''))) {
        state.quotaPaused = true;
      }
      $('ov-rooms').innerHTML = '<p class="empty">Could not load workspace (' + escHtml(err.message) + '). <button type="button" class="btn-sm" data-retry-overview style="margin-left:8px">Retry</button></p>';
      toast(err.message, true);
    }
  }

  function renderOverview() {
    const d = state.overview;
    if (!d) return;
    const onlineMachines = d.machines.filter((m) => m.online).length;
    const teamRooms = d.rooms.filter((r) => r.mode === 'shared');
    const activeGrants = d.grants.filter((g) => !g.revoked_at);

    $('g-machines').textContent = d.machines.length;
    $('g-machines-sub').textContent = onlineMachines + ' online';
    $('g-rooms').textContent = d.rooms.length;
    $('g-rooms-sub').textContent = (d.rooms.length - teamRooms.length) + ' local · ' + teamRooms.length + ' team';
    $('g-teams').textContent = teamRooms.length;
    $('g-grants').textContent = activeGrants.length;
    $('g-pairings').textContent = d.pairings.length;

    $('cnt-rooms').textContent = d.rooms.length;
    $('cnt-grants').textContent = activeGrants.length;
    $('cnt-teams').textContent = teamRooms.length;

    renderRoomMenu();

    // Overview rooms
    $('ov-rooms').innerHTML = d.rooms.length
      ? d.rooms.map((r) => \`
        <div class="item">
          <div>
            <strong>\${escHtml(r.room_alias)}</strong>
            <p>\${r.mode === 'shared' ? 'Team Room (' + escHtml(r.team_id || '') + ')' : 'Machine: ' + escHtml(r.machine_id)}</p>
          </div>
          <div class="row">
            <span class="chip \${r.mode === 'shared' ? 'cyan' : ''}">\${r.mode === 'shared' ? 'TEAM' : 'LOCAL'}</span>
            <span class="chip \${r.online ? 'ok' : 'warn'}">\${r.online ? 'online' : 'offline'}</span>
            <button type="button" class="btn-sm" data-open-room="\${escHtml(r.room_alias)}">Open</button>
          </div>
        </div>\`).join('')
      : '<p class="empty">No rooms yet. Create a Team Room or connect your local daemon.</p>';

    $('rooms-list').innerHTML = $('ov-rooms').innerHTML;

    // Audit log
    $('ov-audit').innerHTML = d.audit.length
      ? d.audit.slice(0, 8).map((a) => \`
        <div class="item">
          <div><strong>\${escHtml(a.action)}</strong><p>\${escHtml(a.actor)} → \${escHtml(a.target || '-')}</p></div>
          <span class="chip">\${escHtml(String(a.created_at || '').slice(11, 19))}</span>
        </div>\`).join('')
      : '<p class="empty">No audit events recorded yet.</p>';

    // External grants
    $('grants-list').innerHTML = d.grants.length
      ? d.grants.map((g) => \`
        <div class="item">
          <div>
            <strong>\${escHtml(g.client_name)}</strong>
            <p>Rooms: \${escHtml((g.allowed_rooms || []).join(', '))} · \${escHtml(g.auth_kind)} · \${escHtml(g.tier)}</p>
          </div>
          <div class="row">
            <span class="chip \${g.revoked_at ? 'alert' : 'ok'}">\${g.revoked_at ? 'revoked' : 'active'}</span>
            \${g.revoked_at ? '' : '<button type="button" class="btn-danger btn-sm" data-revoke-grant="' + escHtml(g.grant_id) + '">Revoke</button>'}
          </div>
        </div>\`).join('')
      : '<p class="empty">No external agents paired yet. Mint a 6-char code above to connect Claude, ChatGPT, Muse, or Grokbot.</p>';

    // Team rooms
    $('team-rooms-list').innerHTML = teamRooms.length
      ? teamRooms.map((r) => \`
        <div class="item">
          <div>
            <strong>\${escHtml(r.team_id)}/\${escHtml(r.room_alias)}</strong>
            <p>Isolated RoomDO · AES-256-GCM encrypted · room-by-room RBAC</p>
          </div>
          <div class="row">
            <button type="button" class="btn-sm" data-invite-team="\${escHtml(r.team_id)}" data-invite-room="\${escHtml(r.room_alias)}" data-invite-role="collaborator">Invite Collaborator</button>
            <button type="button" class="btn-sm" data-invite-team="\${escHtml(r.team_id)}" data-invite-room="\${escHtml(r.room_alias)}" data-invite-role="observer">Invite Observer</button>
            <button type="button" class="btn-sm" data-members-team="\${escHtml(r.team_id)}" data-members-room="\${escHtml(r.room_alias)}">Members</button>
            <button type="button" class="btn-sm btn-primary" data-open-room="\${escHtml(r.room_alias)}">Messages</button>
          </div>
        </div>\`).join('')
      : '<p class="empty">No shared team rooms yet. Create one above to invite teammates room-by-room.</p>';

    // Machines
    $('machines-list').innerHTML = d.machines.length
      ? d.machines.map((m) => \`
        <div class="item">
          <div><strong>\${escHtml(m.hostname || m.machine_id)}</strong><p>ID: \${escHtml(m.machine_id)} · \${escHtml(m.platform)}</p></div>
          <span class="chip \${m.online ? 'ok' : 'warn'}">\${m.online ? 'online' : 'offline'}</span>
        </div>\`).join('')
      : '<p class="empty">No local machines connected yet. Generate a daemon token above.</p>';
  }

  async function loadRoomSnapshot(alias) {
    if (!alias) return;
    state.activeRoom = alias;
    $('msg-room-label').textContent = alias;
    try {
      const snap = await api('/api/cloud/rooms/' + encodeURIComponent(alias) + '/snapshot');
      state.snapshot = snap;
      $('room-mode-chip').textContent = (snap.room.mode === 'shared' ? 'TEAM · ' : 'LOCAL · ') + (snap.room.online ? 'online' : 'offline');
      $('g-msgs').textContent = snap.messages.length;
      $('g-msgs-sub').textContent = alias;
      $('cnt-msgs').textContent = snap.messages.length;

      $('room-participants').innerHTML = snap.participants.length
        ? snap.participants.map((p) => \`
          <div class="item">
            <div><strong>\${escHtml(p.agent_id)}</strong><p>Role: \${escHtml(p.role || 'worker')}</p></div>
            <span class="chip \${p.state === 'live' ? 'ok' : ''}">\${escHtml(p.state || 'live')}</span>
          </div>\`).join('')
        : '<p class="empty">No active agents registered in this room yet.</p>';

      $('room-tasks').innerHTML = snap.tasks.length
        ? snap.tasks.map((t) => \`
          <div class="item">
            <div><strong>\${escHtml(t.title || t.id)}</strong><p>Owner: \${escHtml(t.owner || 'unassigned')}</p></div>
            <span class="chip">\${escHtml(t.state || 'open')}</span>
          </div>\`).join('')
        : '<p class="empty">No tasks in this room.</p>';

      $('messages-list').innerHTML = snap.messages.length
        ? snap.messages.slice().reverse().map((m) => \`
          <article class="msg-item">
            <div class="msg-head">
              <span class="msg-from">\${escHtml(m.from)} → \${escHtml(m.to || '*')}</span>
              <span style="color:var(--muted)">#\${escHtml(m.cursor ?? '')} · \${escHtml(String(m.created_at || '').slice(11, 19))}</span>
            </div>
            <p class="msg-body">\${escHtml(m.body)}</p>
          </article>\`).join('')
        : '<p class="empty">No messages in ' + escHtml(alias) + ' yet. Send the first message above.</p>';
    } catch (err) {
      $('messages-list').innerHTML = '<p class="empty">' + escHtml(err.message) + '</p>';
    }
  }

  const roomsMenu = $('rooms-menu');
  const roomsSearch = $('rooms-search');
  if (roomsSearch) {
    roomsSearch.addEventListener('input', () => {
      state.roomQ = roomsSearch.value;
      renderRoomMenu();
    });
    roomsSearch.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && roomsMenu) roomsMenu.open = false;
      else if (ev.key === 'Enter') {
        const first = $('projects').querySelector('.project-choice');
        if (first) { ev.preventDefault(); first.click(); }
      }
    });
  }
  if (roomsMenu) {
    roomsMenu.addEventListener('toggle', () => {
      if (roomsMenu.open) { if (roomsSearch) { roomsSearch.focus(); roomsSearch.select(); } }
      else if (state.roomQ) { state.roomQ = ''; if (roomsSearch) roomsSearch.value = ''; renderRoomMenu(); }
    });
  }
  $('refreshBtn').addEventListener('click', loadOverview);
  $('reloadMsgsBtn').addEventListener('click', () => loadRoomSnapshot(state.activeRoom));

  document.addEventListener('click', async (e) => {
    if (roomsMenu && roomsMenu.open && !roomsMenu.contains(e.target)) roomsMenu.open = false;
    if (e.target.closest('[data-retry-overview]')) { loadOverview(); return; }
    const copyValBtn = e.target.closest('[data-copy-value]');
    if (copyValBtn) { copyText(copyValBtn.dataset.copyValue, copyValBtn); return; }
    const pickBtn = e.target.closest('[data-pick-room]');
    if (pickBtn) {
      const alias = pickBtn.dataset.pickRoom;
      state.activeRoom = alias;
      state.roomQ = '';
      if (roomsSearch) roomsSearch.value = '';
      if (roomsMenu) roomsMenu.open = false;
      renderRoomMenu();
      await loadRoomSnapshot(alias);
      return;
    }
    const openBtn = e.target.closest('[data-open-room]');
    if (openBtn) {
      const alias = openBtn.dataset.openRoom;
      state.activeRoom = alias;
      renderRoomMenu();
      await loadRoomSnapshot(alias);
      showView('messages');
      return;
    }
    const revBtn = e.target.closest('[data-revoke-grant]');
    if (revBtn) {
      try {
        await api('/api/cloud/grants/revoke', { method: 'POST', body: JSON.stringify({ grant_id: revBtn.dataset.revokeGrant }) });
        toast('Grant revoked immediately');
        await loadOverview();
      } catch (err) { toast(err.message, true); }
      return;
    }
    const invBtn = e.target.closest('[data-invite-team]');
    if (invBtn) {
      const { inviteTeam, inviteRoom, inviteRole } = invBtn.dataset;
      try {
        const res = await api('/api/cloud/teams/' + encodeURIComponent(inviteTeam) + '/rooms/' + encodeURIComponent(inviteRoom) + '/invite', {
          method: 'POST',
          body: JSON.stringify({ role: inviteRole }),
        });
        const box = $('inviteResult');
        box.hidden = false;
        box.innerHTML = '<div class="code-box">One-Time Invite (' + escHtml(res.role) + ' · ' + escHtml(inviteTeam) + '/' + escHtml(inviteRoom) + ')<br>' +
          '<span style="font-size:12.5px;font-weight:500">URL: ' + escHtml(res.invite_url) + '</span>' +
          '<button type="button" class="copy-btn inline" data-copy-value="' + escHtml(res.invite_url) + '">Copy URL</button><br>' +
          '<span style="font-size:12.5px;font-weight:500">Token: ' + escHtml(res.invite_token) + '</span>' +
          '<button type="button" class="copy-btn inline" data-copy-value="' + escHtml(res.invite_token) + '">Copy Token</button></div>';
        toast('One-time invite created for ' + inviteTeam + '/' + inviteRoom);
      } catch (err) { toast(err.message, true); }
      return;
    }
    const memBtn = e.target.closest('[data-members-team]');
    if (memBtn) {
      const { membersTeam, membersRoom } = memBtn.dataset;
      try {
        const res = await api('/api/cloud/teams/' + encodeURIComponent(membersTeam) + '/rooms/' + encodeURIComponent(membersRoom) + '/members');
        $('teamMembersPanel').hidden = false;
        $('teamMembersTitle').textContent = 'Members · ' + membersTeam + '/' + membersRoom;
        $('team-members-list').innerHTML = res.members.map((m) => \`
          <div class="item">
            <div><strong>\${escHtml(m.display_name || m.tenant_id)}</strong><p>Tenant: /u/\${escHtml(m.tenant_id)}</p></div>
            <span class="chip \${m.role === 'owner' ? 'cyan' : 'ok'}">\${escHtml(m.role)}</span>
          </div>\`).join('');
      } catch (err) { toast(err.message, true); }
    }
  });

  function bindHoldToRecordVoice(btn, inputEl, liveEl) {
    if (!btn || !inputEl) return;
    let rec = null, holding = false, baseText = '', finalText = '';
    function renderLive(fin, interim) {
      if (!liveEl) return;
      liveEl.hidden = false;
      if (!fin && !interim) { liveEl.innerHTML = '<span class="voice-dot"></span><span>Listening... release to finish</span>'; return; }
      liveEl.innerHTML = '<span class="voice-dot"></span><span>' + escHtml(fin) + (interim ? ' <span class="voice-interim">' + escHtml(interim) + '</span>' : '') + '</span>';
    }
    function startRec(ev) {
      if (holding) return;
      if (ev && ev.type === 'pointerdown' && ev.button > 0) return;
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { toast('Browser SpeechRecognition unavailable; use OS dictation.', true); return; }
      if (ev && ev.preventDefault) ev.preventDefault();
      holding = true;
      baseText = inputEl.value.trim();
      finalText = '';
      btn.classList.add('recording');
      btn.setAttribute('aria-pressed', 'true');
      renderLive('', '');
      try { if (ev && ev.pointerId !== undefined && btn.setPointerCapture) btn.setPointerCapture(ev.pointerId); } catch {}
      rec = new SR();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || 'en-US';
      rec.onresult = (e) => {
        let fin = '', interim = '';
        for (let i = 0; i < e.results.length; i++) {
          const txt = e.results[i][0].transcript;
          if (e.results[i].isFinal) fin += txt;
          else interim += txt;
        }
        finalText = fin.trim();
        inputEl.value = [baseText, finalText, interim.trim()].filter(Boolean).join(' ');
        renderLive(finalText, interim.trim());
      };
      rec.onerror = (e) => {
        if (e.error !== 'no-speech' && e.error !== 'aborted') toast('Voice error: ' + e.error, true);
        stopRec();
      };
      rec.onend = () => {
        if (!holding) {
          btn.classList.remove('recording');
          btn.setAttribute('aria-pressed', 'false');
          if (liveEl) setTimeout(() => { if (!holding) liveEl.hidden = true; }, 900);
        }
      };
      try { rec.start(); } catch { stopRec(); }
    }
    function stopRec() {
      if (!holding) return;
      holding = false;
      btn.classList.remove('recording');
      btn.setAttribute('aria-pressed', 'false');
      if (rec) { try { rec.stop(); } catch {} rec = null; }
      if (liveEl) setTimeout(() => { if (!holding) liveEl.hidden = true; }, 900);
      inputEl.focus();
    }
    btn.addEventListener('pointerdown', startRec);
    btn.addEventListener('pointerup', stopRec);
    btn.addEventListener('pointercancel', stopRec);
    btn.addEventListener('keydown', (ev) => { if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) startRec(ev); });
    btn.addEventListener('keyup', (ev) => { if (ev.key === ' ' || ev.key === 'Enter') stopRec(); });
  }
  bindHoldToRecordVoice($('msgVoiceBtn'), $('msgBody'), $('msgVoiceLive'));

  $('msgForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeRoom) return toast('Select or create a room first', true);
    const body = $('msgBody').value.trim();
    const to = $('msgTo').value.trim() || '*';
    if (!body) return;
    try {
      await api('/api/cloud/rooms/' + encodeURIComponent(state.activeRoom) + '/messages', {
        method: 'POST',
        body: JSON.stringify({ to, body }),
      });
      $('msgBody').value = '';
      toast('Message sent');
      await loadRoomSnapshot(state.activeRoom);
    } catch (err) { toast(err.message, true); }
  });

  $('pairForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rooms = $('pairRooms').value.split(',').map((s) => s.trim()).filter(Boolean);
    const tier = $('pairTier').value;
    try {
      const res = await api('/api/cloud/pair', { method: 'POST', body: JSON.stringify({ rooms, tier }) });
      const box = $('pairResult');
      box.hidden = false;
      box.innerHTML = '<div class="code-box">Pairing Code: ' + escHtml(res.code) + '<button type="button" class="copy-btn inline" data-copy-value="' + escHtml(res.code) + '">Copy Code</button><br><span style="font-size:12px;font-weight:500">Rooms: ' + escHtml(res.allowedRooms.join(', ')) + ' · Tier: ' + escHtml(res.tier) + ' · Expires: ' + escHtml(res.expiresAt.slice(11, 19)) + ' UTC</span></div>';
      toast('Pairing code minted');
      await loadOverview();
    } catch (err) { toast(err.message, true); }
  });

  $('createTeamForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const team_id = $('newTeamId').value.trim();
    const room_alias = $('newRoomAlias').value.trim();
    try {
      await api('/api/cloud/teams/rooms', { method: 'POST', body: JSON.stringify({ team_id, room_alias }) });
      $('newRoomAlias').value = '';
      toast('Created & bound shared room ' + team_id + '/' + room_alias);
      await loadOverview();
    } catch (err) { toast(err.message, true); }
  });

  $('joinTeamForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const teamId = $('joinTeamId').value.trim();
    const roomAlias = $('joinRoomAlias').value.trim();
    const invite_token = $('joinInviteToken').value.trim();
    try {
      const res = await api('/api/cloud/teams/' + encodeURIComponent(teamId) + '/rooms/' + encodeURIComponent(roomAlias) + '/join', {
        method: 'POST',
        body: JSON.stringify({ invite_token, display_name: LOGIN }),
      });
      $('joinInviteToken').value = '';
      toast('Joined ' + teamId + '/' + roomAlias + ' as ' + res.role);
      await loadOverview();
    } catch (err) { toast(err.message, true); }
  });

  $('mintDaemonBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/cloud/daemon-token', { method: 'POST', body: '{}' });
      $('daemonTokenBox').hidden = false;
      $('cliLoginCmd').textContent = res.cli_login;
      $('cliDaemonCmd').textContent = res.cli_daemon;
      toast('Tenant-bound daemon token generated');
    } catch (err) { toast(err.message, true); }
  });

  attachCmdCopyButtons();
  showView(location.hash.slice(1) || 'overview');
  loadOverview();
  setInterval(() => {
    if (document.hidden || state.quotaPaused) return;
    if (location.hash === '#connect' && (!state.overview || !state.overview.machines || state.overview.machines.length === 0)) {
      loadOverview();
    }
  }, 10000);
})();
</script>
</body>
</html>`;
}

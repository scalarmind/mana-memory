// Mana Memory: the settings page. One static document with no data in it: it
// reads the state after the ticket of its link is accepted. The policy in its
// header lets it load nothing and talk to this server only. Every text from
// the server goes in as text, never as markup.
import { createHash } from 'node:crypto';
import { SENT } from './judge.ts';

const STYLE = `
:root{--ground:#FBFAF7;--surface:#fff;--line:#E4E3DE;--ink:#0D2645;--text:#1E3654;--label:#5E6E80;--solid:#0D2645;--on-solid:#F4F0E8;--control:#C9CED3;--bad:#9B2C1F;--on:#2F6A5B;--on-wash:#E5F1EB;--wash:#F1F3F4;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--ground:#101924;--surface:#192637;--line:#2C3B4C;--ink:#E6EFFC;--text:#D5DFEB;--label:#B0BFD0;--solid:#E6D0B3;--on-solid:#0D2645;--control:#4A5F76;--bad:#F2A79B;--on:#8FCBB5;--on-wash:#1F3A33;--wash:#233448}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--ground);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif}
main{max-width:720px;margin:0 auto;padding:40px 16px 64px}
.brand{margin:0;color:var(--label);font-size:14px}
h1{margin:2px 0 24px;color:var(--ink);font:400 34px/1.15 Georgia,"Times New Roman",serif}
.card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:20px;margin:0 0 16px}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px}
h2{margin:0;color:var(--ink);font-size:17px;font-weight:600}
.tag{border-radius:999px;padding:2px 10px;background:var(--wash);color:var(--label);font-size:13px;white-space:nowrap}
.tag.on{background:var(--on-wash);color:var(--on)}
.line{margin:4px 0 0;color:var(--label);font-size:14px}
.path{margin:14px 0 0;color:var(--ink);font:14px/1.5 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.bad{margin:12px 0 0;color:var(--bad);font-size:14px;overflow-wrap:anywhere}
form,.actions{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0 0}
label{flex:1 1 100%;color:var(--label);font-size:14px}
input{flex:1 1 240px;min-width:0;height:44px;padding:0 12px;border:1px solid var(--control);border-radius:10px;background:var(--ground);color:var(--ink);font:14px ui-monospace,Menlo,Consolas,monospace}
input::placeholder{color:var(--label);opacity:.8}
button{min-height:44px;padding:0 18px;border:1px solid var(--control);border-radius:10px;background:transparent;color:var(--ink);font:600 14px system-ui,-apple-system,sans-serif;cursor:pointer}
button.main{border-color:var(--solid);background:var(--solid);color:var(--on-solid)}
button[disabled]{opacity:.55;cursor:default}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
details{margin:12px 0 0;font-size:14px;color:var(--label)}
summary{cursor:pointer;min-height:28px}
ul{margin:4px 0 0;padding:0 0 0 18px;overflow-wrap:anywhere}
code{font:14px ui-monospace,Menlo,Consolas,monospace;color:var(--ink);overflow-wrap:anywhere}
`;

const SCRIPT = `
'use strict';
const at = (id) => document.getElementById(id);
const show = (id, on) => { at(id).hidden = !on; };
const put = (id, text) => { at(id).textContent = text ?? ''; show(id, Boolean(text)); };
let session = null;
try { session = sessionStorage.getItem('mana-memory-session'); } catch {}
let changing = false;

async function call(path, body) {
  const response = await fetch('/settings/api/' + path, {
    method: body === undefined ? 'GET' : 'POST', cache: 'no-store',
    headers: { ...(session === null ? {} : { authorization: 'Bearer ' + session }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const held = await response.json().catch(() => ({}));
  if (response.status === 401) { closed(); throw null; }
  if (!response.ok) throw new Error(held.error ?? 'The request failed.');
  return held;
}

function closed() {
  session = null;
  try { sessionStorage.removeItem('mana-memory-session'); } catch {}
  show('loading', false); show('settings', false); show('failed', false); show('closed', true);
}

function failed(error) {
  if (error === null) return;
  show('loading', false); show('settings', false);
  put('failed-text', error instanceof TypeError ? 'Mana Memory does not answer. Is it running?' : error.message);
  show('failed', true);
}

function when(iso) {
  const date = new Date(iso);
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function draw(state) {
  const held = state.export;
  const on = held.folder !== null;
  at('export-tag').textContent = on ? 'On' : 'Off';
  at('export-tag').classList.toggle('on', on);
  put('export-path', held.folder);
  const status = held.status;
  put('export-last', on && status && status.at ? status.memories + (status.memories === 1 ? ' memory' : ' memories') + ' \\u00b7 ' + when(status.at)
    + (status.restricted > 0 ? ' \\u00b7 ' + status.restricted + ' restricted, not exported' : '') : '');
  put('export-problem', on && status ? status.problem : '');
  const kept = on && status ? status.kept : [];
  show('export-kept', kept.length > 0);
  at('export-kept-count').textContent = status ? status.keptCount + (status.keptCount === 1 ? ' file' : ' files') + ' not updated' : '';
  at('export-kept-list').replaceChildren(...kept.map((file) => {
    const item = document.createElement('li');
    item.textContent = file.path + (file.reason === 'edited' ? ' (you changed it)' : ' (a file of yours has this name; rename it)');
    return item;
  }));
  show('export-form', !held.inContainer && (!on || changing));
  show('export-cancel', on);
  show('export-actions', on && !changing);
  show('export-change', !held.inContainer); show('export-off', !held.inContainer);
  show('export-container', held.inContainer && !on);
  const judge = state.judge;
  at('judge-tag').textContent = judge.on ? 'On' : 'Off';
  at('judge-tag').classList.toggle('on', judge.on);
  put('judge-problem', judge.problem);
  put('judge-result', state.judgeTest ? state.judgeTest.line : '');
  const usable = judge.token === 'set';
  show('judge-form', !usable);
  show('judge-on', !judge.on && usable); show('judge-test', usable); show('judge-off', judge.on);
  show('judge-forget', usable && judge.source === 'file');
  show('judge-actions', usable || judge.on);
  show('loading', false); show('failed', false); show('closed', false); show('settings', true);
}

async function act(button, path, body) {
  const label = button.textContent;
  const setting = path === 'export/folder';
  const errorAt = path.split('/')[0] + '-error';
  button.disabled = true; button.textContent = button.dataset.busy ?? label;
  put(errorAt, '');
  try { const state = await call(path, body); if (path.startsWith('export/')) changing = false; draw(state); }
  catch (error) { if (error !== null) { put(errorAt, error instanceof TypeError ? 'Mana Memory does not answer. Is it running?' : error.message); if (setting) show('export-form', true); } }
  finally { button.disabled = false; button.textContent = label; }
}

at('export-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void act(at('export-save'), 'export/folder', { folder: at('export-input').value.trim() });
});
at('export-now').addEventListener('click', (event) => void act(event.currentTarget, 'export/now', {}));
at('export-off').addEventListener('click', (event) => void act(event.currentTarget, 'export/off', {}));
at('export-change').addEventListener('click', () => {
  changing = true;
  at('export-input').value = at('export-path').textContent.replace(/\\/Mana Memory$/, '');
  show('export-form', true); show('export-actions', false); at('export-input').focus();
});
at('export-cancel').addEventListener('click', () => {
  changing = false; put('export-error', ''); show('export-form', false); show('export-actions', true);
});
at('judge-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const token = at('judge-input').value.trim();
  at('judge-input').value = '';
  void act(at('judge-save'), 'judge/token', { token });
});
for (const action of ['on', 'off', 'test', 'forget']) at('judge-' + action).addEventListener('click', (event) => void act(event.currentTarget, 'judge/' + action, {}));
at('retry').addEventListener('click', () => void start());

async function start() {
  show('failed', false); show('loading', true);
  const ticket = location.hash.slice(1);
  if (ticket !== '') history.replaceState(null, '', location.pathname);
  try {
    if (ticket !== '') {
      session = null;
      session = (await call('session', { ticket })).session;
      try { sessionStorage.setItem('mana-memory-session', session); } catch {}
    }
    if (session === null) { closed(); return; }
    draw(await call('state'));
  } catch (error) { failed(error); }
}
void start();
`;

const BODY = `
<main>
<p class="brand">Mana Memory</p>
<h1>Settings</h1>
<p id="loading" class="line" role="status">Loading…</p>
<section id="closed" class="card" hidden>
<h2>Open a new link</h2>
<p class="line">Run <code>mana settings</code> and open the link that it prints.</p>
</section>
<section id="failed" class="card" hidden>
<h2>Settings did not load</h2>
<p id="failed-text" class="bad" role="alert"></p>
<div class="actions"><button id="retry" class="main" type="button">Try again</button></div>
</section>
<div id="settings" hidden>
<section class="card" aria-labelledby="export-title">
<div class="top"><h2 id="export-title">Export folder</h2><span id="export-tag" class="tag"></span></div>
<p class="line">One Markdown file for each memory, in a folder named Mana Memory.</p>
<p id="export-path" class="path" hidden></p>
<p id="export-last" class="line" role="status" hidden></p>
<p id="export-problem" class="bad" role="alert" hidden></p>
<details id="export-kept" hidden><summary id="export-kept-count"></summary><ul id="export-kept-list"></ul></details>
<p id="export-container" class="line" hidden>Set <code>MANA_EXPORT_FOLDER</code> in <code>.env</code>, then run <code>docker compose up -d</code>.</p>
<form id="export-form" hidden>
<label for="export-input">Folder</label>
<input id="export-input" name="folder" required autocomplete="off" spellcheck="false" placeholder="~/Documents">
<button id="export-save" class="main" type="submit" data-busy="Exporting…">Export here</button>
<button id="export-cancel" type="button">Cancel</button>
</form>
<div id="export-actions" class="actions" hidden>
<button id="export-now" class="main" type="button" data-busy="Exporting…">Export now</button>
<button id="export-change" type="button">Change folder</button>
<button id="export-off" type="button">Turn off</button>
</div>
<p id="export-error" class="bad" role="alert" hidden></p>
</section>
<section class="card" aria-labelledby="judge-title">
<div class="top"><h2 id="judge-title">Judged search</h2><span id="judge-tag" class="tag"></span></div>
<p class="line">${SENT}</p>
<p id="judge-problem" class="bad" role="alert" hidden></p>
<p id="judge-result" class="line" role="status" hidden></p>
<form id="judge-form" hidden>
<label for="judge-input">TypeSafe token</label>
<input id="judge-input" name="token" type="password" required minlength="16" autocomplete="off" spellcheck="false">
<button id="judge-save" class="main" type="submit" data-busy="Testing…">Save and turn on</button>
</form>
<div id="judge-actions" class="actions" hidden>
<button id="judge-on" class="main" type="button">Turn on</button>
<button id="judge-test" type="button" data-busy="Testing…">Test the token</button>
<button id="judge-off" type="button">Turn off</button>
<button id="judge-forget" type="button">Delete the token</button>
</div>
<p id="judge-error" class="bad" role="alert" hidden></p>
</section>
</div>
</main>
`;

const digest = (text: string): string => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

export const SETTINGS_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Settings · Mana Memory</title><style>${STYLE}</style></head><body>${BODY}<script>${SCRIPT}</script></body></html>`;

export const SETTINGS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': `default-src 'none'; style-src ${digest(STYLE)}; script-src ${digest(SCRIPT)}; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
});

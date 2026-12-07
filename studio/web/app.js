const $ = (sel) => document.querySelector(sel);

const state = {
  providers: [],
  providerId: null,
  history: [],
  busy: false,
};

const el = {
  provider: $('#provider'),
  status: $('#status'),
  messages: $('#messages'),
  input: $('#input'),
  send: $('#send'),
  tip: $('#tip'),
  projectBody: $('#projectBody'),
  refreshBrief: $('#refreshBrief'),
};

async function json(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function setStatus(kind, text) {
  el.status.className = `status ${kind}`;
  el.status.querySelector('span').textContent = text;
}

async function boot() {
  try {
    const s = await json('/api/state');
    state.providers = s.providers;
    state.providerId = s.defaultProvider;
    state.paths = s.paths ?? null;
    fillModelPick(s);

    if (!el.provider) { setStatus(s.engine?.connected ? 'ok' : 'bad', s.engine?.connected ? '引擎已连' : '引擎未连'); return; }
    el.provider.innerHTML = '';
    for (const p of s.providers) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.hasKey ? p.label : `${p.label} · 未配置钥匙`;
      el.provider.append(opt);
    }
    el.provider.value = state.providerId;

    if (s.engine.connected) {
      setStatus('ok', '引擎已连');
    } else {
      setStatus('bad', '引擎未连（阿杜没运行？）');
    }
    paintHint();
  } catch (e) {
    setStatus('bad', `连不上本地服务：${e.message}`);
  }
}

/** 对话页的欢迎语要说实话：接的是演练模式，还是某个真模型 */
function paintHint() {
  const box = $('#chatHint');
  if (!box) return;
  const p = state.providers.find((x) => x.id === state.providerId);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  if (!p || (p.kind ?? 'openai') === 'mock') {
    box.innerHTML = '说你想剪成什么样，我直接改时间线。<br />默认是<b>演练模式</b>——它真会读写工程，但不花模型的钱。试试「剪掉开头 2 秒」。';
    return;
  }
  box.innerHTML = `说你想剪成什么样，我直接改时间线。<br />现在接的是<b>${esc(p.label)}</b>${p.model ? `（${esc(p.model)}）` : ''}` +
    `${p.hasKey === false ? '，但还没填密钥' : ''}——它会自己读工程、写操作。换模型在顶栏下拉或「助手设置」里。`;
}

/** 顶栏模型选择框：显示用户自己填的模型名 */
function fillModelPick(s) {
  const pick = $('#modelPick');
  if (!pick) return;
  pick.innerHTML = '';
  for (const p of s.providers ?? []) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.model || p.label;
    opt.title = `${p.label}${p.model ? ' · ' + p.model : ''}${p.hasKey === false ? ' · 未配置钥匙' : ''}`;
    pick.append(opt);
  }
  if (s.defaultProvider) pick.value = s.defaultProvider;
}

async function chooseModel(id) {
  try {
    await json('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultProvider: id }),
    });
  } catch (e) {
    setStatus('bad', `切换模型失败：${e.message}`);
  }
  boot();
}

function addMessage(role, text, traces = []) {
  const article = document.createElement('article');
  article.className = `msg ${role}`;
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = role === 'user' ? '我' : providerLabel();
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  article.append(who, bubble);

  if (traces.length) {
    const wrap = document.createElement('div');
    wrap.className = 'traces';
    for (const t of traces) {
      const chip = document.createElement('span');
      chip.className = `trace ${t.ok ? 'ok' : 'bad'}`;
      chip.textContent = `${t.name} · ${t.ms}ms`;
      chip.title = `${JSON.stringify(t.args ?? {})}\n\n${t.preview ?? ''}`;
      wrap.append(chip);
    }
    article.append(wrap);
  }

  el.messages.append(article);
  el.messages.scrollTop = el.messages.scrollHeight;
  return article;
}

function providerLabel() {
  // #provider 元素在页面上并不存在，这里要读的是 boot() 存下的 state.providerId
  const p = state.providers.find((x) => x.id === state.providerId);
  return p ? p.label : '助手';
}

async function send() {
  if (state.busy) return;
  const text = el.input.value.trim();
  if (!text) return;

  state.busy = true;
  el.input.value = '';
  el.send.disabled = true;
  el.tip.textContent = '思考中…';

  addMessage('user', text);
  state.history.push({ role: 'user', content: text });

  try {
    const r = await json('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: state.providerId,
        messages: state.history,
      }),
    });
    addMessage('assistant', r.text || '（没有返回文字）', r.trace ?? []);
    state.history.push({ role: 'assistant', content: r.text });
  } catch (e) {
    addMessage('assistant', `出错了：${e.message}`);
  } finally {
    state.busy = false;
    el.send.disabled = false;
    el.tip.textContent = 'Enter 发送 · Shift+Enter 换行';
    el.input.focus();
  }
}

function renderBrief(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    el.projectBody.innerHTML = `<pre style="white-space:pre-wrap">${escapeHtml(raw.slice(0, 4000))}</pre>`;
    return;
  }

  const parts = [];
  const kv = [];
  if (data.duration != null) kv.push(['总时长', `${data.duration} 秒`]);
  if (data.canvas) kv.push(['画布', `${data.canvas.width ?? '?'}×${data.canvas.height ?? '?'}`]);
  if (data.projectName) kv.push(['工程', data.projectName]);
  if (kv.length) {
    parts.push(`<dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(String(v))}</dd>`).join('')}</dl>`);
  }

  const tracks = data.tracks ?? [];
  if (tracks.length) {
    parts.push(`<div class="hint">${tracks.length} 条轨道</div>`);
    for (const t of tracks) {
      const clips = (t.clips ?? []).map((c) => {
        const at = `${Number(c.startTime ?? 0).toFixed(2)}s`;
        const dur = c.duration != null ? `${Number(c.duration).toFixed(1)}s` : '';
        return `<div class="clip"><span>${escapeHtml(String(c.type ?? c.kind ?? 'clip'))}</span><span class="at">${at} ${dur}</span></div>`;
      }).join('');
      parts.push(`<div class="track"><div class="tname">轨 ${t.index ?? '?'} · ${escapeHtml(String(t.kind ?? ''))}</div>${clips || '<div class="clip"><span class="at">空</span></div>'}</div>`);
    }
  } else {
    parts.push('<p class="hint">简报里没有轨道信息（工程可能还没加载完）。</p>');
  }

  el.projectBody.innerHTML = parts.join('');
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refreshBrief() {
  el.refreshBrief.disabled = true;
  el.projectBody.innerHTML = '<p class="hint">正在向阿杜要简报…</p>';
  try {
    const r = await json('/api/brief', { method: 'POST' });
    renderBrief(r.text ?? '');
    setStatus(r.ok ? 'ok' : 'bad', r.ok ? '引擎已连 · 简报已读' : '简报读取失败');
  } catch (e) {
    el.projectBody.innerHTML = `<p class="hint">读不到：${escapeHtml(e.message)}</p>`;
    setStatus('bad', '引擎未连（阿杜没运行？）');
  } finally {
    el.refreshBrief.disabled = false;
  }
}

el.send.addEventListener('click', send);

// 页签切换
// 最早的模块，先把初始 hash 记下来（后面的点击会把它改写）
window.__initialHash = location.hash || '';

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t === tab);
    const view = tab.dataset.view;
    for (const id of ['chat', 'templates', 'reference', 'timeline']) {
      document.querySelector(`#view-${id}`).hidden = id !== view;
    }
    // 深链接（#timeline/<工程>/<片段>）不要被覆盖成 #timeline
    const deep = /^#(chat|templates|reference|timeline)\/.+/.test(location.hash);
    if (!deep && location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  });
}

// ── 助手接入：MEP 命令卡 / MCP 直连 ─────────────────
async function activeProject() {
  try {
    const r = await fetch('/api/workspace');
    const j = await r.json();
    return j.activeProjectId ?? null;
  } catch {
    return null;
  }
}

async function copyText(text, note) {
  try {
    await navigator.clipboard.writeText(text);
    const el = document.querySelector('#assistState');
    if (el) el.textContent = note;
  } catch (e) {
    window.prompt('复制失败，手动复制这段：', text);
  }
}

document.querySelector('#copyMep')?.addEventListener('click', async () => {
  const id = await activeProject();
  if (!id) {
    document.querySelector('#assistState').textContent = '先在「时间线」页签打开一个工程';
    return;
  }
  const ops = await (await fetch('/api/editor/ops')).then((r) => r.json()).then((j) => j.doc).catch(() => '');
  const text = [
    `你现在是 ai剪 的剪辑助手。ai剪 跑在本机 ${location.origin}，当前工程 id=${id}`,
    '',
    '读工程（含片段 ID、时间、字幕全文）：',
    `  curl "${location.origin}/api/editor/read?id=${id}"`,
    '',
    '改工程（一次可以提交多条操作）：',
    `  curl -X POST ${location.origin}/api/editor/apply -H "Content-Type: application/json" -d '{"id":"${id}","ops":[{"name":"cut_head","params":{"seconds":2}}]}'`,
    '',
    ops,
    '',
    '请先读，再按我的要求写 ops 提交；改完把结果告诉我。',
  ].join('\n');
  await copyText(text, '已复制 MEP 命令，粘给你的助手即可');
});

document.querySelector('#copyMcp')?.addEventListener('click', async () => {
  const p = state.paths ?? {};
  const hint = `要求：ai剪 正在运行（${location.origin}），并且在「时间线」页签打开着工程。`;
  const text = p.runtime === 'electron'
    ? [
        '把下面这段配成 MCP 服务器（stdio），就能让助手直接读改 ai剪 的时间线：',
        JSON.stringify({
          mcpServers: {
            aijian: { command: p.nodeExe, args: [p.mcpServer], env: { ELECTRON_RUN_AS_NODE: '1' } },
          },
        }, null, 2),
        '',
        hint,
      ].join('\n')
    : [
        '把下面这行配成 MCP 服务器（stdio），就能让助手直接读改 ai剪 的时间线：',
        `"${p.nodeExe ?? 'node'}" "${p.mcpServer ?? ''}"`,
        '',
        hint,
      ].join('\n');
  await copyText(text, '已复制 MCP 配置');
});

// 深链接：#timeline 之类直接进对应页（等各页脚本注册完监听再点）
{
  const m = location.hash.match(/^#(chat|templates|reference|timeline)(\/|$)/);
  if (m) setTimeout(() => document.querySelector(`.tab[data-view="${m[1]}"]`)?.click(), 0);
}

el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
el.refreshBrief?.addEventListener('click', refreshBrief);
$('#modelPick')?.addEventListener('change', (e) => chooseModel(e.target.value));

boot();


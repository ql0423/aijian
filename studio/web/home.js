// 首页 / 助手设置 / 模型广场 / 打赏
const $ = (s) => document.querySelector(s);

const HS_VIEWS = ['chat', 'templates', 'reference', 'timeline'];

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function hsShowView(view) {
  // 剪辑台借走的「对话 / 模板」面板先还回去，不然整页视图是空的
  window.__relayoutSharedPanels?.(view);
  for (const id of HS_VIEWS) {
    const el = document.querySelector(`#view-${id}`);
    if (el) el.hidden = id !== view;
  }
  if (view !== 'home') {
    // 离开首页时把没关的弹窗收掉，否则 hidden 的 <dialog> 仍然占着模态层，整个界面点不动
    document.querySelectorAll('#homeShell dialog[open]').forEach((d) => d.close());
  }
  $('#homeShell').hidden = view !== 'home';
  document.body.classList.toggle('on-home', view === 'home');
  if (view !== 'home') document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
}

function hsPage(name) {
  for (const b of document.querySelectorAll('.hs-nav-btn')) b.classList.toggle('active', b.dataset.page === name);
  for (const id of ['home', 'settings', 'market', 'donate']) {
    const el = document.querySelector(`#hs${id[0].toUpperCase()}${id.slice(1)}`);
    if (el) el.hidden = id !== name;
  }
  if (name === 'settings') hsLoadSettings();
  if (name === 'home') hsLoadRecent();
}

async function hsApi(url, options) {
  const r = await fetch(url, options);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data;
}

// ── 历史项目 ────────────────────────────────────────
async function hsLoadRecent() {
  const box = $('#hsRecent');
  if (!box) return;
  try {
    const { projects } = await hsApi('/api/projects');
    box.innerHTML = '';
    $('#hsRecentCount').textContent = projects.length ? `${projects.length} 个项目` : '';
    if (!projects.length) {
      box.innerHTML = '<p class="hint">还没有项目，点上面的「开始创作」选一个模板。</p>';
      return;
    }
    for (const p of projects.slice(0, 60)) {
      const card = document.createElement('div');
      card.className = 'hs-project';
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      const when = String(p.updatedAt ?? '').replace('T', ' ').slice(0, 16);
      card.innerHTML = `
        <img class="hs-project-thumb" alt="" loading="lazy" src="/api/projects/thumb?id=${encodeURIComponent(p.id)}" />
        <b>${escapeHtml(p.name ?? '未命名')}</b><span>${escapeHtml(when)}</span>${p.templateId ? '<i>模板</i>' : ''}`;
      const thumb = card.querySelector('.hs-project-thumb');
      thumb?.addEventListener('error', () => {
        const ph = document.createElement('i');
        ph.className = 'hs-project-thumb hs-project-thumb-none';
        thumb.replaceWith(ph);
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'hs-project-del';
      del.title = '删除这个工程';
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!window.confirm(`删除工程「${p.name ?? '未命名'}」？\n只删工程文件，素材不动。`)) return;
        try {
          await hsApi(`/api/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          hsToast('已删除');
          hsLoadRecent();
        } catch (err) {
          hsToast('删除失败：' + err.message);
        }
      });
      card.append(del);

      // 右键：打开 / 复制路径 / 文件夹里显示
      card.addEventListener('contextmenu', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        document.querySelector('.hs-menu')?.remove();
        const menu = document.createElement('div');
        menu.className = 'hs-menu';
        const item = (label, fn) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.addEventListener('click', () => { menu.remove(); fn(); });
          menu.append(b);
        };
        item('在时间线打开', () => hsOpenEditor(p.id));
        item('复制工程路径', async () => {
          try {
            const r = await hsApi('/api/projects/locate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id }) });
            await navigator.clipboard.writeText(r.path);
            hsToast('工程路径已复制');
          } catch (err) { hsToast('复制失败：' + err.message); }
        });
        item('在文件夹里显示', async () => {
          try {
            await hsApi('/api/projects/locate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, reveal: true }) });
            hsToast('已在文件夹里定位');
          } catch (err) { hsToast('打开失败：' + err.message); }
        });
        document.body.append(menu);
        const box = menu.getBoundingClientRect();
        menu.style.left = Math.min(e.clientX, window.innerWidth - box.width - 8) + 'px';
        menu.style.top = Math.min(e.clientY, window.innerHeight - box.height - 8) + 'px';
      });

      card.addEventListener('click', () => hsOpenEditor(p.id));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hsOpenEditor(p.id); }
      });
      box.append(card);
    }
  } catch (e) {
    box.innerHTML = `<p class="hint">读取项目失败：${escapeHtml(e.message)}</p>`;
  }
}

function hsOpenEditor(projectId) {
  location.hash = projectId ? `#timeline/${projectId}` : '#timeline';
  location.reload();
}

/** 点「开始创作」先问一句：用模板还是空白 */
function hsAskCreate() {
  const d = $('#hsCreateDialog');
  if (!d) { $('#hsTplFile').click(); return; }
  d.showModal();
}

/** 不用模板：直接建个空白工程进剪辑台 */
async function hsNewBlank() {
  const id = 'p-' + Date.now().toString(36);
  const project = {
    schema: 'adu-timeline/1',
    id,
    name: '未命名工程',
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 30,
    markers: [],
    tracks: [
      { id: 't-text', kind: 'text', name: '字幕', clips: [] },
      { id: 't-v2', kind: 'video', name: '视频 2', clips: [] },
      { id: 't-v1', kind: 'video', name: '视频 1', clips: [] },
      { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
    ],
  };
  try {
    await hsApi('/api/projects/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project }),
    });
    hsOpenEditor(id);
  } catch (e) {
    hsToast('建工程失败：' + e.message);
  }
}

// ── 开始创作：选模板 / 拖模板 ───────────────────────
async function hsOpenTemplateFile(file) {
  if (!file) return;
  if (!/\.(motion|zip)$/i.test(file.name)) {
    hsToast('请选择 .motion 模板文件');
    return;
  }
  hsToast('正在打开模板…');
  try {
    const buf = await file.arrayBuffer();
    const up = await hsApi(`/api/template/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    // 打开模板包（校验并拿名字），然后直接建一个工程进剪辑台
    const view = await hsApi('/api/template/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: up.path }),
    });
    const name = view?.name || view?.package?.name || file.name.replace(/\.motion$/i, '');
    const id = 'p-' + Date.now().toString(36);
    const project = {
      schema: 'adu-timeline/1', id, name,
      width: 640, height: 360, fps: 30, duration: 30, markers: [],
      tracks: [
        { id: 't-text', kind: 'text', name: '字幕', clips: [] },
        { id: 't-v1', kind: 'video', name: '视频 1', clips: [] },
        { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
      ],
    };
    await hsApi('/api/projects/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project }),
    });
    hsToast('模板「' + name + '」已打开，正在进入剪辑台…');
    setTimeout(() => { location.hash = '#timeline/' + id; location.reload(); }, 500);
  } catch (e) {
    hsToast('打开失败：' + e.message);
  }
}

function hsToast(text) {
  let el = $('#hsToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'hsToast';
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(hsToast.timer);
  hsToast.timer = setTimeout(() => el.classList.remove('on'), 2600);
}

// ── 助手设置 ────────────────────────────────────────
async function hsLoadSettings() {
  try {
    const { engine, providers, paths } = await hsApi('/api/state');
    const id = engine?.activeProjectId ?? null;
    const origin = location.origin;
    const mep = [
      `你现在是 ai剪 的剪辑助手。ai剪 跑在本机 ${origin}` + (id ? `，当前工程 id=${id}` : ''),
      '',
      '读工程（浏览器直接打开也行）：',
      `  ${origin}/api/editor/read${id ? `?id=${id}` : ''}`,
      '',
      '改工程（Windows PowerShell 里整段粘进去就能跑）：',
      `  $body = [Text.Encoding]::UTF8.GetBytes('{"id":"${id ?? '<工程ID>'}","ops":[{"name":"cut_head","params":{"seconds":2}}]}')`,
      `  Invoke-RestMethod -Uri '${origin}/api/editor/apply' -Method Post -ContentType 'application/json; charset=utf-8' -Body $body`,
      '',
      '先读，再按我的要求写 ops 提交。',
    ].join('\n');
    $('#hsMep').textContent = mep;
    const mcpHint = `要求：ai剪 正在运行 ${origin}，并且打开着一个工程。`;
    $('#hsMcp').textContent = (paths?.runtime === 'electron'
      ? [
          '把下面这段配成 MCP 服务器（stdio）：',
          JSON.stringify({
            mcpServers: {
              aijian: {
                command: paths.nodeExe,
                args: [paths.mcpServer],
                env: { ELECTRON_RUN_AS_NODE: '1', AIJIAN_BASE: origin },
              },
            },
          }, null, 2),
          '',
          mcpHint,
          'AIJIAN_BASE 指向当前这个端口，端口顺延时不会连错。',
        ]
      : [
          '把下面这行配成 MCP 服务器（stdio）：',
          `"${paths?.nodeExe ?? 'node'}" "${paths?.mcpServer ?? ''}"`,
          `并设置环境变量 AIJIAN_BASE=${origin}`,
          '',
          mcpHint,
        ]).join('\n');

    const list = $('#hsProviders');
    list.innerHTML = '';
    const real = providers.filter((p) => p.kind !== 'mock');
    if (!real.length) list.innerHTML = '<p class="hint">还没有连接任何模型供应商。</p>';
    for (const p of real) {
      const row = document.createElement('div');
      row.className = 'hs-provider';
      row.innerHTML = `<b>${escapeHtml(p.label)}</b>${p.model ? `<span>${escapeHtml(p.model)}</span>` : ''}<i class="${p.hasKey ? 'ok' : 'bad'}">●</i>`;
      const edit = document.createElement('button');
      edit.className = 'ghost small';
      edit.textContent = '编辑';
      edit.addEventListener('click', () => hsProviderForm(p));
      // 真发一句话验一次：通了显示耗时和回话，不通把上游原话贴出来
      const test = document.createElement('button');
      test.className = 'ghost small';
      test.textContent = '测试连接';
      const status = document.createElement('span');
      status.className = 'hs-probe';
      test.addEventListener('click', async () => {
        test.disabled = true;
        test.textContent = '测试中…';
        status.className = 'hs-probe';
        status.textContent = '';
        try {
          const r = await hsApi('/api/providers/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ providerId: p.id }),
          });
          status.className = `hs-probe ${r.ok ? 'ok' : 'bad'}`;
          status.textContent = r.ok
            ? `✓ 通了（${r.ms}ms）：${String(r.text ?? '').replace(/\s+/g, ' ').slice(0, 60)}`
            : `✗ 不通：${String(r.error ?? '').slice(0, 300)}`;
        } catch (e) {
          status.className = 'hs-probe bad';
          status.textContent = `✗ 测试失败：${e.message}`;
        } finally {
          test.disabled = false;
          test.textContent = '测试连接';
        }
      });
      row.append(edit, test, status);
      list.append(row);
    }
  } catch (e) {
    $('#hsMep').textContent = '读取失败：' + e.message;
  }
}

function hsProviderForm(p) {
  const form = $('#hsProviderForm');
  form.hidden = false;
  form.dataset.edit = p?.id ?? '';
  form.elements.providerId.value = p?.id ?? '';
  form.elements.label.value = p?.label ?? '';
  form.elements.baseURL.value = p?.baseURL ?? '';
  form.elements.kind.value = p?.kind ?? 'openai';
  form.elements.apiKey.value = '';
  form.elements.model.value = p?.model ?? '';
  form.elements.apiKey.placeholder = p?.hasKey ? '已配置（留空不改）' : '粘贴 API Key';
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function hsSaveProvider(e) {
  e.preventDefault();
  const f = e.target;
  const id = (f.elements.providerId.value || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (!id) { hsToast('Provider ID 必填（小写字母开头）'); return; }
  const provider = {
    id,
    label: f.elements.label.value.trim() || id,
    kind: f.elements.kind.value,
    baseURL: f.elements.baseURL.value.trim(),
    model: f.elements.model.value.trim(),
    ...(f.elements.apiKey.value.trim() ? { apiKey: f.elements.apiKey.value.trim() } : {}),
  };
  try {
    await hsApi('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerPatches: { [id]: provider } }),
    });
    hsToast('已保存供应商');
    f.hidden = true;
    hsLoadSettings();
  } catch (err) {
    hsToast('保存失败：' + err.message);
  }
}

// ── 检查更新 ────────────────────────────────────────
async function hsCheckUpdate(auto = false) {
  const dialog = $('#hsUpdateDialog');
  const title = $('#hsUpdateTitle');
  const body = $('#hsUpdateBody');
  const link = $('#hsUpdateLink');
  if (!auto) {
    title.textContent = '检查更新';
    body.textContent = '正在检查…';
    link.hidden = true;
    dialog.showModal();
  }
  try {
    const r = await hsApi('/api/version/check');
    if (r.error) {
      if (!auto) { title.textContent = '检查失败'; body.textContent = r.error; }
      return;
    }
    // 没有更新源：老实说查不了，别假装「已是最新版」
    if (!r.configured) {
      if (auto) return;
      title.textContent = '这个版本没有更新源';
      body.textContent = `当前版本 ${r.current}。\n\n这个构建没有在线更新地址，所以查不到新版本——不是「已经最新」，是「没地方可查」。\n\n要启用：把 studio/version.json 里的 updateUrl 指向一个返回 { version, notes, url } 的 JSON，之后每次启动就会真的去比对。`;
      link.hidden = true;
      return;
    }
    if (r.hasUpdate) {
      title.textContent = '发现新版本 ' + r.latest;
      body.textContent = `当前版本 ${r.current}，最新版本 ${r.latest}。${r.notes ? '\n' + r.notes : ''}`;
      link.href = r.downloadUrl || 'https://motiongit.com';
      link.hidden = false;
      // 首页被隐藏时不要弹（看不见的模态框会把所有点击吞掉）
      const shell = $('#homeShell');
      if (!dialog.open && shell && !shell.hidden) dialog.showModal();
    } else if (!auto) {
      title.textContent = '已是最新版';
      body.textContent = `当前版本 ${r.current}，已经是最新版本。${r.note ? '\n' + r.note : ''}`;
      link.hidden = true;
    }
  } catch (e) {
    if (!auto) { title.textContent = '检查失败'; body.textContent = e.message; }
  }
}

// ── 启动 ────────────────────────────────────────────
function hsInit() {
  document.querySelectorAll('.hs-nav-btn[data-page]').forEach((b) => b.addEventListener('click', () => hsPage(b.dataset.page)));

  $('#hsCreate')?.addEventListener('click', () => hsAskCreate());
  $('#hsCreate')?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') hsAskCreate(); });
  $('#hsTplFile')?.addEventListener('change', (e) => hsOpenTemplateFile(e.target.files?.[0]));
  // 开始创作：先问用不用模板（拖模板进来那条路不问，因为已经表明意图了）
  $('#hsPickTemplate')?.addEventListener('click', () => { $('#hsCreateDialog').close(); $('#hsTplFile').click(); });
  $('#hsPickBlank')?.addEventListener('click', () => { $('#hsCreateDialog').close(); hsNewBlank(); });
  $('#hsCreateCancel')?.addEventListener('click', () => $('#hsCreateDialog').close());
  // 参考片入口：切到参考片视图（不再单独占一个大界面）
  $('#hsReference')?.addEventListener('click', () => hsShowView('reference'));

  // 把 .motion 拖进整个窗口都能开始创作
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth += 1;
    document.body.classList.add('hs-dragging');
  });
  const endDrag = () => { dragDepth = 0; document.body.classList.remove('hs-dragging'); };
  window.addEventListener('dragleave', (e) => {
    // 拖出窗口时 relatedTarget 为空，直接收；内部元素间移动才按深度算
    if (!e.relatedTarget) { endDrag(); return; }
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('hs-dragging');
  });
  window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  // 拖拽被系统取消（Esc、切窗口、拖到别的应用）时也要收
  window.addEventListener('dragend', endDrag);
  window.addEventListener('blur', endDrag);
  window.addEventListener('drop', (e) => {
    // 不管这次拖的是什么，先把遮罩收掉，否则非模板文件会把界面卡住
    endDrag();
    if (!e.dataTransfer?.files?.length) return;
    const file = [...e.dataTransfer.files].find((f) => /\.(motion|zip)$/i.test(f.name));
    if (file) {
      e.preventDefault();
      hsOpenTemplateFile(file);
      return;
    }
    // 首页拖进视频/音频：直接带去「从参考片剪同款」并开始分析（在剪辑台里拖就交给时间线导入）
    const shell = $('#homeShell');
    if (shell && shell.hidden) return;
    const media = [...e.dataTransfer.files].find((f) => /\.(mp4|mov|mkv|m4v|webm|avi|flv|ts|mp3|wav|m4a|aac|flac)$/i.test(f.name));
    if (!media) return;
    e.preventDefault();
    hsShowView('reference');
    setTimeout(() => window.__reference?.openFile?.(media), 0);
  });

  $('#hsProviderForm')?.addEventListener('submit', hsSaveProvider);
  $('#hsAddProvider')?.addEventListener('click', () => hsProviderForm(null));
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
    const text = document.querySelector('#' + b.dataset.copy)?.textContent ?? '';
    try { await navigator.clipboard.writeText(text); hsToast('已复制'); } catch { hsToast('复制失败'); }
  }));

  $('#hsOpenMotiongit')?.addEventListener('click', () => window.open('https://motiongit.com', '_blank', 'noopener'));

  $('#backHome')?.addEventListener('click', () => { location.hash = '#home'; location.reload(); });
  $('#tplWorkbench')?.addEventListener('click', () => { location.hash = '#templates'; location.reload(); });
  $('#hsCheckUpdate')?.addEventListener('click', () => hsCheckUpdate(false));
  $('#hsUpdateClose')?.addEventListener('click', () => $('#hsUpdateDialog').close());

  // 直接在首页 / 深链进入
  const hash = location.hash.replace(/^#/, '');
  const deep = hash.match(/^(timeline|templates|reference|chat)(\/|$)/);
  if (deep) hsShowView(deep[1]);
  else hsShowView('home');
  hsPage('home');
  // 每次打开软件检查一次：有新版本才弹，已是最新就安静
  setTimeout(() => hsCheckUpdate(true), 1200);
}

window.__home = { show: hsPage, page: hsPage, showView: hsShowView, recent: hsLoadRecent, openTemplateFile: hsOpenTemplateFile };

hsInit();


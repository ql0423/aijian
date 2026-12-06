// ai剪 · 时间线：自己的工程格式 + 本地预览 + 轨道编辑 + 出片
import { slip, slide } from './ops.js';
import { buildSrt, parseSrt } from './srt.js';

const $ = (s) => document.querySelector(s);

const LABEL_W = 96;
const MIN_ZOOM = 8;
const MAX_ZOOM = 400;

import { collectSnapTargets, resolveSnap } from './snap.js';

import { clipsInRect, rectFromPoints } from './select.js';

import { adjustTransition, transitionWidth } from './transitions.js';

const state = {
  project: null,
  zoom: 60,
  time: 0,
  playing: false,
  selected: null,
  extra: new Set(),        // Shift+点选的片段（成组用）
  blade: false,
  snap: true,              // 吸附开关（按住 Alt 临时关掉）
  snapGrid: 0.5,           // 网格吸附步长（秒），0 表示不贴网格
  lastSnap: null,          // 最近一次吸附到的位置（画提示用）
  fastPreview: false,      // 拖动/擦洗时跳过逐像素处理
  missing: null,          // 找不到的素材路径集合
  maskDraw: null,         // 正在手画的多边形蒙版
  library: null,           // 内置素材库清单
  libCat: 'all',           // 素材库当前分类
  media: new Map(),
  dragging: null,
  undo: [],
  redo: [],
  exporting: false,
};

const canvas = $('#tlCanvas');
const ctx = canvas.getContext('2d');

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fmt = (t) => {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
};
const uid = (p) => `${p}-${Math.random().toString(36).slice(2, 9)}`;

async function api(path, body) {
  // 第二个参数默认按 JSON 发；传 { raw } 就发原始字节（上传文件用）
  const opts = body && body.raw
    ? { method: 'POST', headers: body.headers ?? { 'Content-Type': 'application/octet-stream' }, body: body.raw }
    : body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }
      : {};
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

// ── 撤销 / 重做 ─────────────────────────────────────
/** 撤销栈写进 localStorage：刷新/重开工程还能接着撤 */
const UNDO_KEEP = 20;
const undoKey = (id) => 'aijian.undo.' + id;
function persistUndo() {
  const id = state.project?.id;
  if (!id) return;
  try {
    const payload = JSON.stringify({ undo: state.undo.slice(-UNDO_KEEP), redo: state.redo.slice(-UNDO_KEEP) });
    // 超过 4MB 就别塞了，localStorage 有配额
    if (payload.length < 4_000_000) localStorage.setItem(undoKey(id), payload);
  } catch {
    /* 配额满了就放弃持久化，不影响编辑 */
  }
}
function restoreUndo(id) {
  try {
    const raw = localStorage.getItem(undoKey(id));
    if (!raw) return;
    const data = JSON.parse(raw);
    state.undo = Array.isArray(data.undo) ? data.undo.slice(-UNDO_KEEP) : [];
    state.redo = Array.isArray(data.redo) ? data.redo.slice(-UNDO_KEEP) : [];
  } catch {
    state.undo = [];
    state.redo = [];
  }
}

function snapshot() {
  if (!state.project) return;
  state.undo.push(JSON.stringify(state.project));
  if (state.undo.length > 80) state.undo.shift();
  state.redo.length = 0;
  persistUndo();
}

function undo() {
  if (!state.undo.length) return;
  state.redo.push(JSON.stringify(state.project));
  state.project = JSON.parse(state.undo.pop());
  state.selected = null;
  renderAll();
  persistUndo();
  save();
}

function redo() {
  if (!state.redo.length) return;
  state.undo.push(JSON.stringify(state.project));
  state.project = JSON.parse(state.redo.pop());
  state.selected = null;
  renderAll();
  persistUndo();
  save();
}

// ── 工程 ────────────────────────────────────────────
function newProject() {
  return {
    schema: 'adu-timeline/1',
    id: `p-${Date.now().toString(36)}`,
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
}

function syncAspectControls() {
  const a = document.querySelector('#tlAspect');
  const f = document.querySelector('#tlFit');
  if (a) a.value = state.project?.aspect ?? '';
  if (f) f.value = state.project?.fit ?? 'contain';
}

function setProject(p) {
  state.project = p;
  state.time = 0;
  state.selected = null;
  state.undo = [];
  state.redo = [];
  restoreUndo(p.id);
  $('#tlName').value = p.name;
  renderAll();
  syncAspectControls();
}

let lastVersionAt = 0;
/** 每次保存顺手留个版本快照（最短间隔 90 秒） */
async function maybeSnapshotVersion() {
  const p = state.project;
  if (!p) return;
  if (Date.now() - lastVersionAt < 90_000) return;
  lastVersionAt = Date.now();
  try {
    await api('/api/versions', { id: p.id, project: p, label: '自动保存' });
  } catch { /* 快照失败不影响保存 */ }
}

async function save() {
  if (!state.project) return;
  try {
    const r = await api('/api/projects/save', { project: state.project });
    state.project = { ...state.project, updatedAt: r.project.updatedAt };
    maybeSnapshotVersion();
  } catch (e) {
    console.warn('保存失败', e.message);
  }
}

async function refreshProjects() {
  const box = $('#tlProjects');
  try {
    const { projects } = await api('/api/projects');
    box.innerHTML = '';
    if (!projects.length) {
      box.innerHTML = '<p class="hint">还没有工程，点「新建」。</p>';
      return;
    }
    for (const p of projects) {
      const row = document.createElement('div');
      row.className = `tl-project${state.project?.id === p.id ? ' on' : ''}`;
      row.innerHTML = `<b>${escapeHtml(p.name)}</b><span>${p.clips} 片段 · ${p.duration.toFixed(1)}s</span>`;
      row.addEventListener('click', async () => {
        const { project } = await api(`/api/projects/load?id=${encodeURIComponent(p.id)}`);
        setProject(project);
        refreshProjects();
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'tl-project-del';
      del.title = '删除这个工程';
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!window.confirm(`删除工程「${p.name}」？只删工程文件，素材不动。`)) return;
        try {
          await api(`/api/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          if (state.project?.id === p.id) setProject(newProject());
          refreshProjects();
          flash('已删除');
        } catch (err) {
          flash('删除失败：' + err.message);
        }
      });
      row.append(del);
      box.append(row);
    }
  } catch (e) {
    box.innerHTML = `<p class="hint">读工程列表失败：${escapeHtml(e.message)}</p>`;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── 素材 ────────────────────────────────────────────
async function addMedia() {
  const path = $('#tlMediaPath').value.trim();
  if (!path) return;
  const box = $('#tlMediaList');
  box.innerHTML = '<p class="hint">探测中…</p>';
  try {
    const info = await api(`/api/media/info?path=${encodeURIComponent(path)}`);
    if (!info.ok) throw new Error(info.error);
    state.media.set(path, { info, el: null });
    $('#tlMediaPath').value = '';
    renderMediaList();
  } catch (e) {
    box.innerHTML = `<p class="hint">探测失败：${escapeHtml(e.message)}</p>`;
  }
}

function renderMediaList() {
  const box = $('#tlMediaList');
  box.innerHTML = '';
  for (const [path, item] of state.media) {
    const row = document.createElement('div');
    row.className = 'tl-media-item';
    row.classList.toggle('missing', state.missing?.has(path));
    row.draggable = true;
    row.innerHTML = `
      <img class="tl-media-thumb" loading="lazy" alt="" src="/api/media/thumb?w=120&path=${encodeURIComponent(path)}" />
      <b title="${escapeHtml(path)}">${escapeHtml(item.info.name)}</b>
      <span>${item.info.kind} · ${item.info.duration ? item.info.duration.toFixed(1) + 's' : '静帧'}${item.info.width ? ` · ${item.info.width}×${item.info.height}` : ''}</span>
      <div class="tl-media-actions">
        <button class="ghost small" data-add="v1">→ V1</button>
        <button class="ghost small" data-add="v2">→ V2</button>
        <button class="ghost small" data-add="a1">→ A1</button>
        ${state.missing?.has(path) ? '<button class="ghost small" data-relink="1">重链</button>' : ''}
      </div>`;
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/aijian-media', path);
      e.dataTransfer.effectAllowed = 'copy';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.querySelector('[data-relink]')?.addEventListener('click', () => relinkMedia(path));
    row.querySelectorAll('[data-add]').forEach((btn) => {
      btn.addEventListener('click', () => addClipToTrack(item, btn.dataset.add));
    });
    box.append(row);
  }
}

/** 把素材库里的素材丢到某条轨道的某个时间点 */
function dropMediaOnTrack(track, item, at) {
  const kind = item.info.kind === 'audio' ? 'audio' : item.info.kind === 'image' ? 'image' : 'video';
  if (track.kind === 'text') { flash('字幕轨只能放字幕'); return; }
  if (track.kind === 'audio' && kind !== 'audio') { flash('这条是音频轨'); return; }
  snapshot();
  const duration = kind === 'image'
    ? 4
    : Math.min(item.info.duration || 4, 15);
  const clip = {
    id: uid('c'),
    kind,
    src: item.path,
    label: item.info.name,
    start: at,
    in: 0,
    duration,
    srcDuration: item.info.duration || 0,
    fadeIn: 0.3,
    fadeOut: 0.3,
  };
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
  state.selected = { trackId: track.id, clipId: clip.id };
  growDuration();
  renderAll();
  save();
  flash(`已放入 ${track.name}`);
}

/** 本机文件（拖进窗口或选择器）→ 上传进素材库 */
async function importLocalFiles(files, track = null, at = null) {
  let last = null;
  for (const file of files.slice(0, 20)) {
    try {
      const buf = await file.arrayBuffer();
      const r = await api(`/api/media/upload?name=${encodeURIComponent(file.name)}`, { raw: buf, headers: { 'Content-Type': 'application/octet-stream' } });
      if (r.error) { flash(`${file.name}：${r.error}`); continue; }
      state.media.set(r.path, { info: r.info, el: null });
      last = { path: r.path, info: r.info };
    } catch (e) {
      flash(`${file.name} 上传失败：${e.message}`);
    }
  }
  renderMediaList();
  if (last) {
    // 没指定轨道就放到第一条视频轨的播放头处
    const target = track ?? state.project?.tracks.find((x) => x.kind === 'video' && x.id === 't-v1');
    if (target) dropMediaOnTrack(target, last, at ?? state.time);
    else flash('已加入素材库');
  }
}

/** 重链：把工程里所有指向旧路径的片段换到新文件 */
async function relinkMedia(oldPath) {
  const next = window.prompt('新的文件路径', '');
  if (!next) return;
  const info = await api(`/api/media/info?path=${encodeURIComponent(next)}`);
  if (info.error) { flash('这个文件读不出来：' + info.error); return; }
  snapshot();
  let n = 0;
  for (const tr of state.project.tracks) {
    for (const c of tr.clips) {
      if (c.src === oldPath) { c.src = next; c.srcDuration = info.duration ?? c.srcDuration; n += 1; }
    }
  }
  state.media.delete(oldPath);
  state.media.set(next, { info, el: null });
  state.missing?.delete(oldPath);
  renderAll();
  save();
  flash(`重链了 ${n} 个片段`);
}

/** 检查工程里哪些素材已经不在盘上了 */
async function checkMissingMedia() {
  const paths = [...new Set(state.project.tracks.flatMap((t) => t.clips.map((c) => c.src)).filter(Boolean))];
  if (!paths.length) { flash('工程里还没有素材'); return; }
  const r = await api('/api/media/check', { paths });
  const missing = new Set((r.items ?? []).filter((i) => !i.ok).map((i) => i.path));
  state.missing = missing;
  for (const p of paths) {
    if (!state.media.has(p) && !missing.has(p)) {
      const info = await api(`/api/media/info?path=${encodeURIComponent(p)}`).catch(() => null);
      if (info && !info.error) state.media.set(p, { info, el: null });
    }
  }
  renderMediaList();
  flash(missing.size ? `${missing.size} 个素材找不到，点素材上的「重链」` : '素材都在');
}

function addClipToTrack(item, which) {
  const map = { v1: 't-v1', v2: 't-v2', a1: 't-a1' };
  const track = state.project.tracks.find((t) => t.id === map[which]);
  if (!track) return;
  snapshot();
  const width = state.project.width;
  const height = state.project.height;
  const baseDur = item.info.kind === 'image'
    ? 5
    : Math.max(0.4, Math.min(item.info.duration || 5, 30));

  const clip = {
    id: uid(which === 'a1' ? 'a' : 'c'),
    kind: which === 'a1' ? 'audio' : (item.info.kind === 'image' ? 'image' : 'video'),
    src: item.info.path,
    label: item.info.name,
    srcDuration: item.info.duration || undefined,
    start: Math.round(state.time * 100) / 100,
    in: 0,
    duration: Math.round(baseDur * 100) / 100,
    speed: 1,
    transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
    fadeIn: 0,
    fadeOut: 0,
    volume: 1,
  };
  // 素材比例和画布不一致时，默认铺满（contain），用户可在属性里调
  if (item.info.width && item.info.height) {
    const fit = Math.min(width / item.info.width, height / item.info.height);
    clip._natural = { w: item.info.width, h: item.info.height, fit };
  }
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
  state.selected = { trackId: track.id, clipId: clip.id };
  growDuration();
  renderAll();
  save();
}

function addTextClip() {
  const track = state.project.tracks.find((t) => t.kind === 'text');
  if (!track) return;
  snapshot();
  const clip = {
    id: uid('s'),
    kind: 'text',
    text: '在这里写字幕',
    start: Math.round(state.time * 100) / 100,
    duration: 2.5,
    size: 64,
    color: '#ffffff',
    y: 0.82,
    speed: 1,
    transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
    fadeIn: 0,
    fadeOut: 0,
    volume: 1,
  };
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
  state.selected = { trackId: track.id, clipId: clip.id };
  growDuration();
  renderAll();
  save();
}

function growDuration() {
  const end = Math.max(1, ...state.project.tracks.flatMap((t) => t.clips.map((c) => c.start + c.duration)));
  if (end > state.project.duration) state.project.duration = Math.ceil(end + 2);
}

// ── 渲染 ────────────────────────────────────────────
function renderAll() {
  renderRuler();
  renderTracks();
  renderTransport();
  renderInspector();
  draw();
}

function renderRuler() {
  const ruler = $('#tlRuler');
  const p = state.project;
  ruler.style.width = `${p.duration * state.zoom}px`;
  ruler.innerHTML = '';
  const step = pickStep(state.zoom);
  for (let t = 0; t <= p.duration; t += step) {
    const tick = document.createElement('div');
    tick.className = 'tl-tick';
    tick.style.left = `${t * state.zoom}px`;
    tick.innerHTML = `<i></i><span>${fmt(t).slice(0, 5)}</span>`;
    ruler.append(tick);
  }
  for (const m of p.markers ?? []) {
    const el = document.createElement('div');
    el.className = 'tl-marker';
    el.style.left = `${m.t * state.zoom}px`;
    el.title = m.label || fmt(m.t);
    el.addEventListener('dblclick', () => { setTime(m.t); });
    ruler.append(el);
  }
}

function pickStep(zoom) {
  const target = 90 / zoom;
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  return steps.find((s) => s >= target) ?? 300;
}

function renderTracks() {
  const box = $('#tlTracks');
  const p = state.project;
  box.innerHTML = '';
  for (const track of p.tracks) {
    const row = document.createElement('div');
    row.className = 'tl-track';
    row.dataset.trackId = track.id;

    const label = document.createElement('div');
    label.className = 'tl-track-label';
    label.innerHTML = `<span>${escapeHtml(track.name)}</span>`;
    if (track.kind === 'text') {
      const btn = document.createElement('button');
      btn.className = 'ghost tiny';
      btn.textContent = '＋字幕';
      btn.addEventListener('click', addTextClip);
      label.append(btn);
    } else {
      const mute = document.createElement('button');
      mute.className = 'ghost tiny tl-track-mute' + (track.muted ? ' on' : '');
      mute.textContent = 'M';
      mute.title = '静音';
      mute.addEventListener('click', () => {
        snapshot();
        track.muted = !track.muted;
        renderTracks();
        save();
      });
      const solo = document.createElement('button');
      solo.className = 'ghost tiny tl-track-solo' + (track.solo ? ' on' : '');
      solo.textContent = 'S';
      solo.title = '独奏';
      solo.addEventListener('click', () => {
        snapshot();
        track.solo = !track.solo;
        renderTracks();
        save();
      });
      label.append(mute, solo);
    }

    const lane = document.createElement('div');
    lane.className = `tl-lane ${track.kind}`;
    lane.style.width = `${p.duration * state.zoom}px`;
    lane.addEventListener('pointerdown', (e) => {
      if (e.target !== lane) return;
      e.preventDefault();
      beginMarquee(e);
    });
    lane.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes('text/aijian-media') && !e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      lane.classList.add('drop-hot');
    });
    lane.addEventListener('dragleave', () => lane.classList.remove('drop-hot'));
    lane.addEventListener('drop', async (e) => {
      e.preventDefault();
      lane.classList.remove('drop-hot');
      const rect = lane.getBoundingClientRect();
      const at = Math.max(0, Math.round(((e.clientX - rect.left) / state.zoom) * 100) / 100);
      const path = e.dataTransfer.getData('text/aijian-media');
      if (path) {
        const item = state.media.get(path);
        if (item) dropMediaOnTrack(track, item, at);
        return;
      }
      if (e.dataTransfer.files?.length) {
        await importLocalFiles([...e.dataTransfer.files], track, at);
      }
    });

    for (const clip of track.clips) lane.append(buildClipEl(track, clip));

    row.append(label, lane);
    box.append(row);
  }
}

// ── 波形 ────────────────────────────────────────────
const waveCache = new Map();

async function drawWaveform(el, clip) {
  const width = Math.min(2400, Math.round(clip.duration * state.zoom));
  if (width < 10) return;
  const buckets = Math.max(24, Math.min(1400, Math.round(width / 2)));
  const key = `${clip.src}|${clip.in ?? 0}|${clip.duration}|${buckets}`;
  let peaks = waveCache.get(key);
  if (!peaks) {
    try {
      const r = await api(`/api/media/waveform?path=${encodeURIComponent(clip.src)}` +
        `&buckets=${buckets}&start=${clip.in ?? 0}&duration=${clip.duration}`);
      if (!r.ok) return;
      peaks = r.peaks;
      waveCache.set(key, peaks);
    } catch {
      return;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.className = 'tl-wave';
  canvas.width = buckets;
  canvas.height = 40;
  const c = canvas.getContext('2d');
  c.fillStyle = 'rgba(140,220,180,.5)';
  peaks.forEach((p, i) => {
    const h = Math.max(1, p * 36);
    c.fillRect(i, 20 - h / 2, 1, h);
  });
  el.prepend(canvas);
}

function buildClipEl(track, clip) {
  const el = document.createElement('div');
  el.className = `tl-clip ${clip.kind}`;
  if (state.selected?.clipId === clip.id) el.classList.add('on');
  else if (state.extra.has(clip.id)) el.classList.add('on', 'extra');
  else if (clip.groupId && state.selected) {
    const sel = selectedClip();
    if (sel && sel.clip.groupId === clip.groupId) el.classList.add('on', 'grouped');
  }
  el.style.left = `${clip.start * state.zoom}px`;
  el.style.width = `${Math.max(6, clip.duration * state.zoom)}px`;
  el.dataset.clipId = clip.id;

  const name = clip.kind === 'text' ? clip.text : clip.label;
  const speedTag = clip.speed && clip.speed !== 1 ? `<i class="tl-badge">${clip.freeze ? '定格' : clip.reversed ? '倒放' : clip.speed + '×'}</i>` : '';
  const keyTag = (clip.keys?.length ?? 0) > 0 ? `<i class="tl-badge tk">◆${clip.keys.length}</i>` : '';
  const transTag = clip.transitionIn ? '<i class="tl-badge tr">转场</i>' : '';
  const groupTag = clip.groupId ? '<i class="tl-badge gp">组</i>' : '';
  const proxyTag = clip.proxy ? '<i class="tl-badge px">代理</i>' : '';
  el.innerHTML = `<span class="tl-clip-name">${escapeHtml(name || '')}</span>${speedTag}${keyTag}${transTag}${groupTag}${proxyTag}
    <i class="tl-handle l"></i><i class="tl-handle r"></i>`;

  // 转场区域：拖它右边缘就能改时长（前一段会跟着伸缩）
  if (clip.transitionIn) {
    const idx = track.clips.indexOf(clip);
    const prevClip = idx > 0 ? track.clips[idx - 1] : null;
    if (prevClip) {
      const zone = document.createElement('div');
      zone.className = 'tl-trans';
      zone.style.width = transitionWidth(clip.transitionIn.duration, state.zoom) + 'px';
      zone.title = `转场 ${clip.transitionIn.duration.toFixed(2)}s（拖右边缘调整）`;
      const grip = document.createElement('i');
      grip.className = 'tl-trans-grip';
      zone.append(grip);
      el.append(zone);
      grip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        beginTransitionDrag(e, track, prevClip, clip, zone);
      });
    }
  }

  // 音频/视频片段画出波形
  if (clip.kind !== 'text' && clip.src) drawWaveform(el, clip);

  el.addEventListener('pointerdown', (e) => {
    if (e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (state.extra.has(clip.id)) state.extra.delete(clip.id);
      else state.extra.add(clip.id);
      state.selected = { trackId: track.id, clipId: clip.id };
      renderAll();
      return;
    }
    if (state.blade) {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      splitClipAt(track, clip, clip.start + ((e.clientX - rect.left) / state.zoom));
      return;
    }
    beginClipDrag(e, track, clip, el);
  });
  return el;
}

// ── 拖拽 / 裁剪 ─────────────────────────────────────
/** 拖转场右边缘：同时调整转场时长和前一段长度 */
function beginTransitionDrag(e, track, prevClip, clip, zone) {
  snapshot();
  state.selected = { trackId: track.id, clipId: clip.id };
  const x0 = e.clientX;
  const d0 = clip.transitionIn.duration;
  const prevEl = document.querySelector(`.tl-clip[data-clip-id="${prevClip.id}"]`);

  const move = (ev) => {
    const dx = (ev.clientX - x0) / state.zoom;
    const r = adjustTransition({ duration: d0, delta: dx, clip, prev: prevClip });
    clip.transitionIn.duration = r.duration;
    prevClip.duration = r.prevDuration;
    zone.style.width = transitionWidth(r.duration, state.zoom) + 'px';
    zone.title = `转场 ${r.duration.toFixed(2)}s${r.clamped ? '（已到上限）' : ''}`;
    if (prevEl) prevEl.style.width = `${Math.max(6, prevClip.duration * state.zoom)}px`;
    renderInspector();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    renderAll();
    save();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function beginClipDrag(e, track, clip, el) {
  e.preventDefault();
  e.stopPropagation();
  state.selected = { trackId: track.id, clipId: clip.id };
  const rect = el.getBoundingClientRect();
  const mode = e.clientX - rect.left < 8 ? 'trim-l'
    : rect.right - e.clientX < 8 ? 'trim-r'
      : 'move';

  snapshot();
  // 同组片段要一起动
  const companions = [];
  if (clip.groupId) {
    for (const t of state.project.tracks) {
      for (const c of t.clips) {
        if (c === clip) continue;
        if (c.groupId === clip.groupId) companions.push({ clip: c, start0: c.start });
      }
    }
  }
  for (const id of state.extra) {
    if (id === clip.id) continue;
    for (const t of state.project.tracks) {
      const c = t.clips.find((x) => x.id === id);
      if (c) companions.push({ clip: c, start0: c.start });
    }
  }
  state.dragging = { mode, track, clip, x0: e.clientX, start0: clip.start, dur0: clip.duration, in0: clip.in ?? 0, companions };
  state.fastPreview = true;
  el.setPointerCapture(e.pointerId);
  document.body.classList.add('tl-dragging');
  renderInspector();

  const onMove = (ev) => dragMove(ev);
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    dragEnd();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}

let marqueeEl = null;

/** 在空白处拖出选框，选中所有碰到的片段 */
function beginMarquee(e) {
  const x0 = e.clientX;
  const y0 = e.clientY;
  let moved = false;

  marqueeEl = document.createElement('div');
  marqueeEl.className = 'tl-marquee';
  document.body.append(marqueeEl);

  const move = (ev) => {
    if (Math.abs(ev.clientX - x0) > 3 || Math.abs(ev.clientY - y0) > 3) moved = true;
    const r = rectFromPoints(x0, y0, ev.clientX, ev.clientY);
    marqueeEl.style.left = `${r.x}px`;
    marqueeEl.style.top = `${r.y}px`;
    marqueeEl.style.width = `${r.w}px`;
    marqueeEl.style.height = `${r.h}px`;
  };

  const up = (ev) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    marqueeEl?.remove();
    marqueeEl = null;

    const rect = rectFromPoints(x0, y0, ev.clientX, ev.clientY);
    if (!moved) {
      state.selected = null;
      state.extra.clear();
      renderAll();
      return;
    }

    const boxes = [];
    for (const el of document.querySelectorAll('.tl-clip')) {
      const b = el.getBoundingClientRect();
      const row = el.closest('.tl-track');
      boxes.push({
        trackId: row?.dataset.trackId ?? '',
        clipId: el.dataset.clipId ?? '',
        x: b.left, y: b.top, w: b.width, h: b.height,
      });
    }
    const hits = clipsInRect(boxes, rect);
    if (!hits.length) {
      if (!ev.shiftKey) { state.selected = null; state.extra.clear(); }
      renderAll();
      return;
    }
    if (ev.shiftKey) {
      for (const h of hits) state.extra.add(h.clipId);
      state.selected = { trackId: hits[0].trackId, clipId: hits[0].clipId };
    } else {
      state.selected = { trackId: hits[0].trackId, clipId: hits[0].clipId };
      state.extra = new Set(hits.slice(1).map((h) => h.clipId));
    }
    renderAll();
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

function snapTime(t, ignoreClip, disabled = false) {
  const p = state.project;
  if (!p || !state.snap || disabled) {
    state.lastSnap = null;
    return t;
  }
  // 8px 换算成秒：缩放越大，吸附窗口越窄，手感一致
  const tol = 8 / state.zoom;
  const candidates = collectSnapTargets(p, { playhead: state.time, ignoreClipId: ignoreClip?.id ?? '' });
  const r = resolveSnap({ value: t, candidates, tolerance: tol, gridStep: state.snapGrid });
  state.lastSnap = r.snapped ? { at: r.value, kind: r.kind } : null;
  return r.value;
}

let dragTip = null;
function showDragTip(ev, text, snapped) {
  if (!dragTip) {
    dragTip = document.createElement('div');
    dragTip.className = 'tl-drag-tip';
    document.body.append(dragTip);
  }
  dragTip.textContent = text;
  dragTip.classList.toggle('snapped', Boolean(snapped));
  dragTip.style.left = `${ev.clientX + 14}px`;
  dragTip.style.top = `${ev.clientY - 30}px`;
}
function hideDragTip() {
  dragTip?.remove();
  dragTip = null;
}

function dragMove(ev) {
  const d = state.dragging;
  if (!d) return;
  const dt = (ev.clientX - d.x0) / state.zoom;
  const { clip } = d;

  if (d.mode === 'move') {
    const newStart = Math.round(Math.max(0, snapTime(d.start0 + dt, clip, ev.altKey)) * 100) / 100;
    const delta = newStart - clip.start;
    clip.start = newStart;
    for (const c of d.companions ?? []) {
      c.clip.start = Math.round(Math.max(0, c.start0 + delta) * 100) / 100;
      const cel = document.querySelector(`.tl-clip[data-clip-id="${c.clip.id}"]`);
      if (cel) cel.style.left = `${c.clip.start * state.zoom}px`;
    }
  } else if (d.mode === 'trim-r') {
    const end = snapTime(d.start0 + d.dur0 + dt, clip, ev.altKey);
    clip.duration = Math.round(Math.max(0.1, end - clip.start) * 100) / 100;
  } else {
    let start = snapTime(d.start0 + dt, clip, ev.altKey);
    start = clamp(start, 0, d.start0 + d.dur0 - 0.1);
    const delta = start - d.start0;
    clip.start = Math.round(start * 100) / 100;
    clip.duration = Math.round((d.dur0 - delta) * 100) / 100;
    if (clip.kind !== 'text' && clip.in !== undefined) {
      clip.in = Math.max(0, Math.round((d.in0 + delta) * 100) / 100);
    }
  }

  const el = document.querySelector(`.tl-clip[data-clip-id="${clip.id}"]`);
  if (el) {
    el.style.left = `${clip.start * state.zoom}px`;
    el.style.width = `${Math.max(6, clip.duration * state.zoom)}px`;
  }
  renderInspector();
  const snapText = state.lastSnap
    ? `${state.lastSnap.kind === 'grid' ? '网格 ' : '⇥ '}${clip.start.toFixed(2)}s`
    : `${clip.start.toFixed(2)}s`;
  showDragTip(ev, snapText, Boolean(state.lastSnap));
}

function dragEnd() {
  state.dragging = null;
  state.lastSnap = null;
  state.fastPreview = false;
  hideDragTip();
  draw();   // 松手补一帧全质量
  document.body.classList.remove('tl-dragging');
  if (state.project) {
    for (const t of state.project.tracks) t.clips.sort((a, b) => a.start - b.start);
    growDuration();
    renderAll();
    save();
  }
}

// ── 播放头 ──────────────────────────────────────────
function setTime(t) {
  state.time = clamp(t, 0, state.project?.duration ?? 0);
  positionPlayhead();
  renderTransport();
  draw();
}

function positionPlayhead() {
  const head = $('#tlPlayhead');
  const content = $('#tlContent');
  head.style.left = `${LABEL_W + state.time * state.zoom - $('#tlScroll').scrollLeft}px`;
  head.style.height = `${content.offsetHeight}px`;
}

function beginScrub(e) {
  const rect = $('#tlRuler').getBoundingClientRect();
  state.fastPreview = true;
  e.preventDefault?.();
  const move = (ev) => setTime((ev.clientX - rect.left) / state.zoom);
  move(e);
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    state.fastPreview = false;
    draw();   // 松手补一帧全质量
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// ── 预览 ────────────────────────────────────────────
function mediaEl(src, kind) {
  let item = state.media.get(src);
  if (!item) {
    item = { info: { path: src, kind }, el: null };
    state.media.set(src, item);
  }
  if (!item.el) {
    if (kind === 'image') {
      const img = new Image();
      img.src = `/api/media/stream?path=${encodeURIComponent(src)}`;
      item.el = img;
    } else {
      const v = document.createElement('video');
      v.src = `/api/media/stream?path=${encodeURIComponent(src)}`;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      item.el = v;
    }
  }
  return item.el;
}

function activeClips(t) {
  const out = [];
  for (const track of state.project.tracks) {
    for (const clip of track.clips) {
      if (t >= clip.start && t < clip.start + clip.duration) out.push({ track, clip });
    }
  }
  return out;
}

/** 速度曲线在输出进度 p 处的瞬时倍速 */
function rampSpeedAt(clip, p) {
  const r = clip.speedRamp;
  if (!r) return clip.speed || 1;
  const k = Math.max(0, Math.min(1, p));
  return r.from + (r.to - r.from) * k;
}

/** 速度曲线累计消耗的源时间：∫0^p m dp * duration */
function rampSourceOffset(clip, p) {
  const r = clip.speedRamp;
  const base = (clip.speed || 1);
  const T = clip.duration;
  const k = Math.max(0, Math.min(1, p));
  if (!r) return T * base * k;
  const m0 = r.from;
  const m1 = r.to;
  return T * (m0 * k + (m1 - m0) * k * k / 2);
}

function clipLocalTime(clip, t) {
  const rel = t - clip.start;
  if (clip.freeze) return clip.in ?? 0;
  if (clip.speedRamp) {
    const p = clip.duration > 0 ? rel / clip.duration : 0;
    const off = rampSourceOffset(clip, p);
    return Math.max(0, clip.reversed ? (clip.in ?? 0) + rampSourceOffset(clip, 1) - off : (clip.in ?? 0) + off);
  }
  const speed = clip.speed || 1;
  if (clip.reversed) {
    const srcDur = clip.duration * speed;
    return Math.max(0, (clip.in ?? 0) + srcDur - rel * speed);
  }
  return (clip.in ?? 0) + rel * speed;
}

/** 关键帧插值：没有关键帧就用静态 transform */
function keyframeAt(clip, t) {
  const tr = clip.transform ?? {};
  const base = {
    scale: tr.scale ?? 1, x: tr.x ?? 0, y: tr.y ?? 0, opacity: tr.opacity ?? 1,
    rotate: tr.rotate ?? 0, blur: clip.blur ?? 0, vignette: clip.effects?.vignette ?? 0,
  };
  const keys = Array.isArray(clip.keys) ? clip.keys : [];
  if (!keys.length) return base;
  const rel = clamp(t - clip.start, 0, clip.duration);
  if (rel <= keys[0].t) return { ...base, ...pick(keys[0]) };
  const last = keys[keys.length - 1];
  if (rel >= last.t) return { ...base, ...pick(last) };
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i];
    const b = keys[i + 1];
    if (rel >= a.t && rel <= b.t) {
      let p = (rel - a.t) / ((b.t - a.t) || 1);
      const easeP = clip.easing === 'smooth' ? p * p * (3 - 2 * p) : p;
      const num = (k) => (typeof k === 'number' ? k : 0);
      return {
        scale: a.scale + (b.scale - a.scale) * easeP,
        x: a.x + (b.x - a.x) * easeP,
        y: a.y + (b.y - a.y) * easeP,
        opacity: a.opacity + (b.opacity - a.opacity) * easeP,
        rotate: num(a.rotate) + (num(b.rotate) - num(a.rotate)) * easeP,
        blur: num(a.blur) + (num(b.blur) - num(a.blur)) * easeP,
        vignette: num(a.vignette) + (num(b.vignette) - num(a.vignette)) * easeP,
      };
    }
  }
  return base;
}

const pick = (k) => ({
  scale: k.scale, x: k.x, y: k.y, opacity: k.opacity,
  rotate: k.rotate, blur: k.blur, vignette: k.vignette,
});

/** 同轨前后重叠量 —— 重叠区做交叉溶解 */
function overlapFor(track, clip) {
  const i = track.clips.indexOf(clip);
  const prev = i > 0 ? track.clips[i - 1] : null;
  const next = i >= 0 && i + 1 < track.clips.length ? track.clips[i + 1] : null;
  return {
    inOverlap: prev ? Math.max(0, prev.start + prev.duration - clip.start) : 0,
    outOverlap: next ? Math.max(0, clip.start + clip.duration - next.start) : 0,
  };
}

function fadeAlpha(clip, t) {
  const rel = t - clip.start;
  let a = 1;
  if (clip.fadeIn > 0) a = Math.min(a, rel / clip.fadeIn);
  if (clip.fadeOut > 0) a = Math.min(a, (clip.duration - rel) / clip.fadeOut);
  return clamp(a, 0, 1);
}

/** 把转场换算成绘制参数：alpha、横向偏移、缩放、擦除比例 */
function transitionMods(track, clip, t, W) {
  const mods = { alpha: 1, dx: 0, dy: 0, scale: 1, wipe: 1, iris: 1, flash: 0, dark: 0 };
  const inc = transitionState(track, clip, t);
  if (inc) {
    const p = inc.p;
    if (inc.type === 'dissolve') mods.alpha *= p;
    else if (inc.type === 'zoom') { mods.alpha *= p; mods.scale *= 1 + 0.28 * (1 - p); }
    else if (inc.type === 'push') mods.dx += (1 - p) * W;
    else if (inc.type === 'wipe') mods.wipe = p;
    else if (inc.type === 'iris') mods.iris = p;
    else if (inc.type === 'flash') { mods.alpha *= p; mods.flash = Math.sin(Math.PI * p); }
    else if (inc.type === 'dipblack') { mods.alpha *= p; mods.dark = Math.sin(Math.PI * p); }
    else if (inc.type === 'slideup') mods.dy += (1 - p) * W * 0.8;
    else if (inc.type === 'pushleft') mods.dx -= (1 - p) * W;
    else if (inc.type === 'pushdown') mods.dy -= (1 - p) * W * 0.8;
  }
  const out = exitState(track, clip, t);
  if (out) {
    const p = out.p;
    if (out.type === 'push') mods.dx -= p * W;
    else if (out.type === 'slideup') mods.dy -= p * W * 0.8;
    else if (out.type === 'pushleft') mods.dx += p * W;
    else if (out.type === 'pushdown') mods.dy += p * W * 0.8;
    else if (out.type === 'wipe') mods.wipe = 1 - p;
    else if (out.type === 'iris') mods.iris = 1 - p;
    else mods.alpha *= (1 - p);
  }
  return mods;
}

// 性能探针：只有带 ?bench=1 才暴露（不影响正常使用）
if (typeof location !== 'undefined' && location.search.includes('bench=1')) {
  window.addEventListener('load', () => {
    window.__aiJian = {
      get state() { return state; },
      draw,
      setTime,
      renderAll,
      renderMediaList,
      undo,
      redo,
    };
  });
}

// ── 手画多边形蒙版 ──────────────────────────────────
/** 进入画蒙版模式：在预览上点几个点，Enter 完成 */
function startMaskDraw(clip) {
  state.maskDraw = { clipId: clip.id, points: [] };
  state.selected = { trackId: state.selected?.trackId ?? null, clipId: clip.id };
  canvas.classList.add('mask-drawing');
  flash('在画面上点出蒙版轮廓，Enter 完成，Esc 取消');
  draw();
}

function cancelMaskDraw() {
  if (!state.maskDraw) return;
  state.maskDraw = null;
  canvas.classList.remove('mask-drawing');
  draw();
}

/** 把多边形渲染成遮罩 PNG 并上传（出片用） */
async function commitMaskDraw() {
  const m = state.maskDraw;
  if (!m) return;
  if (m.points.length < 3) { flash('至少点 3 个点'); return; }
  const clip = findClipById(m.clipId);
  if (!clip) { cancelMaskDraw(); return; }
  const W = state.project.width;
  const H = state.project.height;
  const feather = clip.mask?.feather ?? 0.1;

  // 离屏画遮罩：黑底白多边形（羽化交给模糊）
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  g.save();
  if (feather > 0) g.filter = `blur(${Math.max(1, feather * Math.min(W, H) * 0.05)}px)`;
  g.fillStyle = '#fff';
  g.beginPath();
  m.points.forEach(([px, py], i) => {
    if (i === 0) g.moveTo(px * W, py * H);
    else g.lineTo(px * W, py * H);
  });
  g.closePath();
  g.fill();
  g.restore();

  let file = '';
  try {
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    const buf = await blob.arrayBuffer();
    const r = await api('/api/mask/png', { raw: buf, headers: { 'Content-Type': 'image/png' } });
    file = r.path ?? '';
  } catch (e) {
    flash('遮罩上传失败：' + e.message);
  }

  snapshot();
  clip.mask = {
    type: 'polygon',
    points: m.points,
    feather,
    ...(file ? { file } : {}),
  };
  state.maskDraw = null;
  canvas.classList.remove('mask-drawing');
  renderAll();
  save();
  flash(`蒙版画好了（${m.points.length} 个点）`);
}

function findClipById(id) {
  for (const tr of state.project?.tracks ?? []) {
    const c = tr.clips.find((x) => x.id === id);
    if (c) return c;
  }
  return null;
}

function draw() {
  const p = state.project;
  if (!p) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);

  const list = activeClips(state.time);
  // 轨道数组靠前的在上层：从下往上画；同轨内按起点顺序画，后出现的压在上面
  for (const track of state.project.tracks.slice().reverse()) {
    if (track.kind === 'audio') continue;
    const clips = track.clips
      .filter((c) => state.time >= c.start && state.time < c.start + c.duration)
      .sort((a, b) => a.start - b.start);
    for (const clip of clips) {
      if (clip.kind === 'text') drawText(clip, W, H, track);
      else if (clip.kind === 'sequence') drawSequence(clip, W, H, track);
      else drawVisual(clip, W, H, track);
    }
  }

  // 手画蒙版时的轮廓与点
  if (state.maskDraw) {
    const pts = state.maskDraw.points;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(124,108,255,.95)';
    ctx.fillStyle = 'rgba(124,108,255,.9)';
    if (pts.length) {
      ctx.beginPath();
      pts.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(px * W, py * H);
        else ctx.lineTo(px * W, py * H);
      });
      if (pts.length >= 3) ctx.closePath();
      ctx.stroke();
      for (const [px, py] of pts) {
        ctx.beginPath();
        ctx.arc(px * W, py * H, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  if (!list.some(({ track }) => track.kind !== 'audio')) {
    ctx.fillStyle = 'rgba(255,255,255,.18)';
    ctx.font = '22px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('把素材放到轨道上', W / 2, H / 2);
    ctx.textAlign = 'left';
  }
  ctx.globalAlpha = 1;
}

function applyTransform(clip, W, H) {
  const tr = keyframeAt(clip, state.time);
  const cx = W / 2 + (tr.x ?? 0) * W;
  const cy = H / 2 + (tr.y ?? 0) * H;
  ctx.translate(cx, cy);
  ctx.rotate(((clip.transform?.rotate ?? 0) * Math.PI) / 180);
  ctx.scale(tr.scale ?? 1, tr.scale ?? 1);
  ctx.translate(-W / 2, -H / 2);
}

const off = { canvas: null, ctx: null };
function ensureOff(W, H) {
  if (!off.canvas) {
    off.canvas = document.createElement('canvas');
    off.ctx = off.canvas.getContext('2d');
  }
  if (off.canvas.width !== W || off.canvas.height !== H) {
    off.canvas.width = W;
    off.canvas.height = H;
  }
  return off.ctx;
}

/** 取某个时刻的蒙版（有跟随点就插值中心） */
function maskAtTime(clip, mask, time) {
  if (!mask || !Array.isArray(mask.track) || mask.track.length < 2) return mask;
  const pts = mask.track;
  const rel = Math.max(0, Math.min(clip.duration, time - clip.start));
  let x = pts[0].x;
  let y = pts[0].y;
  if (rel <= pts[0].t) {
    x = pts[0].x; y = pts[0].y;
  } else if (rel >= pts[pts.length - 1].t) {
    x = pts[pts.length - 1].x; y = pts[pts.length - 1].y;
  } else {
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]; const b = pts[i + 1];
      if (rel >= a.t && rel <= b.t) {
        const p = (rel - a.t) / ((b.t - a.t) || 1);
        x = a.x + (b.x - a.x) * p;
        y = a.y + (b.y - a.y) * p;
        break;
      }
    }
  }
  return { ...mask, x, y };
}

function maskPathOn(c, mask, W, H) {
  c.fillStyle = '#fff';
  if (mask.type === 'polygon' && Array.isArray(mask.points) && mask.points.length >= 3) {
    c.beginPath();
    mask.points.forEach(([px, py], i) => {
      if (i === 0) c.moveTo(px * W, py * H);
      else c.lineTo(px * W, py * H);
    });
    c.closePath();
    c.fill();
    return;
  }
  if (mask.type === 'circle') {
    const cx = mask.x * W;
    const cy = mask.y * H;
    const r = Math.max(2, (mask.w * W) / 2);
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.fill();
  } else {
    const w = Math.max(2, mask.w * W);
    const h = Math.max(2, mask.h * H);
    c.fillRect(mask.x * W - w / 2, mask.y * H - h / 2, w, h);
  }
}

function colorFilter(clip) {
  const c = clip.color ?? {};
  const b = c.brightness ?? 1;
  const ct = c.contrast ?? 1;
  const s = c.saturation ?? 1;
  const blur = clip.blur ?? 0;
  const parts = [];
  if (b !== 1 || ct !== 1 || s !== 1) parts.push(`brightness(${b}) contrast(${ct}) saturate(${s})`);
  if (blur > 0) parts.push(`blur(${((blur * canvas.height) / 1080).toFixed(1)}px)`);
  return parts.length ? parts.join(' ') : 'none';
}

/** 把视频/图片按变换画到指定 ctx（不含蒙版与整体 alpha） */
/** 音量关键帧插值（0–2） */
function volumeAt(clip, time) {
  const keys = clip.volumeKeys;
  if (!Array.isArray(keys) || !keys.length) return 1;
  const rel = clamp(time - clip.start, 0, clip.duration);
  if (rel <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (rel >= last.t) return last.v;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i];
    const b = keys[i + 1];
    if (rel >= a.t && rel <= b.t) {
      const p = (rel - a.t) / ((b.t - a.t) || 1);
      return a.v + (b.v - a.v) * p;
    }
  }
  return last.v;
}

/** 画中画的框（画布像素） */
function pipRect(clip, W, H) {
  const f = clip.frame;
  if (!f) return null;
  return {
    x: W * f.x,
    y: H * f.y,
    w: Math.max(2, W * f.width),
    h: Math.max(2, H * f.height),
    r: Math.max(0, Math.min(Math.min(W, H) * (f.radius ?? 0) / 100, Math.min(W, H) / 2)),
  };
}

/** 圆角矩形路径 */
function roundRectPath(c, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  c.quadraticCurveTo(x + w, y, x + w, y + rr);
  c.lineTo(x + w, y + h - rr);
  c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  c.lineTo(x + rr, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rr);
  c.lineTo(x, y + rr);
  c.quadraticCurveTo(x, y, x + rr, y);
  c.closePath();
}

function paintClip(c, clip, el, W, H, forceCover = false) {
  const kf = keyframeAt(clip, state.time);
  c.save();
  const cx = W / 2 + (kf.x ?? 0) * W;
  const cy = H / 2 + (kf.y ?? 0) * H;
  c.translate(cx, cy);
  c.rotate((((clip.transform?.rotate ?? 0) + (kf.rotate ?? 0)) * Math.PI) / 180);
  c.scale(kf.scale ?? 1, kf.scale ?? 1);
  c.translate(-W / 2, -H / 2);

  if (clip.kind === 'image') {
    if (el.complete && el.naturalWidth) {
      const cover = forceCover || state.project?.fit === 'cover';
      const scale = cover
        ? Math.max(W / el.naturalWidth, H / el.naturalHeight)
        : Math.min(W / el.naturalWidth, H / el.naturalHeight);
      const w = el.naturalWidth * scale;
      const h = el.naturalHeight * scale;
      c.drawImage(el, (W - w) / 2, (H - h) / 2, w, h);
    }
    c.restore();
    return;
  }

  const local = clipLocalTime(clip, state.time);
  if (state.playing) {
    if (el.paused) el.play().catch(() => {});
    const rate = clip.speedRamp
      ? Math.max(0.25, Math.min(4, rampSpeedAt(clip, (state.time - clip.start) / Math.max(0.001, clip.duration))))
      : 1;
    el.playbackRate = clip.freeze ? 1 : rate;
    if (Math.abs(el.currentTime - local) > 0.25) el.currentTime = local;
  } else {
    if (!el.paused) el.pause();
    if (Math.abs(el.currentTime - local) > 0.04) el.currentTime = local;
  }

  if (el.videoWidth) {
    const cover = forceCover || state.project?.fit === 'cover';
    const scale = cover
      ? Math.max(W / el.videoWidth, H / el.videoHeight)
      : Math.min(W / el.videoWidth, H / el.videoHeight);
    const w = el.videoWidth * scale;
    const h = el.videoHeight * scale;
    c.drawImage(el, (W - w) / 2, (H - h) / 2, w, h);
  } else {
    c.fillStyle = '#101018';
    c.fillRect(0, 0, W, H);
    c.fillStyle = 'rgba(255,255,255,.28)';
    c.font = '18px "PingFang SC", "Microsoft YaHei", sans-serif';
    c.textAlign = 'center';
    c.fillText('素材加载中…', W / 2, H / 2);
    c.textAlign = 'left';
  }
  c.restore();
}

/** 抠像：把接近键色的像素变透明（在离屏画布上做，逐像素） */
function applyChroma(c, W, H, chroma) {
  const hex = (chroma.color ?? '#00ff00').replace('#', '');
  const kr = parseInt(hex.slice(0, 2), 16);
  const kg = parseInt(hex.slice(2, 4), 16);
  const kb = parseInt(hex.slice(4, 6), 16);
  const sim = (chroma.similarity ?? 0.28) * 441;   // 归一化到 RGB 距离
  const blend = Math.max(0.001, (chroma.blend ?? 0.12) * 441);

  const img = c.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    const dr = d[i] - kr;
    const dg = d[i + 1] - kg;
    const db = d[i + 2] - kb;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist < sim) d[i + 3] = 0;
    else if (dist < sim + blend) d[i + 3] = Math.round(d[i + 3] * ((dist - sim) / blend));
  }
  c.putImageData(img, 0, 0);
}

/** 转场状态：这段正在以哪种方式进场（p: 0→1），以及它是否正被下一段推走 */
function transitionState(track, clip, t) {
  const tr = clip.transitionIn;
  if (!tr) return null;
  const d = tr.duration ?? 0.5;
  if (t < clip.start || t >= clip.start + d) return null;
  return { type: tr.type ?? 'dissolve', p: clamp((t - clip.start) / d, 0, 1) };
}

/** 下一段有转场时，这一段需要配合（推、让） */
function exitState(track, clip, t) {
  const i = track.clips.indexOf(clip);
  const next = track.clips[i + 1];
  const tr = next?.transitionIn;
  if (!tr) return null;
  const d = tr.duration ?? 0.5;
  if (t < next.start || t >= next.start + d) return null;
  return { type: tr.type ?? 'dissolve', p: clamp((t - next.start) / d, 0, 1) };
}

/** LUT：按需从服务端取 .cube 解析结果，缓存起来 */
const LUT_CACHE = new Map();
function getLut(path) {
  if (!path) return null;
  const hit = LUT_CACHE.get(path);
  if (hit) return hit.ok ? hit.lut : null;
  LUT_CACHE.set(path, { ok: false, loading: true });
  fetch('/api/lut/json?path=' + encodeURIComponent(path))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('读取失败'))))
    .then((d) => {
      LUT_CACHE.set(path, { ok: true, lut: { size: d.size, domain: d.domain, data: Float32Array.from(d.data) } });
      draw();
    })
    .catch(() => LUT_CACHE.set(path, { ok: false }));
  return null;
}

/** 三线性采样（写进 out，避免每像素分配） */
function sampleLutFast(lut, r, g, b, out) {
  const n = lut.size;
  const [dmin, dmax] = lut.domain;
  const span = (dmax - dmin) || 1;
  const d = lut.data;
  const nm1 = n - 1;
  let x = (r - dmin) / span; x = (x < 0 ? 0 : x > 1 ? 1 : x) * nm1;
  let y = (g - dmin) / span; y = (y < 0 ? 0 : y > 1 ? 1 : y) * nm1;
  let z = (b - dmin) / span; z = (z < 0 ? 0 : z > 1 ? 1 : z) * nm1;
  const x0 = x | 0; const y0 = y | 0; const z0 = z | 0;
  const x1 = x0 < nm1 ? x0 + 1 : nm1;
  const y1 = y0 < nm1 ? y0 + 1 : nm1;
  const z1 = z0 < nm1 ? z0 + 1 : nm1;
  const fx = x - x0; const fy = y - y0; const fz = z - z0;
  const strideY = n * 3;
  const strideZ = n * n * 3;
  const i000 = (z0 * n + y0) * strideY / 3 * 3 + x0 * 3;
  const i100 = i000 + (x1 - x0) * 3;
  const i010 = i000 + (y1 - y0) * strideY;
  const i110 = i010 + (x1 - x0) * 3;
  const i001 = i000 + (z1 - z0) * strideZ;
  const i101 = i001 + (x1 - x0) * 3;
  const i011 = i001 + (y1 - y0) * strideY;
  const i111 = i011 + (x1 - x0) * 3;
  for (let c = 0; c < 3; c += 1) {
    const a000 = d[i000 + c]; const a100 = d[i100 + c];
    const a010 = d[i010 + c]; const a110 = d[i110 + c];
    const a001 = d[i001 + c]; const a101 = d[i101 + c];
    const a011 = d[i011 + c]; const a111 = d[i111 + c];
    const x00 = a000 + (a100 - a000) * fx;
    const x10 = a010 + (a110 - a010) * fx;
    const x01 = a001 + (a101 - a001) * fx;
    const x11 = a011 + (a111 - a011) * fx;
    const y0v = x00 + (x10 - x00) * fy;
    const y1v = x01 + (x11 - x01) * fy;
    out[c] = y0v + (y1v - y0v) * fz;
  }
  return out;
}

/** 三线性采样 */
function sampleLut(lut, r, g, b) {
  const n = lut.size;
  const [dmin, dmax] = lut.domain;
  const span = (dmax - dmin) || 1;
  const cl = (v) => Math.max(0, Math.min(1, (v - dmin) / span));
  const x = cl(r) * (n - 1); const y = cl(g) * (n - 1); const z = cl(b) * (n - 1);
  const x0 = Math.floor(x); const y0 = Math.floor(y); const z0 = Math.floor(z);
  const x1 = Math.min(n - 1, x0 + 1); const y1 = Math.min(n - 1, y0 + 1); const z1 = Math.min(n - 1, z0 + 1);
  const fx = x - x0; const fy = y - y0; const fz = z - z0;
  const d = lut.data;
  const at = (ix, iy, iz, c) => d[((iz * n + iy) * n + ix) * 3 + c];
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const x00 = at(x0, y0, z0, c) + (at(x1, y0, z0, c) - at(x0, y0, z0, c)) * fx;
    const x10 = at(x0, y1, z0, c) + (at(x1, y1, z0, c) - at(x0, y1, z0, c)) * fx;
    const x01 = at(x0, y0, z1, c) + (at(x1, y0, z1, c) - at(x0, y0, z1, c)) * fx;
    const x11 = at(x0, y1, z1, c) + (at(x1, y1, z1, c) - at(x0, y1, z1, c)) * fx;
    out[c] = (x00 + (x10 - x00) * fy) * (1 - fz) + (x01 + (x11 - x01) * fy) * fz;
  }
  return out;
}

/** 把 LUT 作用到一块画布上（先缩到 ≤640 宽） */
function applyLutImage(ctx, W, H, lut) {
  const scale = Math.min(1, 640 / W);
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  const tmp = document.createElement('canvas');
  tmp.width = w; tmp.height = h;
  const tc = tmp.getContext('2d');
  tc.drawImage(ctx.canvas, 0, 0, w, h);
  const img = tc.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const [r, g, b] = sampleLut(lut, d[i] / 255, d[i + 1] / 255, d[i + 2] / 255);
    d[i] = Math.max(0, Math.min(255, Math.round(r * 255)));
    d[i + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
    d[i + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
  }
  tc.putImageData(img, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(tmp, 0, 0, W, H);
  ctx.restore();
}

/** 曲线：控制点 → 0..255 查表 */
const curveCache = new WeakMap();
function curveTable(points) {
  if (Array.isArray(points)) {
    const hit = curveCache.get(points);
    if (hit) return hit;
    const made = buildCurveTable(points);
    curveCache.set(points, made);
    return made;
  }
  return buildCurveTable(points);
}

function buildCurveTable(points) {
  const table = new Uint8Array(256);
  if (!Array.isArray(points) || points.length < 2) {
    for (let i = 0; i < 256; i += 1) table[i] = i;
    return table;
  }
  const pts = points.slice().sort((a, b) => a.x - b.x);
  for (let i = 0; i < 256; i += 1) {
    const x = i / 255;
    let k = 0;
    while (k < pts.length - 2 && x > pts[k + 1].x) k += 1;
    const a = pts[k];
    const b = pts[k + 1];
    const t = b.x === a.x ? 0 : (x - a.x) / (b.x - a.x);
    const y = a.y + (b.y - a.y) * clamp(t, 0, 1);
    table[i] = Math.round(clamp(y, 0, 1) * 255);
  }
  return table;
}

/**
 * 一趟走完曲线 / 抠像 / LUT：只取一次 ImageData
 * 有 LUT 时先缩到 ≤640 宽处理再放大（预览够看，省 4 倍像素）
 */
/** LUT 量化缓存（5bit/通道），按 LUT 对象缓存 */
const lutCaches = new WeakMap();
function lutCacheFor(lut) {
  let entry = lutCaches.get(lut);
  if (entry) return entry;
  const grid = new Float32Array(32768 * 3);
  const out = new Float32Array(3);
  for (let r = 0; r < 32; r += 1) {
    for (let g = 0; g < 32; g += 1) {
      for (let b = 0; b < 32; b += 1) {
        sampleLutFast(lut, r / 31, g / 31, b / 31, out);
        const i = ((r << 10) | (g << 5) | b) * 3;
        grid[i] = out[0]; grid[i + 1] = out[1]; grid[i + 2] = out[2];
      }
    }
  }
  entry = { grid };
  lutCaches.set(lut, entry);
  return entry;
}

function applyPixelPass(c, W, H, { curves, chroma, lut } = {}) {
  const hasCurves = Boolean(curves && (curves.master || curves.r || curves.g || curves.b));
  if (!hasCurves && !chroma?.on && !lut) return;

  const grid3 = lut ? lutCacheFor(lut).grid : null;
  // 没有 LUT 就原地处理；有 LUT 先缩到 ≤640 宽再放大（省 4 倍像素）
  let tc = c;
  let w = W;
  let h = H;
  if (lut) {
    const scale = Math.min(1, 640 / W);
    w = Math.max(1, Math.round(W * scale));
    h = Math.max(1, Math.round(H * scale));
    tc = document.createElement('canvas');
    tc.width = w; tc.height = h;
    tc = tc.getContext('2d', { willReadFrequently: true });
    tc.drawImage(c.canvas, 0, 0, w, h);
  }
  const img = tc.getImageData(0, 0, w, h);
  const d = img.data;

  const master = hasCurves && curves.master ? curveTable(curves.master) : null;
  const tr = hasCurves && curves.r ? curveTable(curves.r) : null;
  const tg = hasCurves && curves.g ? curveTable(curves.g) : null;
  const tb = hasCurves && curves.b ? curveTable(curves.b) : null;

  let kr = 0; let kg = 0; let kb = 0; let sim = 0; let blend = 0;
  if (chroma?.on) {
    const hex = (chroma.color ?? '#00ff00').replace('#', '');
    kr = parseInt(hex.slice(0, 2), 16);
    kg = parseInt(hex.slice(2, 4), 16);
    kb = parseInt(hex.slice(4, 6), 16);
    sim = (chroma.similarity ?? 0.28) * 441;
    blend = Math.max(0.001, (chroma.blend ?? 0.12) * 441);
  }
  const out3 = new Float32Array(3);

  for (let i = 0; i < d.length; i += 4) {
    if (chroma?.on && d[i + 3]) {
      const dr = d[i] - kr;
      const dg = d[i + 1] - kg;
      const db = d[i + 2] - kb;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      if (dist < sim) d[i + 3] = 0;
      else if (dist < sim + blend) d[i + 3] = Math.round(d[i + 3] * ((dist - sim) / blend));
    }
    if (!d[i + 3]) continue;
    if (master) { d[i] = master[d[i]]; d[i + 1] = master[d[i + 1]]; d[i + 2] = master[d[i + 2]]; }
    if (tr) d[i] = tr[d[i]];
    if (tg) d[i + 1] = tg[d[i + 1]];
    if (tb) d[i + 2] = tb[d[i + 2]];
    if (grid3) {
      const idx = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      const j = idx * 3;
      d[i] = grid3[j] * 255; d[i + 1] = grid3[j + 1] * 255; d[i + 2] = grid3[j + 2] * 255;
    }
  }

  if (tc === c) {
    c.putImageData(img, 0, 0);
    return;
  }
  tc.putImageData(img, 0, 0);
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, W, H);
  c.drawImage(tc.canvas, 0, 0, W, H);
  c.restore();
}

/** 把曲线作用到离屏画布上（逐像素） */
function applyCurves(c, W, H, curves) {
  const master = curves.master ? curveTable(curves.master) : null;
  const tr = curves.r ? curveTable(curves.r) : null;
  const tg = curves.g ? curveTable(curves.g) : null;
  const tb = curves.b ? curveTable(curves.b) : null;
  const img = c.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i];
    let g = d[i + 1];
    let b = d[i + 2];
    if (master) { r = master[r]; g = master[g]; b = master[b]; }
    if (tr) r = tr[r];
    if (tg) g = tg[g];
    if (tb) b = tb[b];
    d[i] = r;
    d[i + 1] = g;
    d[i + 2] = b;
  }
  c.putImageData(img, 0, 0);
}

/** 嵌套序列：把子时间线按当前时间画进来 */
function drawSequence(clip, W, H, track) {
  const seq = state.project.sequences?.find((s) => s.id === clip.sequenceId);
  if (!seq) return;
  const local = state.time - clip.start + (clip.in ?? 0);
  if (local < 0 || local > (clip.in ?? 0) + clip.duration) return;

  const kf = keyframeAt(clip, state.time);
  const mods = transitionMods(track, clip, state.time, W);
  ctx.save();
  const cx = W / 2 + (kf.x ?? 0) * W + mods.dx;
  const cy = H / 2 + (kf.y ?? 0) * H;
  ctx.translate(cx, cy);
  ctx.rotate(((clip.transform?.rotate ?? 0) * Math.PI) / 180);
  const s = (kf.scale ?? 1) * mods.scale;
  ctx.scale(s, s);
  ctx.translate(-W / 2, -H / 2);
  ctx.globalAlpha = clamp((kf.opacity ?? 1) * fadeAlpha(clip, state.time) * mods.alpha, 0, 1);

  const prev = state.time;
  state.time = local;
  for (const st of seq.tracks.slice().reverse()) {
    if (st.kind === 'audio') continue;
    const kids = st.clips
      .filter((c) => local >= c.start && local < c.start + c.duration)
      .sort((a, b) => a.start - b.start);
    for (const child of kids) {
      if (child.kind === 'text') drawText(child, W, H, st);
      else if (child.kind === 'sequence') drawSequence(child, W, H, st);
      else drawVisual(child, W, H, st);
    }
  }
  state.time = prev;
  ctx.restore();
}

/** 像素化 / 暗角 / 颗粒（预览） */
function applyPixelate(c, W, H, block) {
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(W / block));
  small.height = Math.max(1, Math.round(H / block));
  const sc = small.getContext('2d');
  sc.drawImage(c.canvas, 0, 0, small.width, small.height);
  c.imageSmoothingEnabled = false;
  c.drawImage(small, 0, 0, W, H);
  c.imageSmoothingEnabled = true;
}

function applyVignette(c, W, H, amount) {
  const g = c.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.max(W, H) * 0.75);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, `rgba(0,0,0,${(0.85 * amount).toFixed(3)})`);
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);
}

function applyGrain(c, W, H, amount) {
  const n = Math.round(1400 * amount);
  c.save();
  for (let i = 0; i < n; i += 1) {
    const x = Math.random() * W;
    const y = Math.random() * H;
    const a = 0.04 + Math.random() * 0.12 * amount;
    c.fillStyle = Math.random() > 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
    c.fillRect(x, y, 1.4, 1.4);
  }
  c.restore();
}

/** 色调滤镜（预览用 canvas 滤镜 + 一层色偏近似） */
const TONE_FILTERS = {
  mono: { filter: 'grayscale(1)', tint: null },
  sepia: { filter: 'sepia(0.85)', tint: null },
  cool: { filter: 'saturate(1.05)', tint: 'rgba(40,110,255,0.10)' },
  warm: { filter: 'saturate(1.05)', tint: 'rgba(255,150,40,0.10)' },
};

function applyTone(c, W, H, tone) {
  const t = TONE_FILTERS[tone];
  if (!t) return;
  if (t.tint) {
    c.save();
    c.globalCompositeOperation = 'overlay';
    c.fillStyle = t.tint;
    c.fillRect(0, 0, W, H);
    c.restore();
  }
}

/** 色调对应的 canvas filter 片段 */
function toneFilterCss(tone) {
  return TONE_FILTERS[tone]?.filter ?? '';
}

function drawVisual(clip, W, H, track) {
  const el = mediaEl(clip.proxy || clip.src, clip.kind);
  const kf = keyframeAt(clip, state.time);
  const mods = transitionMods(track, clip, state.time, W);
  const kenBurnsScale = (() => {
    if (!clip.kenBurns || clip.kind !== 'image') return 1;
    const p = clamp((state.time - clip.start) / Math.max(0.001, clip.duration), 0, 1);
    return clip.kenBurns.from + (clip.kenBurns.to - clip.kenBurns.from) * p;
  })();
  mods.scale *= kenBurnsScale;

  // 摇移：整段里平移一点
  if (clip.kenBurns && clip.kind === 'image') {
    const p = clamp((state.time - clip.start) / Math.max(0.001, clip.duration), 0, 1);
    mods.dx += (clip.kenBurns.panX ?? 0) * W * p;
    mods.dy += (clip.kenBurns.panY ?? 0) * H * p;
  }
  const alpha = clamp((kf.opacity ?? 1) * fadeAlpha(clip, state.time) * mods.alpha, 0, 1);
  const tone = clip.effects?.tone;
  const baseFilter = colorFilter(clip);
  const blurPx = Math.max(0, kf.blur ?? 0);
  const filter = [baseFilter !== 'none' ? baseFilter : '', toneFilterCss(tone), blurPx > 0.2 ? `blur(${blurPx.toFixed(1)}px)` : ''].filter(Boolean).join(' ') || 'none';
  if (el && (clip.kind === 'audio' || clip.kind === 'video')) {
    const anySolo = (state.project?.tracks ?? []).some((x) => x.solo);
    el.muted = Boolean(track?.muted) || (anySolo && !track?.solo);
    el.volume = Math.min(1, Math.max(0, volumeAt(clip, state.time) * (clip.volume ?? 1)));
  }
  const lut = clip.grade?.lut ? getLut(clip.grade.lut) : null;
  const hasMask = Boolean(lut) || (clip.mask && clip.mask.type !== 'none')
    || Boolean(clip.chroma?.on)
    || Boolean(clip.grade?.curves)
    || (clip.effects?.pixelate ?? 1) > 1;

  if (!hasMask) {
    ctx.save();
    if (mods.wipe < 1) {
      ctx.beginPath();
      ctx.rect(0, 0, W * mods.wipe, H);
      ctx.clip();
    }
    if (mods.iris < 1) {
      // 圆形张开：半径从 0 到对角一半
      const maxR = Math.hypot(W / 2, H / 2);
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, maxR * mods.iris, 0, Math.PI * 2);
      ctx.clip();
    }
    ctx.globalAlpha = alpha;
    if (filter !== 'none') ctx.filter = filter;
    ctx.translate(mods.dx, mods.dy);
    const box = pipRect(clip, W, H);
    if (box) {
      ctx.save();
      roundRectPath(ctx, box.x, box.y, box.w, box.h, box.r);
      ctx.clip();
      ctx.translate(box.x, box.y);
      paintClip(ctx, clip, el, box.w, box.h, true);
      ctx.restore();
    }
    if (mods.scale !== 1 && !box) {
      ctx.translate(W / 2, H / 2);
      ctx.scale(mods.scale, mods.scale);
      ctx.translate(-W / 2, -H / 2);
    }
    if (!box) paintClip(ctx, clip, el, W, H);
    ctx.restore();
    if (tone) applyTone(ctx, W, H, tone);
    const vigAmt = kf.vignette ?? clip.effects?.vignette ?? 0;
    if (vigAmt > 0) applyVignette(ctx, W, H, vigAmt);
    if (clip.effects?.grain) applyGrain(ctx, W, H, clip.effects.grain);
    if (mods.flash > 0) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, mods.flash * 0.9);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
    if (mods.dark > 0) {
      ctx.save();
      ctx.globalAlpha = Math.min(1, mods.dark);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
    return;
  }

  // 有蒙版或抠像：先画到离屏
  const oc = ensureOff(W, H);
  oc.setTransform(1, 0, 0, 1, 0, 0);
  oc.clearRect(0, 0, W, H);
  oc.filter = filter;
  paintClip(oc, clip, el, W, H);
  oc.filter = 'none';

  if ((clip.effects?.pixelate ?? 1) > 1) applyPixelate(oc, W, H, clip.effects.pixelate);
  // 快速预览（拖动/擦洗时）跳过逐像素处理，松手再补
  if (!state.fastPreview) {
    applyPixelPass(oc, W, H, { curves: clip.grade?.curves, chroma: clip.chroma, lut });
  }

  if (clip.mask && clip.mask.type !== 'none') {
    oc.save();
    oc.globalCompositeOperation = 'destination-in';
    const featherPx = Math.round((clip.mask.feather ?? 0) * 60);
    if (featherPx > 0) oc.filter = `blur(${featherPx}px)`;
    maskPathOn(oc, maskAtTime(clip, clip.mask, state.time), W, H);
    oc.restore();
    oc.filter = 'none';
  }

  ctx.save();
  ctx.globalAlpha = alpha;
  const offBox = pipRect(clip, W, H);
  if (offBox) {
    ctx.save();
    roundRectPath(ctx, offBox.x + mods.dx, offBox.y + mods.dy, offBox.w, offBox.h, offBox.r);
    ctx.clip();
    ctx.drawImage(off.canvas, offBox.x + mods.dx, offBox.y + mods.dy, offBox.w, offBox.h);
    ctx.restore();
    ctx.restore();
    return;
  }
  if (mods.scale !== 1) {
    ctx.translate(W / 2 + mods.dx, H / 2);
    ctx.scale(mods.scale, mods.scale);
    ctx.translate(-W / 2, -H / 2);
    ctx.drawImage(off.canvas, 0, 0);
  } else {
    ctx.drawImage(off.canvas, mods.dx, 0);
  }
  if (tone) applyTone(ctx, W, H, tone);
  if (clip.effects?.vignette) applyVignette(ctx, W, H, clip.effects.vignette);
  if (clip.effects?.grain) applyGrain(ctx, W, H, clip.effects.grain);
  ctx.restore();
}

/** 字幕样式解析 */
const CAPTION_STYLES = {
  plain: { color: '#ffffff', outline: true, box: null },
  box: { color: '#ffffff', outline: false, box: 'rgba(0,0,0,.62)' },
  yellow: { color: '#ffe066', outline: true, box: null },
  blue: { color: '#ffffff', outline: false, box: 'rgba(30,107,255,.85)' },
};

function styleOf(clip) {
  const key = clip.style ?? state.project?.captionStyle ?? 'plain';
  return CAPTION_STYLES[key] ?? CAPTION_STYLES.plain;
}

/** 整句字幕 + 逐词高亮（预览用 canvas 逐词上色，和出片 ASS 同一套配色） */
function drawKaraoke(clip, W, H, size, cx, y, st) {
  const words = clip.words;
  const line = String(clip.text ?? '').trim();
  const joined = words.map((w) => w.text).join('');
  const noSpace = (s) => s.replace(/\s+/g, '');
  if (noSpace(joined) !== noSpace(line)) return false;

  const local = state.time - clip.start;
  const total = words.reduce((n, w) => n + ctx.measureText(w.text).width, 0);
  let x = cx - total / 2;
  const lineH = size * 1.3;
  // 底：整句先画一遍（统一底色/描边）
  const bg = st.box;
  if (bg) {
    ctx.fillStyle = bg;
    const padX = size * 0.28;
    const padY = size * 0.18;
    ctx.fillRect(cx - total / 2 - padX, y - size * 0.86 - padY, total + padX * 2, lineH + padY);
  }
  ctx.textAlign = 'left';
  for (const w of words) {
    const ww = ctx.measureText(w.text).width;
    const sung = local >= w.start;
    if (st.outline) {
      ctx.lineWidth = Math.max(2, size * 0.09);
      ctx.strokeStyle = 'rgba(0,0,0,.78)';
      ctx.strokeText(w.text, x, y);
    }
    ctx.fillStyle = sung ? '#ffd54a' : st.color;
    ctx.fillText(w.text, x, y);
    x += ww;
  }
  return true;
}

function drawText(clip, W, H, track) {
  const tr = clip.transform ?? {};
  const kf = keyframeAt(clip, state.time);
  const mods = transitionMods(track, clip, state.time, W);
  const size = (clip.size ?? 64) * (H / 1080) * (kf.scale ?? 1);
  ctx.save();
  ctx.globalAlpha = clamp((kf.opacity ?? 1) * fadeAlpha(clip, state.time) * mods.alpha, 0, 1);
  ctx.font = `600 ${size}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const y = (clip.y ?? 0.82) * H + (kf.y ?? 0) * H;
  const cx = W / 2 + (kf.x ?? 0) * W + mods.dx;
  const st = styleOf(clip);
  if (Array.isArray(clip.words) && clip.words.length >= 2) {
    const ok = drawKaraoke(clip, W, H, size, cx, y, st);
    if (ok) { ctx.restore(); return; }
  }
  const lines = wrapText(clip.text ?? '', W * 0.86);
  const lh = size * 1.3;
  const fillBox = (line, yy, fs) => {
    const w = ctx.measureText(line).width;
    const padX = fs * 0.28;
    const padY = fs * 0.18;
    ctx.fillStyle = st.box;
    ctx.fillRect(cx - w / 2 - padX, yy - fs * 0.82 - padY, w + padX * 2, fs * 1.15 + padY * 2);
  };
  lines.forEach((line, i) => {
    const yy = y + (i - (lines.length - 1)) * lh;
    if (st.box) fillBox(line, yy, size);
    if (st.outline) {
      ctx.lineWidth = Math.max(2, size * 0.09);
      ctx.strokeStyle = 'rgba(0,0,0,.72)';
      ctx.strokeText(line, cx, yy);
    }
    ctx.fillStyle = st.color;
    ctx.fillText(line, cx, yy);
  });

  // 译文：小一号，压在原文下面
  if (clip.text2) {
    const size2 = size * 0.74;
    ctx.font = `500 ${size2}px "PingFang SC", "Microsoft YaHei", sans-serif`;
    const lines2 = wrapText(clip.text2, W * 0.86);
    const lh2 = size2 * 1.25;
    lines2.forEach((line, i) => {
      const yy = y + lines.length * lh * 0.5 + size2 + i * lh2;
      if (st.box) fillBox(line, yy, size2);
      if (st.outline) {
        ctx.lineWidth = Math.max(2, size2 * 0.09);
        ctx.strokeStyle = 'rgba(0,0,0,.72)';
        ctx.strokeText(line, cx, yy);
      }
      ctx.fillStyle = st.box ? st.color : 'rgba(255,255,255,.92)';
      ctx.fillText(line, cx, yy);
    });
  }
  ctx.restore();
}

function wrapText(text, maxWidth) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const ch of para) {
      const test = line + ch;
      if (ctx.measureText(test).width > maxWidth && line) {
        out.push(line);
        line = ch;
      } else {
        line = test;
      }
    }
    out.push(line);
  }
  return out;
}

// ── 传送带 ──────────────────────────────────────────
function renderTransport() {
  const snapBtn = $('#tlSnap');
  if (snapBtn) {
    snapBtn.classList.toggle('on', state.snap);
    snapBtn.textContent = state.snap ? `吸附 ${state.snapGrid ? state.snapGrid + 's' : ''}` : '吸附关';
  }
  $('#tlTime').textContent = fmt(state.time);
  $('#tlDur').textContent = `/ ${fmt(state.project?.duration ?? 0)}`;
  $('#tlPlay').textContent = state.playing ? '⏸' : '▶';
  $('#tlZoomLabel').textContent = `${Math.round(state.zoom)} px/s`;
  $('#tlBlade').classList.toggle('on', state.blade);
  $('#tlUndo').disabled = !state.undo.length;
  $('#tlRedo').disabled = !state.redo.length;
}

function selectedClip() {
  if (!state.selected) return null;
  const track = state.project?.tracks.find((t) => t.id === state.selected.trackId);
  const clip = track?.clips.find((c) => c.id === state.selected.clipId);
  return track && clip ? { track, clip } : null;
}

let rafId = null;
let lastTick = 0;
function loop(ts) {
  if (!state.playing) return;
  const dt = lastTick ? Math.min(0.25, (ts - lastTick) / 1000) : 0;
  lastTick = ts;
  let t = state.time + dt;
  if (t >= state.project.duration) t = 0;
  setTime(t);
  rafId = requestAnimationFrame(loop);
}

function togglePlay() {
  state.playing = !state.playing;
  lastTick = 0;
  if (state.playing) rafId = requestAnimationFrame(loop);
  else if (rafId) cancelAnimationFrame(rafId);
  renderTransport();
  draw();
}

// ── 编辑操作 ────────────────────────────────────────
function deleteSelected(ripple = false) {
  const sel = selectedClip();
  if (!sel) return;
  snapshot();
  const targets = [{ track: sel.track, clip: sel.clip }];
  if (sel.clip.groupId) {
    for (const t of state.project.tracks) {
      for (const c of t.clips) {
        if (c !== sel.clip && c.groupId === sel.clip.groupId) targets.push({ track: t, clip: c });
      }
    }
  }
  for (const id of state.extra) {
    if (id === sel.clip.id) continue;
    for (const t of state.project.tracks) {
      const c = t.clips.find((x) => x.id === id);
      if (c && !targets.some((x) => x.clip === c)) targets.push({ track: t, clip: c });
    }
  }
  for (const { track, clip } of targets) {
    const idx = track.clips.indexOf(clip);
    if (idx < 0) continue;
    track.clips.splice(idx, 1);
    if (ripple) {
      for (const c of track.clips) {
        if (c.start > clip.start - 0.001) c.start = Math.round((c.start - clip.duration) * 100) / 100;
      }
    }
  }
  state.selected = null;
  state.extra.clear();
  renderAll();
  save();
}

function splitClipAt(track, clip, t) {
  if (t <= clip.start + 0.05 || t >= clip.start + clip.duration - 0.05) return;
  snapshot();
  const leftDur = t - clip.start;
  const right = {
    ...clip,
    id: uid(clip.kind),
    start: Math.round(t * 100) / 100,
    duration: Math.round((clip.duration - leftDur) * 100) / 100,
  };
  if (clip.kind !== 'text') right.in = Math.round((clipLocalTime(clip, t)) * 100) / 100;
  clip.duration = Math.round(leftDur * 100) / 100;
  track.clips.push(right);
  track.clips.sort((a, b) => a.start - b.start);
  state.selected = { trackId: track.id, clipId: right.id };
  renderAll();
  save();
}

function splitAtPlayhead() {
  const sel = selectedClip();
  const target = sel ?? pickClipAtPlayhead();
  if (target) splitClipAt(target.track, target.clip, state.time);
}

function pickClipAtPlayhead() {
  const t = state.time;
  const order = ['text', 'video', 'audio'];
  for (const kind of order) {
    for (const track of state.project.tracks.filter((x) => x.kind === kind)) {
      for (const clip of track.clips) {
        if (t >= clip.start && t < clip.start + clip.duration) return { track, clip };
      }
    }
  }
  return null;
}

/** 加转场：让本段与同轨前一段重叠，重叠区就是溶解区 */
function addTransition() {
  const sel = selectedClip();
  if (!sel) return;
  const { track, clip } = sel;
  const i = track.clips.indexOf(clip);
  const prev = i > 0 ? track.clips[i - 1] : null;
  const d = prev
    ? Math.min(0.6, prev.duration / 2, clip.duration / 3)
    : Math.min(0.5, clip.duration / 3);
  snapshot();
  if (!prev) {
    clip.fadeIn = Math.max(clip.fadeIn ?? 0, d);
  } else {
    clip.start = Math.round(Math.max(prev.start + 0.1, clip.start - d) * 100) / 100;
    clip.duration = Math.round((clip.duration + d) * 100) / 100;
    clip.transitionIn = { type: 'dissolve', duration: Math.round(d * 100) / 100 };
    track.clips.sort((a, b) => a.start - b.start);
  }
  renderAll();
  save();
}

function addMarker() {
  snapshot();
  const p = state.project;
  p.markers = p.markers ?? [];
  if (p.markers.some((m) => Math.abs(m.t - state.time) < 0.02)) return;
  p.markers.push({ id: uid('m'), t: Math.round(state.time * 100) / 100, label: fmt(state.time) });
  p.markers.sort((a, b) => a.t - b.t);
  renderRuler();
  save();
}

function setZoom(z) {
  state.zoom = clamp(z, MIN_ZOOM, MAX_ZOOM);
  renderAll();
  positionPlayhead();
}

// ── 属性面板 ────────────────────────────────────────
function renderInspector() {
  const box = $('#tlInspBody');
  const sel = selectedClip();
  if (!sel) {
    box.innerHTML = '<p class="hint">选中一个片段。空格播放、S 切开、C 剃刀、M 标记。</p>';
    return;
  }
  const { clip } = sel;
  box.innerHTML = '';

  const row = (label, el) => {
    const d = document.createElement('label');
    d.className = 'insp-row';
    d.innerHTML = `<span>${label}</span>`;
    d.append(el);
    box.append(d);
  };

  const num = (value, on, opts = {}) => {
    const i = document.createElement('input');
    i.type = 'number';
    i.value = value;
    if (opts.step) i.step = opts.step;
    if (opts.min !== undefined) i.min = opts.min;
    if (opts.max !== undefined) i.max = opts.max;
    i.addEventListener('change', () => {
      snapshot();
      on(Number(i.value));
      renderAll();
      save();
    });
    return i;
  };

  const check = (value, on, label) => {
    const w = document.createElement('label');
    w.className = 'insp-check';
    const i = document.createElement('input');
    i.type = 'checkbox';
    i.checked = Boolean(value);
    i.addEventListener('change', () => {
      snapshot();
      on(i.checked);
      renderAll();
      save();
    });
    w.append(i, document.createTextNode(' ' + label));
    return w;
  };

  if (clip.kind === 'text') {
    const ta = document.createElement('textarea');
    ta.value = clip.text ?? '';
    ta.rows = 3;
    ta.addEventListener('change', () => {
      snapshot();
      clip.text = ta.value;
      renderAll();
      save();
    });
    row('文字', ta);

    const ta2 = document.createElement('textarea');
    ta2.value = clip.text2 ?? '';
    ta2.rows = 2;
    ta2.placeholder = '译文（可选，显示在第二行）';
    ta2.addEventListener('change', () => {
      snapshot();
      clip.text2 = ta2.value;
      renderAll();
      save();
    });
    row('译文', ta2);

    const styleRow = document.createElement('select');
    for (const [v, label] of [['', '跟随工程'], ['plain', '白字黑边'], ['box', '黑底条'], ['yellow', '黄字'], ['blue', '蓝底']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      styleRow.append(o);
    }
    styleRow.value = clip.style ?? '';
    styleRow.addEventListener('change', () => {
      snapshot();
      if (styleRow.value) clip.style = styleRow.value;
      else delete clip.style;
      renderAll();
      save();
    });
    row('字幕样式', styleRow);

    const color = document.createElement('input');
    color.type = 'color';
    color.value = clip.color ?? '#ffffff';
    color.addEventListener('input', () => { clip.color = color.value; draw(); });
    color.addEventListener('change', () => { snapshot(); save(); });
    row('颜色', color);

    row('字号', num(clip.size ?? 64, (v) => { clip.size = v; }, { min: 16, max: 200 }));
    row('纵向位置', num(clip.y ?? 0.82, (v) => { clip.y = clamp(v, 0, 1); }, { min: 0, max: 1, step: 0.01 }));
  } else {
    row('源入点', num(clip.in ?? 0, (v) => { clip.in = Math.max(0, v); }, { min: 0, step: 0.1 }));
    row('变速', num(clip.speed ?? 1, (v) => { clip.speed = clamp(v, 0.1, 8); }, { min: 0.1, max: 8, step: 0.1 }));

  // 速度曲线（从 A 慢慢变到 B）
  {
    const ramp = clip.speedRamp;
    const toggle = document.createElement('button');
    toggle.className = 'ghost tiny';
    toggle.textContent = ramp ? '取消速度曲线' : '加速度曲线';
    toggle.addEventListener('click', () => {
      snapshot();
      if (ramp) delete clip.speedRamp;
      else clip.speedRamp = { from: 1, to: 2 };
      renderAll();
      save();
    });
    row('速度曲线', toggle);
    if (ramp) {
      const setRamp = (key, v) => { snapshot(); clip.speedRamp = { ...clip.speedRamp, [key]: clamp(v, 0.25, 4) }; renderAll(); save(); };
      row('起始倍速', num(ramp.from, (v) => setRamp('from', v), { min: 0.25, max: 4, step: 0.05 }));
      row('结束倍速', num(ramp.to, (v) => setRamp('to', v), { min: 0.25, max: 4, step: 0.05 }));
    }
  }
    const flags = document.createElement('div');
    flags.className = 'insp-flags';
    flags.append(
      check(clip.reversed, (v) => { clip.reversed = v; }, '倒放'),
      check(clip.freeze, (v) => { clip.freeze = v; }, '定格'),
      check(clip.muted, (v) => { clip.muted = v; }, '静音'),
      check(clip.duck, (v) => { clip.duck = v; }, '闪避'),
    );
    row('播放', flags);
    row('音量', num(clip.volume ?? 1, (v) => { clip.volume = clamp(v, 0, 2); }, { min: 0, max: 2, step: 0.05 }));

  // 音量关键帧：在播放头处插一个点
  if (clip.kind === 'audio' || clip.kind === 'video') {
    const vk = clip.volumeKeys ?? (clip.volumeKeys = []);
    const vkRow = document.createElement('div');
    vkRow.className = 'insp-row';
    vkRow.innerHTML = `<span>音量点 ${vk.length}</span>`;
    const addVk = document.createElement('button');
    addVk.className = 'ghost tiny';
    addVk.textContent = '在播放头加';
    addVk.addEventListener('click', () => {
      const local = Math.round(clamp(state.time - clip.start, 0, clip.duration) * 100) / 100;
      snapshot();
      const cur = clip.volume ?? 1;
      const key = clip.volumeKeys ?? (clip.volumeKeys = []);
      key.push({ t: local, v: Math.round(cur * 100) / 100 });
      key.sort((a, b) => a.t - b.t);
      renderAll();
      save();
    });
    vkRow.append(addVk);
    if (vk.length) {
      const clr = document.createElement('button');
      clr.className = 'ghost tiny';
      clr.textContent = '清空';
      clr.addEventListener('click', () => {
        snapshot();
        delete clip.volumeKeys;
        renderAll();
        save();
      });
      vkRow.append(clr);
    }
    box.append(vkRow);
    for (const [i, k] of vk.entries()) {
      const line = document.createElement('div');
      line.className = 'insp-key';
      line.innerHTML = `<span>${k.t.toFixed(2)}s · ×${k.v.toFixed(2)}</span>`;
      const del = document.createElement('button');
      del.className = 'ghost tiny';
      del.textContent = '×';
      del.addEventListener('click', () => {
        snapshot();
        clip.volumeKeys.splice(i, 1);
        if (!clip.volumeKeys.length) delete clip.volumeKeys;
        renderAll();
        save();
      });
      line.append(del);
      box.append(line);
    }
  }
    row('淡入', num(clip.fadeIn ?? 0, (v) => { clip.fadeIn = Math.max(0, v); }, { min: 0, step: 0.1 }));
    row('淡出', num(clip.fadeOut ?? 0, (v) => { clip.fadeOut = Math.max(0, v); }, { min: 0, step: 0.1 }));
  }

  row('起点', num(clip.start, (v) => { clip.start = Math.max(0, v); }, { min: 0, step: 0.1 }));
  row('时长', num(clip.duration, (v) => { clip.duration = Math.max(0.1, v); }, { min: 0.1, step: 0.1 }));

  // 画中画
  if (clip.kind !== 'text') {
    const f = clip.frame;
    const head = document.createElement('div');
    head.className = 'insp-sep';
    head.textContent = '画中画';
    box.append(head);
    const toggle = document.createElement('button');
    toggle.className = 'ghost tiny';
    toggle.textContent = f ? '取消画中画' : '做成画中画';
    toggle.addEventListener('click', () => {
      snapshot();
      if (f) delete clip.frame;
      else clip.frame = { width: 0.4, height: 0.36, x: 0.05, y: 0.06, radius: 0 };
      renderAll();
      save();
    });
    row('画中画', toggle);
    if (f) {
      const setF = (key, v) => { snapshot(); clip.frame = { ...clip.frame, [key]: v }; renderAll(); save(); };
      row('宽', num(f.width, (v) => setF('width', clamp(v, 0.05, 1)), { min: 0.05, max: 1, step: 0.01 }));
      row('高', num(f.height, (v) => setF('height', clamp(v, 0.05, 1)), { min: 0.05, max: 1, step: 0.01 }));
      row('位置 X', num(f.x, (v) => setF('x', clamp(v, -0.5, 1)), { min: -0.5, max: 1, step: 0.01 }));
      row('位置 Y', num(f.y, (v) => setF('y', clamp(v, -0.5, 1)), { min: -0.5, max: 1, step: 0.01 }));
      row('圆角', num(f.radius ?? 0, (v) => setF('radius', clamp(v, 0, 60)), { min: 0, max: 60, step: 1 }));
    }
  }

  // 关键帧缓动
  if ((clip.keys?.length ?? 0) > 0) {
    const easSel = document.createElement('select');
    for (const [v, label] of [['linear', '线性'], ['smooth', '柔和']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      easSel.append(o);
    }
    easSel.value = clip.easing ?? 'linear';
    easSel.addEventListener('change', () => {
      snapshot();
      if (easSel.value === 'smooth') clip.easing = 'smooth'; else delete clip.easing;
      renderAll();
      save();
    });
    row('缓动', easSel);
  }

  // 图片推拉（Ken Burns）
  if (clip.kind === 'image') {
    const kb = clip.kenBurns ?? { from: 1, to: 1.12 };
    const setKb = (key, value) => {
      snapshot();
      const next = { from: kb.from ?? 1, to: kb.to ?? 1.12, [key]: value };
      if (Math.abs(next.to - next.from) < 0.005) { delete clip.kenBurns; } else { clip.kenBurns = next; }
      renderAll();
      save();
    };
    row('推拉起', num(kb.from ?? 1, (v) => setKb('from', clamp(v, 0.5, 3)), { min: 0.5, max: 3, step: 0.02 }));
    row('推拉止', num(kb.to ?? 1.12, (v) => setKb('to', clamp(v, 0.5, 3)), { min: 0.5, max: 3, step: 0.02 }));
  }

  // 转场：与同轨前一段交叉
  if (clip.kind !== 'text') {
    const typeSel = document.createElement('select');
    for (const [v, label] of [['dissolve', '溶解'], ['zoom', '缩放'], ['push', '推拉→'], ['pushleft', '推拉←'], ['slideup', '上推'], ['pushdown', '下推'], ['wipe', '擦除'], ['iris', '光圈'], ['flash', '闪白'], ['dipblack', '闪黑']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      typeSel.append(o);
    }
    typeSel.value = clip.transitionIn?.type ?? 'dissolve';
    typeSel.addEventListener('change', () => {
      snapshot();
      clip.transitionIn = {
        type: typeSel.value,
        duration: clip.transitionIn?.duration ?? 0.5,
      };
      renderAll();
      save();
    });
    row('转场类型', typeSel);
    row('转场(入)', num(clip.transitionIn?.duration ?? 0, (v) => {
      clip.transitionIn = v > 0 ? { type: clip.transitionIn?.type ?? 'dissolve', duration: v } : undefined;
    }, { min: 0, max: 5, step: 0.1 }));

    // 滑移 / 滑动
    const btnRow = (title, pairs) => {
      const wrap = document.createElement('div');
      wrap.className = 'insp-row';
      wrap.innerHTML = `<span>${title}</span>`;
      const bar = document.createElement('div');
      bar.className = 'insp-flags';
      for (const [label, delta, fn] of pairs) {
        const b = document.createElement('button');
        b.className = 'ghost tiny';
        b.textContent = label;
        b.addEventListener('click', () => fn(delta));
        bar.append(b);
      }
      wrap.append(bar);
      box.append(wrap);
    };
    btnRow('滑移（只挪内容）', [['◀ −0.5s', -0.5, applySlip], ['+0.5s ▶', 0.5, applySlip]]);
    btnRow('滑动（左右让步）', [['◀ −0.5s', -0.5, applySlide], ['+0.5s ▶', 0.5, applySlide]]);
  }

  // 关键帧
  const keyBox = document.createElement('div');
  keyBox.className = 'insp-keys';
  const keys = clip.keys ?? (clip.keys = []);
  keyBox.innerHTML = `<div class="insp-keys-head"><span>关键帧 ${keys.length}</span></div>`;
  const addKey = document.createElement('button');
  addKey.className = 'ghost tiny';
  addKey.textContent = '在播放头加关键帧';
  addKey.addEventListener('click', () => {
    snapshot();
    const kf = keyframeAt(clip, state.time);
    keys.push({ t: Math.max(0, Math.round((state.time - clip.start) * 100) / 100), ...kf });
    keys.sort((a, b) => a.t - b.t);
    renderAll();
    save();
  });
  keyBox.querySelector('.insp-keys-head').append(addKey);
  for (const [i, k] of keys.entries()) {
    const line = document.createElement('div');
    line.className = 'insp-key';
    line.innerHTML = `<span>${k.t.toFixed(2)}s · ×${(k.scale ?? 1).toFixed(2)} · 不透明 ${(k.opacity ?? 1).toFixed(2)}</span>`;
    const del = document.createElement('button');
    del.className = 'ghost tiny';
    del.textContent = '×';
    del.addEventListener('click', () => {
      snapshot();
      keys.splice(i, 1);
      renderAll();
      save();
    });
    line.append(del);
    keyBox.append(line);
  }
  box.append(keyBox);

  if (clip.kind !== 'text') {
    const tr = clip.transform ?? (clip.transform = { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 });
    row('缩放', num(tr.scale ?? 1, (v) => { tr.scale = clamp(v, 0.05, 4); }, { min: 0.05, max: 4, step: 0.05 }));
    row('旋转', num(tr.rotate ?? 0, (v) => { tr.rotate = v; }, { step: 1 }));
    row('横移', num(tr.x ?? 0, (v) => { tr.x = clamp(v, -1, 1); }, { min: -1, max: 1, step: 0.01 }));
    row('纵移', num(tr.y ?? 0, (v) => { tr.y = clamp(v, -1, 1); }, { min: -1, max: 1, step: 0.01 }));
    row('不透明度', num(tr.opacity ?? 1, (v) => { tr.opacity = clamp(v, 0, 1); }, { min: 0, max: 1, step: 0.05 }));

    // 调色
    const col = clip.color ?? (clip.color = { brightness: 1, contrast: 1, saturation: 1 });
    const ctitle = document.createElement('div');
    ctitle.className = 'insp-sep';
    ctitle.textContent = '调色';
    box.append(ctitle);
    row('亮度', num(col.brightness ?? 1, (v) => { col.brightness = clamp(v, 0, 2); }, { min: 0, max: 2, step: 0.05 }));
    row('对比度', num(col.contrast ?? 1, (v) => { col.contrast = clamp(v, 0, 2); }, { min: 0, max: 2, step: 0.05 }));
    row('饱和度', num(col.saturation ?? 1, (v) => { col.saturation = clamp(v, 0, 3); }, { min: 0, max: 3, step: 0.05 }));
    row('模糊', num(clip.blur ?? 0, (v) => { clip.blur = clamp(v, 0, 60); }, { min: 0, max: 60, step: 1 }));

    // 蒙版
    const mtitle = document.createElement('div');
    mtitle.className = 'insp-sep';
    mtitle.textContent = '蒙版';
    box.append(mtitle);

    const sel = document.createElement('select');
    for (const [v, label] of [['none', '无'], ['circle', '圆形'], ['rect', '矩形'], ['polygon', '多边形（手画）']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.append(o);
    }
    sel.value = clip.mask?.type ?? 'none';
    sel.addEventListener('change', () => {
      snapshot();
      if (sel.value === 'none') { clip.mask = undefined; cancelMaskDraw(); }
      else if (sel.value === 'polygon') { startMaskDraw(clip); return; }
      else clip.mask = { type: sel.value, x: 0.5, y: 0.5, w: 0.6, h: 0.6, feather: 0.2 };
      renderAll();
      save();
    });
    row('类型', sel);

    if (clip.mask?.type === 'polygon') {
      const redraw = document.createElement('button');
      redraw.className = 'ghost tiny';
      redraw.textContent = '重画多边形';
      redraw.addEventListener('click', () => startMaskDraw(clip));
      row('多边形', redraw);
      row('点数', String(clip.mask.points?.length ?? 0));
    }
    if (clip.mask && clip.mask.type !== 'polygon') {
      const m = clip.mask;
      // 位置跟踪：在播放头记一个中心点
      const trackRow = document.createElement('div');
      trackRow.className = 'insp-row';
      trackRow.innerHTML = `<span>跟随点 ${m.track?.length ?? 0}</span>`;
      const addTrack = document.createElement('button');
      addTrack.className = 'ghost tiny';
      addTrack.textContent = '记一个跟随点';
      addTrack.addEventListener('click', () => {
        const rel = Math.round(clamp(state.time - clip.start, 0, clip.duration) * 100) / 100;
        snapshot();
        const track = clip.mask.track ?? (clip.mask.track = []);
        track.push({ t: rel, x: clip.mask.x ?? 0.5, y: clip.mask.y ?? 0.5 });
        track.sort((a, b) => a.t - b.t);
        renderAll();
        save();
        flash(`记住 ${rel.toFixed(2)}s 的位置（共 ${track.length} 个）`);
      });
      trackRow.append(addTrack);
      if (m.track?.length) {
        const clr = document.createElement('button');
        clr.className = 'ghost tiny';
        clr.textContent = '清空';
        clr.addEventListener('click', () => {
          snapshot();
          delete clip.mask.track;
          renderAll();
          save();
        });
        trackRow.append(clr);
      }
      box.append(trackRow);
      row('中心 X', num(m.x, (v) => { m.x = v; }, { min: -0.5, max: 1.5, step: 0.01 }));
      row('中心 Y', num(m.y, (v) => { m.y = v; }, { min: -0.5, max: 1.5, step: 0.01 }));
      row('宽度', num(m.w, (v) => { m.w = clamp(v, 0.02, 2); }, { min: 0.02, max: 2, step: 0.01 }));
      if (m.type === 'rect') row('高度', num(m.h, (v) => { m.h = clamp(v, 0.02, 2); }, { min: 0.02, max: 2, step: 0.01 }));
      row('羽化', num(m.feather, (v) => { m.feather = clamp(v, 0, 1); }, { min: 0, max: 1, step: 0.05 }));
    }

    // 抠像
    const kTitle = document.createElement('div');
    kTitle.className = 'insp-sep';
    kTitle.textContent = '抠像';
    box.append(kTitle);

    row('开启', check(Boolean(clip.chroma?.on), (v) => {
      if (v) clip.chroma = clip.chroma ?? { on: true, color: '#00ff00', similarity: 0.28, blend: 0.12 };
      else clip.chroma = undefined;
    }, '把键色变透明'));

    if (clip.chroma?.on) {
      const cIn = document.createElement('input');
      cIn.type = 'color';
      cIn.value = clip.chroma.color ?? '#00ff00';
      cIn.addEventListener('input', () => { clip.chroma.color = cIn.value; draw(); });
      cIn.addEventListener('change', () => { snapshot(); save(); });
      row('键色', cIn);
      row('相似度', num(clip.chroma.similarity, (v) => { clip.chroma.similarity = clamp(v, 0.01, 0.9); }, { min: 0.01, max: 0.9, step: 0.01 }));
      row('边缘混合', num(clip.chroma.blend, (v) => { clip.chroma.blend = clamp(v, 0, 0.5); }, { min: 0, max: 0.5, step: 0.01 }));
    }

    // 曲线
    const cTitle = document.createElement('div');
    cTitle.className = 'insp-sep';
    cTitle.textContent = '曲线';
    box.append(cTitle);

    const grade = clip.grade ?? (clip.grade = {});
    const curves = grade.curves ?? (grade.curves = {});

    const tabs = document.createElement('div');
    tabs.className = 'curve-tabs';
    const cv = document.createElement('canvas');
    cv.width = 220;
    cv.height = 150;
    cv.className = 'curve-canvas';

    let channel = 'master';
    const ptsOf = () => (curves[channel] ?? (curves[channel] = [{ x: 0, y: 0 }, { x: 1, y: 1 }]));

    const paintCurve = () => {
      const g2 = cv.getContext('2d');
      const { width, height } = cv;
      g2.clearRect(0, 0, width, height);
      g2.fillStyle = '#0e0e13';
      g2.fillRect(0, 0, width, height);
      g2.strokeStyle = '#22222b';
      g2.lineWidth = 1;
      for (let i = 1; i < 4; i += 1) {
        g2.beginPath();
        g2.moveTo((width * i) / 4, 0);
        g2.lineTo((width * i) / 4, height);
        g2.moveTo(0, (height * i) / 4);
        g2.lineTo(width, (height * i) / 4);
        g2.stroke();
      }
      g2.strokeStyle = '#3a3a46';
      g2.beginPath();
      g2.moveTo(0, height);
      g2.lineTo(width, 0);
      g2.stroke();

      const pts = ptsOf();
      g2.strokeStyle = channel === 'master' ? '#7c6cff' : channel === 'r' ? '#ff6b6b' : channel === 'g' ? '#3ecf8e' : '#5aa9ff';
      g2.lineWidth = 2;
      g2.beginPath();
      for (let x = 0; x <= width; x += 1) {
        const nx = x / width;
        let k = 0;
        while (k < pts.length - 2 && nx > pts[k + 1].x) k += 1;
        const a = pts[k];
        const b = pts[k + 1];
        const t = b.x === a.x ? 0 : (nx - a.x) / (b.x - a.x);
        const ny = a.y + (b.y - a.y) * clamp(t, 0, 1);
        const py = height - clamp(ny, 0, 1) * height;
        if (x === 0) g2.moveTo(x, py); else g2.lineTo(x, py);
      }
      g2.stroke();

      g2.fillStyle = '#fff';
      for (const p of pts) {
        g2.beginPath();
        g2.arc(p.x * width, height - p.y * height, 3.5, 0, Math.PI * 2);
        g2.fill();
      }
    };

    for (const [key, label] of [['master', '综合'], ['r', 'R'], ['g', 'G'], ['b', 'B']]) {
      const b = document.createElement('button');
      b.className = `ghost tiny${key === channel ? ' on' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => {
        channel = key;
        for (const btn of tabs.querySelectorAll('button')) btn.classList.toggle('on', btn.textContent === label);
        paintCurve();
      });
      tabs.append(b);
    }

    let dragIndex = -1;
    const posFromEvent = (ev) => {
      const r = cv.getBoundingClientRect();
      return {
        x: clamp((ev.clientX - r.left) / r.width, 0, 1),
        y: clamp(1 - (ev.clientY - r.top) / r.height, 0, 1),
      };
    };
    cv.addEventListener('pointerdown', (ev) => {
      const p = posFromEvent(ev);
      const pts = ptsOf();
      let idx = -1;
      let best = 0.06;
      pts.forEach((q, i) => {
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < best) { best = d; idx = i; }
      });
      if (idx < 0 && pts.length < 8) {
        snapshot();
        pts.push({ x: p.x, y: p.y });
        pts.sort((a, b) => a.x - b.x);
        idx = pts.findIndex((q) => q.x === p.x && q.y === p.y);
      } else if (idx >= 0) {
        snapshot();
      }
      dragIndex = idx;
      cv.setPointerCapture(ev.pointerId);
      paintCurve();
      draw();
    });
    cv.addEventListener('pointermove', (ev) => {
      if (dragIndex < 0) return;
      const pts = ptsOf();
      const p = posFromEvent(ev);
      const left = dragIndex > 0 ? pts[dragIndex - 1].x + 0.01 : 0;
      const right = dragIndex < pts.length - 1 ? pts[dragIndex + 1].x - 0.01 : 1;
      const isEdge = dragIndex === 0 || dragIndex === pts.length - 1;
      pts[dragIndex] = { x: isEdge ? pts[dragIndex].x : clamp(p.x, left, right), y: p.y };
      paintCurve();
      draw();
    });
    const endDrag = () => {
      if (dragIndex < 0) return;
      dragIndex = -1;
      save();
    };
    cv.addEventListener('pointerup', endDrag);
    cv.addEventListener('pointercancel', endDrag);
    cv.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      const p = posFromEvent(ev);
      const pts = ptsOf();
      const idx = pts.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < 0.06);
      if (idx > 0 && idx < pts.length - 1) {
        snapshot();
        pts.splice(idx, 1);
        paintCurve();
        draw();
        save();
      }
    });

    const resetBtn = document.createElement('button');
    resetBtn.className = 'ghost tiny';
    resetBtn.textContent = '复位';
    resetBtn.addEventListener('click', () => {
      snapshot();
      delete curves[channel];
      paintCurve();
      draw();
      save();
    });
    tabs.append(resetBtn);

    const curveWrap = document.createElement('div');
    curveWrap.className = 'curve-box';
    curveWrap.append(tabs, cv);
    box.append(curveWrap);
    paintCurve();

    const lutRow = document.createElement('div');
    lutRow.className = 'insp-row';
    lutRow.innerHTML = '<span>LUT（.cube，出片生效）</span>';
    const lutInput = document.createElement('input');
    lutInput.type = 'text';
    lutInput.placeholder = 'D:\\...\\look.cube';
    lutInput.value = grade.lut ?? '';
    const lutState = document.createElement('span');
    lutState.className = 'lut-check';
    if (grade.lut) lutState.textContent = '✓';
    lutInput.addEventListener('change', async () => {
      const v = lutInput.value.trim();
      snapshot();
      if (!v) {
        delete grade.lut;
        lutState.textContent = '';
        renderAll();
        save();
        return;
      }
      lutState.textContent = '校验中…';
      try {
        const r = await api('/api/lut/check?path=' + encodeURIComponent(v));
        if (!r.ok) {
          lutState.textContent = '✗ ' + r.error;
          lutState.classList.add('bad');
          return;
        }
        lutState.textContent = `✓ ${r.size} 级`;
        lutState.classList.remove('bad');
        grade.lut = v;
        LUT_CACHE.delete(v);
        renderAll();
        save();
      } catch (e) {
        lutState.textContent = '✗ ' + e.message;
        lutState.classList.add('bad');
      }
    });
    lutRow.append(lutInput, lutState);
    box.append(lutRow);

    // 滤镜特效
    const eTitle = document.createElement('div');
    eTitle.className = 'insp-sep';
    eTitle.textContent = '特效';
    box.append(eTitle);
    const eff = clip.effects ?? (clip.effects = { vignette: 0, grain: 0, pixelate: 1 });
    const setEff = () => {
      if (!eff.vignette && !eff.grain && eff.pixelate <= 1) clip.effects = undefined;
    };
    row('暗角', num(eff.vignette ?? 0, (v) => { eff.vignette = clamp(v, 0, 1); setEff(); }, { min: 0, max: 1, step: 0.05 }));
    row('颗粒', num(eff.grain ?? 0, (v) => { eff.grain = clamp(v, 0, 1); setEff(); }, { min: 0, max: 1, step: 0.05 }));
    row('像素化', num(eff.pixelate ?? 1, (v) => { eff.pixelate = clamp(Math.round(v), 1, 40); setEff(); }, { min: 1, max: 40, step: 1 }));

    const toneSel = document.createElement('select');
    for (const [v, label] of [['', '原色'], ['mono', '黑白'], ['sepia', '复古'], ['cool', '冷调'], ['warm', '暖调']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = label;
      toneSel.append(o);
    }
    toneSel.value = eff.tone ?? '';
    toneSel.addEventListener('change', () => {
      snapshot();
      if (toneSel.value) eff.tone = toneSel.value; else delete eff.tone;
      setEff();
      renderAll();
      save();
    });
    row('色调', toneSel);
  }
}

/** 取源素材时长（滑移/滑动要用它算能借多少） */
async function srcDurationOf(clip) {
  if (!clip.src) return 0;
  if (clip.srcDuration) return clip.srcDuration;
  const cached = state.media.get(clip.src);
  if (cached?.info?.duration) {
    clip.srcDuration = cached.info.duration;
    return clip.srcDuration;
  }
  try {
    const info = await api(`/api/media/info?path=${encodeURIComponent(clip.src)}`);
    if (info.ok && info.duration) {
      clip.srcDuration = info.duration;
      state.media.set(clip.src, { info, el: state.media.get(clip.src)?.el ?? null });
      return clip.srcDuration;
    }
  } catch { /* 拿不到就当没有 */ }
  return 0;
}

async function applySlip(delta) {
  const sel = selectedClip();
  if (!sel) return;
  const { clip } = sel;
  const total = await srcDurationOf(clip);
  snapshot();
  const r = slip(clip, delta, total);
  if (!r.ok) {
    state.undo.pop();
    flash(r.reason ?? '滑移失败');
    return;
  }
  renderAll();
  save();
}

async function applySlide(delta) {
  const sel = selectedClip();
  if (!sel) return;
  const { track, clip } = sel;
  // 滑动会动到邻居，先把它们的源时长补齐
  const i = track.clips.indexOf(clip);
  for (const c of [track.clips[i - 1], track.clips[i + 1]]) {
    if (c) await srcDurationOf(c);
  }
  snapshot();
  const r = slide(track, clip, delta);
  if (!r.ok) {
    state.undo.pop();
    flash(r.reason ?? '滑动失败');
    return;
  }
  renderAll();
  save();
}

function flash(text) {
  const el = $('#tlTip');
  if (!el) return;
  el.textContent = text;
  el.classList.add('on');
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => el.classList.remove('on'), 1800);
}

/** 打包：把与选中片段同时间窗口的所有片段收进一个嵌套序列 */
function packSequence() {
  const sel = selectedClip();
  if (!sel) return;
  const { track, clip } = sel;
  if (clip.kind === 'sequence') { flash('这已经是一个序列了'); return; }

  const start = clip.start;
  const end = clip.start + clip.duration;
  const seqId = uid('seq');
  const seq = {
    id: seqId,
    name: `序列 ${(state.project.sequences?.length ?? 0) + 1}`,
    duration: Math.round((end - start) * 1000) / 1000,
    tracks: [],
  };

  snapshot();
  for (const t of state.project.tracks) {
    const kids = t.clips.filter((c) => c.start < end && c.start + c.duration > start).sort((a, b) => a.start - b.start);
    if (!kids.length) continue;
    seq.tracks.push({
      id: uid('st'),
      kind: t.kind,
      name: t.name,
      clips: kids.map((c) => ({
        ...c,
        id: uid(c.kind),
        start: Math.round((c.start - start) * 1000) / 1000,
        in: Math.round(((c.in ?? 0) + Math.max(0, start - c.start)) * 1000) / 1000,
        duration: Math.round((Math.min(end, c.start + c.duration) - Math.max(start, c.start)) * 1000) / 1000,
      })),
    });
    for (const c of kids) {
      const i = t.clips.indexOf(c);
      if (i >= 0) t.clips.splice(i, 1);
    }
  }

  state.project.sequences = [...(state.project.sequences ?? []), seq];
  const packed = {
    id: uid('cq'),
    kind: 'sequence',
    sequenceId: seqId,
    label: seq.name,
    start,
    in: 0,
    duration: seq.duration,
    speed: 1,
    volume: 1,
    transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
  };
  track.clips.push(packed);
  track.clips.sort((a, b) => a.start - b.start);
  state.selected = { trackId: track.id, clipId: packed.id };
  renderAll();
  save();
  flash(`已打包成「${seq.name}」`);
}

/** 拆开：把序列片段还原成里面的片段 */
function explodeSequence() {
  const sel = selectedClip();
  if (!sel || sel.clip.kind !== 'sequence') return;
  const { track, clip } = sel;
  const seq = state.project.sequences?.find((s) => s.id === clip.sequenceId);
  if (!seq) { flash('找不到这个序列'); return; }

  snapshot();
  const offset = clip.start - (clip.in ?? 0);
  for (const st of seq.tracks) {
    const target = state.project.tracks.find((t) => t.kind === st.kind) ?? track;
    for (const child of st.clips) {
      target.clips.push({
        ...child,
        id: uid(child.kind),
        start: Math.round((offset + child.start) * 1000) / 1000,
      });
    }
    target.clips.sort((a, b) => a.start - b.start);
  }
  const i = track.clips.indexOf(clip);
  if (i >= 0) track.clips.splice(i, 1);
  state.selected = null;
  renderAll();
  save();
  flash('已拆开序列');
}

/** 成组：把选中（含 Shift 加点选的）片段绑成一组 */
function groupSelection() {
  const sel = selectedClip();
  if (!sel) return;
  const ids = new Set([sel.clip.id, ...state.extra]);
  if (ids.size < 2) { flash('先 Shift+点击 选中至少两个片段'); return; }
  const gid = `grp-${Math.random().toString(36).slice(2, 8)}`;
  snapshot();
  let n = 0;
  for (const t of state.project.tracks) {
    for (const c of t.clips) {
      if (ids.has(c.id)) { c.groupId = gid; n += 1; }
    }
  }
  state.extra.clear();
  renderAll();
  save();
  flash(`已把 ${n} 个片段成组`);
}

/** 解组 */
function ungroupSelection() {
  const sel = selectedClip();
  if (!sel?.clip.groupId) { flash('选中的片段不在组里'); return; }
  snapshot();
  const gid = sel.clip.groupId;
  let n = 0;
  for (const t of state.project.tracks) {
    for (const c of t.clips) {
      if (c.groupId === gid) { delete c.groupId; n += 1; }
    }
  }
  renderAll();
  save();
  flash(`已解组 ${n} 个片段`);
}

/** 一键成片：素材库里的素材自动切片 + 转场 */
async function autoFilm() {
  const sources = [...state.media.keys()];
  if (!sources.length) {
    const typed = window.prompt('素材路径（可以用分号隔开多个）', '');
    if (!typed) return;
    sources.push(...typed.split(/[;\n]/).map((s) => s.trim()).filter(Boolean));
  }
  const seconds = Number(window.prompt('成片多长（秒）', '20') ?? '');
  if (!seconds) return;
  const how = window.prompt('怎么切？\n1 = 按语音（去停顿）\n2 = 按镜头（画面切换处）\n3 = 均匀切\n4 = 按节拍（需要一首音乐）\n\n输入 1 / 2 / 3 / 4', '1');
  if (how === null) return;
  const pick = how.trim();
  const mode = pick === '2' ? 'shots' : pick === '3' ? 'uniform' : pick === '4' ? 'beat' : 'speech';
  let musicPath = '';
  if (mode === 'beat') {
    musicPath = window.prompt('音乐路径（用来找节拍）', '') ?? '';
    if (!musicPath) return;
  }
  const captions = mode === 'beat' ? false : window.confirm('自动生成字幕？\n（本地识别，素材不出机器；会比较慢）');
  flash(mode === 'speech' ? '正在检测语音…' : mode === 'shots' ? '正在检测镜头…' : mode === 'beat' ? '正在找节拍…' : '正在切片…');
  try {
    const { project, summary } = await api('/api/auto/film', {
      method: 'POST',
      body: JSON.stringify({ sources, seconds, segment: 3, mode, captions, musicPath }),
    });
    setProject(project);
    refreshProjects();
    renderAll();
    save();
    flash(summary);
  } catch (e) {
    flash(`一键成片失败：${e.message}`);
  }
}

/** 自动配乐：按工程时长铺满音乐，默认闪避 */
async function autoMusic() {
  const src = window.prompt('音乐路径（.mp3/.wav/.m4a）', '');
  if (!src) return;
  const volume = Number(window.prompt('音乐音量（0–1，默认 0.35）', '0.35') ?? '0.35');
  await save();
  try {
    const r = await api('/api/editor/apply', {
      method: 'POST',
      body: JSON.stringify({
        id: state.project.id,
        ops: [{ name: 'add_music', params: { src, volume: volume || 0.35, duck: true } }],
      }),
    });
    setProject(r.project);
    renderAll();
    flash(r.results?.[0]?.message ?? '已配乐');
  } catch (e) {
    flash(`配乐失败：${e.message}`);
  }
}

/** 多版本出片：一次导出多个画幅 */
async function batchExport() {
  const pick = window.prompt('出哪些版本？\n1 = 16:9 + 9:16\n2 = 16:9 + 9:16 + 1:1\n3 = 只出 9:16', '1');
  if (!pick) return;
  const map = {
    1: [{ aspect: '16:9' }, { aspect: '9:16' }],
    2: [{ aspect: '16:9' }, { aspect: '9:16' }, { aspect: '1:1' }],
    3: [{ aspect: '9:16' }],
  };
  const variants = map[pick.trim()] ?? map[1];
  await save();
  const out = document.querySelector('#tlBatchOut');
  out.innerHTML = '<div class="row">正在导出…</div>';
  try {
    const { batchId } = await api('/api/export/batch', {
      method: 'POST',
      body: JSON.stringify({ project: state.project, variants }),
    });
    for (let i = 0; i < 240; i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await api('/api/export/batch?id=' + encodeURIComponent(batchId));
      const running = st.variants.filter((v) => v.status === 'running' || v.status === 'waiting').length;
      out.innerHTML = st.variants.map((v) => `<div class="row"><span>${v.aspect || '原始'} ${v.fit === 'cover' ? '铺满' : '留黑'}</span><span>${v.status === 'done' ? '完成' : v.status === 'failed' ? '失败' : '排队中'}</span></div>`).join('');
      if (!running) {
        out.innerHTML = st.variants.map((v) => `<div class="row"><span>${v.aspect || '原始'}</span><span>${v.status === 'done' ? `<a href="${v.file}" download>下载</a>` : '失败'}</span></div>`).join('');
        flash(st.status === 'done' ? '多版本导出完成' : '部分版本失败');
        break;
      }
    }
  } catch (e) {
    out.innerHTML = `<div class="row">失败：${e.message}</div>`;
  }
}

/** 代理：给工程里的大素材生成 720p 预览拷贝 */
async function makeProxies() {
  const big = state.project.tracks.flatMap((tr) => tr.clips).filter((c) => c.src && !c.proxy);
  if (!big.length) { flash('没有需要做代理的片段（或都已经有代理）'); return; }
  flash('正在生成代理…（大素材可能要一会儿）');
  try {
    const r = await api('/api/editor/apply', {
      method: 'POST',
      body: JSON.stringify({ id: state.project.id, ops: [{ name: 'make_proxy', params: {} }] }),
    });
    setProject(r.project);
    renderAll();
    flash(r.results?.[0]?.message ?? '代理已生成');
  } catch (e) {
    flash('代理生成失败：' + e.message);
  }
}

// ── 成片预设 ────────────────────────────────────────
async function refreshPresets() {
  const sel = document.querySelector('#presetList');
  if (!sel) return;
  try {
    const { presets } = await api('/api/presets');
    const keep = sel.value;
    sel.innerHTML = presets.length ? '' : '<option value="">（没有预设）</option>';
    for (const p of presets) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      sel.append(o);
    }
    if (presets.some((p) => p.id === keep)) sel.value = keep;
  } catch (e) {
    console.warn('读预设失败', e.message);
  }
}

async function savePresetFromProject() {
  const name = window.prompt('这个预设叫什么？（比如「蓝调科普」「聊天体」）', '我的预设');
  if (!name) return;
  await save();
  try {
    const r = await api('/api/presets', {
      method: 'POST',
      body: JSON.stringify({ id: state.project.id, name }),
    });
    flash(`已保存预设「${r.name}」`);
    await refreshPresets();
    document.querySelector('#presetList').value = r.id;
  } catch (e) {
    flash('保存失败：' + e.message);
  }
}

async function applyPresetToProject() {
  const sel = document.querySelector('#presetList');
  const id = sel?.value;
  if (!id) { flash('先选一个预设'); return; }
  await save();
  try {
    const r = await api('/api/presets/apply', {
      method: 'POST',
      body: JSON.stringify({ id: state.project.id, presetId: id }),
    });
    setProject(r.project);
    renderAll();
    flash(r.message);
  } catch (e) {
    flash('套用失败：' + e.message);
  }
}

async function deletePreset() {
  const sel = document.querySelector('#presetList');
  const id = sel?.value;
  if (!id) return;
  if (!window.confirm('删掉这个预设？')) return;
  try {
    await api('/api/presets?id=' + encodeURIComponent(id), { method: 'DELETE' });
    flash('已删除');
    await refreshPresets();
  } catch (e) {
    flash('删除失败：' + e.message);
  }
}

/** 相册：一批图片 → 自动推拉 + 转场 */
async function makeAlbum() {
  const folder = window.prompt('图片文件夹（支持 jpg/png/webp/bmp，按文件名排序）', '');
  if (!folder) return;
  const each = Number(window.prompt('每张停留几秒', '3') ?? '');
  if (!each) return;
  const title = window.prompt('标题文案（可留空）', '') ?? '';
  const music = window.prompt('配乐路径（可留空）', '') ?? '';
  flash('正在生成相册…');
  try {
    const { project, summary } = await api('/api/album/film', {
      method: 'POST',
      body: JSON.stringify({ folder, secondsEach: each, musicPath: music.trim() || undefined, title: title.trim() || undefined }),
    });
    setProject(project);
    refreshProjects();
    renderAll();
    save();
    flash(summary);
  } catch (e) {
    flash('相册失败：' + e.message);
  }
}

/** 混音电平：量出来画条 */
async function showMeters() {
  if (!state.project) return;
  await save();
  flash('正在量电平…');
  let r;
  try {
    r = await api('/api/audio/meters', { method: 'POST', body: JSON.stringify({ id: state.project.id }) });
  } catch (e) {
    flash('量电平失败：' + e.message);
    return;
  }
  const level = (db) => Math.max(0, Math.min(1, (Math.max(db, -60) + 60) / 60));
  const wrap = document.createElement('div');
  wrap.className = 'meter-panel';
  const rows = (r.tracks ?? []).filter((t) => t.clips.length);
  wrap.innerHTML = `<div class="meter-head">混音电平 <span>总峰值 ${r.master.peakDb > -90 ? r.master.peakDb + ' dB' : '—'}</span></div>`;
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'meter-row';
    empty.textContent = '还没有音频片段';
    wrap.append(empty);
  }
  for (const track of rows) {
    const row = document.createElement('div');
    row.className = 'meter-row';
    const name = document.createElement('span');
    name.className = 'meter-name';
    name.textContent = track.name;
    const bar = document.createElement('div');
    bar.className = 'meter-bar';
    const fill = document.createElement('i');
    fill.style.width = Math.round(level(track.peakDb) * 100) + '%';
    fill.className = track.peakDb > -3 ? 'hot' : track.peakDb > -12 ? 'warm' : '';
    bar.append(fill);
    const val = document.createElement('span');
    val.className = 'meter-val';
    val.textContent = track.peakDb > -90 ? `${track.peakDb} dB` : '—';
    row.append(name, bar, val);
    wrap.append(row);
  }
  const close = document.createElement('button');
  close.className = 'ghost tiny';
  close.textContent = '关闭';
  close.addEventListener('click', () => wrap.remove());
  wrap.append(close);
  document.querySelector('#timelineView')?.append(wrap);
}


/** 版本历史：列出快照，点一下就回滚 */
async function openVersions() {
  if (!state.project) return;
  await save();
  const panel = document.createElement('div');
  panel.className = 'versions-panel';
  panel.innerHTML = '<div class="versions-head">版本历史 <span>（最近 30 版）</span></div>';
  const list = document.createElement('div');
  list.className = 'versions-list';
  list.textContent = '读取中…';
  panel.append(list);
  const ops = document.createElement('div');
  ops.className = 'versions-ops';
  const snap = document.createElement('button');
  snap.className = 'ghost small';
  snap.textContent = '现在存一版';
  snap.addEventListener('click', async () => {
    await api('/api/versions', { id: state.project.id, project: state.project, label: '手动快照' });
    flash('已存快照');
    panel.remove();
    openVersions();
  });
  const close = document.createElement('button');
  close.className = 'ghost small';
  close.textContent = '关闭';
  close.addEventListener('click', () => panel.remove());
  ops.append(snap, close);
  panel.append(ops);
  document.querySelector('#timelineView')?.append(panel);

  let data;
  try {
    data = await api('/api/versions?id=' + encodeURIComponent(state.project.id));
  } catch (e) {
    list.textContent = '读取失败：' + e.message;
    return;
  }
  const versions = data.versions ?? [];
  list.innerHTML = '';
  if (!versions.length) {
    list.textContent = '还没有历史版本（编辑 90 秒后会自动留一版）';
    return;
  }
  for (const v of versions) {
    const row = document.createElement('div');
    row.className = 'versions-row';
    const when = String(v.at).replace('T', ' ').slice(0, 19);
    row.innerHTML = `<b>${escapeHtml(when)}</b><span>${escapeHtml(v.label)} · ${v.clips} 段 · ${(v.duration ?? 0).toFixed(1)}s</span>`;
    const btn = document.createElement('button');
    btn.className = 'ghost tiny';
    btn.textContent = '恢复';
    btn.addEventListener('click', async () => {
      if (!window.confirm('回到这一版？当前内容会先存一版作为备份。')) return;
      try {
        const r = await api('/api/versions/restore', { id: state.project.id, versionId: v.id });
        setProject(r.project);
        renderAll();
        save();
        panel.remove();
        flash('已回到 ' + when);
      } catch (e) {
        flash('恢复失败：' + e.message);
      }
    });
    row.append(btn);
    list.append(row);
  }
}


// ── 剪辑界面布局：底部整条时间线，右侧助手 ──────────
function layoutEditor() {
  const view = document.querySelector('#view-timeline');
  const tl = document.querySelector('.tl-timeline');
  if (view && tl && tl.parentElement !== view) view.append(tl);
  const chat = document.querySelector('#view-chat .chat');
  const chatHost = document.querySelector('#tlChatHost');
  if (chat && chatHost && chat.parentElement !== chatHost) chatHost.append(chat);
  const insp = document.querySelector('#view-timeline .tl-inspector');
  const inspHost = document.querySelector('#tlInspHost');
  if (insp && inspHost && insp.parentElement !== inspHost) inspHost.append(insp);

  // 模板工坊并进右栏第三个页签：不再单独占一个大界面
  const tpl = document.querySelector('#view-templates');
  const tplHost = document.querySelector('#tlTplHost');
  if (tpl && tplHost && tpl.parentElement !== tplHost) tplHost.append(tpl);

  const tabs = document.querySelectorAll('.tl-assist-tabs button[data-assist]');
  const hosts = {
    chat: document.querySelector('#tlChatHost'),
    insp: document.querySelector('#tlInspHost'),
    tpl: tplHost,
  };
  const showAssist = (which) => {
    for (const [k, h] of Object.entries(hosts)) if (h) h.hidden = k !== which;
    if (tpl) tpl.hidden = which !== 'tpl';
    for (const b of tabs) b.classList.toggle('on', b.dataset.assist === which);
  };
  for (const b of tabs) b.addEventListener('click', () => showAssist(b.dataset.assist));
  showAssist('chat');
}
layoutEditor();

// ── 侧栏收起/展开：左工程栏、右助手栏，状态记进 localStorage ──
function bindSideFold(btnId, cls, key, side) {
  const btn = document.getElementById(btnId);
  const view = document.querySelector('#view-timeline');
  if (!btn || !view) return;
  const apply = (off) => {
    view.classList.toggle(cls, off);
    // 左栏收起时箭头朝右（点它展开），右栏相反
    btn.textContent = off ? (side === 'l' ? '»' : '«') : (side === 'l' ? '«' : '»');
    btn.title = off ? '展开侧栏' : '收起侧栏';
  };
  btn.addEventListener('click', () => {
    const off = !view.classList.contains(cls);
    localStorage.setItem(key, off ? '1' : '');
    apply(off);
  });
  apply(localStorage.getItem(key) === '1');
}
bindSideFold('tlSideFold', 'side-off', 'aijian.tl-side-off', 'l');
bindSideFold('tlAssistFold', 'assist-off', 'aijian.tl-assist-off', 'r');

// ── 内置素材库（OpenFilm 精选）──────────────────────
const LIB_LABELS = { all: '全部', music: '音乐', sfx: '音效', sticker: '贴纸', lut: '滤镜' };
let libAudio = null;

async function openLibrary() {
  const panel = $('#libPanel');
  if (!panel) return;
  panel.hidden = false;
  if (!state.library) {
    $('#libList').textContent = '读取中…';
    try {
      state.library = await api('/api/library');
    } catch (e) {
      $('#libList').textContent = '素材库读取失败：' + e.message;
      return;
    }
  }
  renderLibTabs();
  renderLibList();
}

function renderLibTabs() {
  const box = $('#libTabs');
  if (!box) return;
  box.innerHTML = '';
  const counts = state.library?.counts ?? {};
  for (const cat of ['all', 'music', 'sfx', 'sticker', 'lut']) {
    const b = document.createElement('button');
    b.className = 'lib-tab' + (state.libCat === cat ? ' on' : '');
    b.textContent = cat === 'all' ? '全部' : `${LIB_LABELS[cat]} ${counts[cat] ?? 0}`;
    b.addEventListener('click', () => {
      state.libCat = cat;
      renderLibTabs();
      renderLibList();
    });
    box.append(b);
  }
}

function libCard(item) {
  const card = document.createElement('div');
  card.className = 'lib-card lib-' + item.cat;
  const isAudio = item.cat === 'music' || item.cat === 'sfx';
  const isLut = item.cat === 'lut';

  if (isLut && item.poster) {
    const img = document.createElement('img');
    img.className = 'lib-thumb';
    img.alt = '';
    img.loading = 'lazy';
    img.src = `/api/library/file?id=${encodeURIComponent(item.id)}&kind=poster`;
    card.append(img);
  } else if (isAudio) {
    const icon = document.createElement('div');
    icon.className = 'lib-thumb lib-icon';
    icon.textContent = item.cat === 'music' ? '♪' : '🔊';
    card.append(icon);
  } else if (item.cat === 'sticker') {
    const img = document.createElement('img');
    img.className = 'lib-thumb sticker';
    img.alt = '';
    img.loading = 'lazy';
    img.src = `/api/library/file?id=${encodeURIComponent(item.id)}`;
    card.append(img);
  }

  const name = document.createElement('div');
  name.className = 'lib-name';
  name.textContent = item.name;
  card.append(name);

  const meta = document.createElement('div');
  meta.className = 'lib-meta';
  const bits = [];
  if (item.durationMs) bits.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  if (item.cat === 'lut') bits.push(item.lutSize ? `${item.lutSize}³ LUT` : 'LUT');
  if (item.license) bits.push(item.license);
  meta.textContent = bits.join(' · ') || '素材';
  meta.title = item.source || '';
  card.append(meta);

  const ops = document.createElement('div');
  ops.className = 'lib-ops';
  if (isAudio) {
    const play = document.createElement('button');
    play.className = 'ghost tiny';
    play.textContent = '试听';
    play.addEventListener('click', () => {
      if (libAudio) { libAudio.pause(); libAudio = null; play.textContent = '试听'; return; }
      libAudio = new Audio(`/api/library/file?id=${encodeURIComponent(item.id)}`);
      libAudio.addEventListener('ended', () => { play.textContent = '试听'; libAudio = null; });
      libAudio.play().catch(() => flash('试听失败'));
      play.textContent = '停止';
    });
    ops.append(play);
  }
  const add = document.createElement('button');
  add.className = 'ghost tiny';
  add.textContent = isLut ? '套到所选片段' : '加入时间线';
  add.addEventListener('click', () => {
    if (isLut) applyLibraryLut(item);
    else if (item.cat === 'sticker') addLibrarySticker(item);
    else addLibraryAudio(item);
  });
  ops.append(add);
  card.append(ops);
  return card;
}

function renderLibList() {
  const box = $('#libList');
  if (!box) return;
  const q = ($('#libSearch')?.value ?? '').trim().toLowerCase();
  const items = (state.library?.items ?? []).filter((it) => {
    if (state.libCat !== 'all' && it.cat !== state.libCat) return false;
    if (!q) return true;
    return `${it.name} ${it.nameEn} ${(it.tags ?? []).join(' ')}`.toLowerCase().includes(q);
  });
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<p class="hint">没有匹配的素材</p>';
    $('#libCount').textContent = '0 项';
    return;
  }
  $('#libCount').textContent = `${items.length} 项`;
  for (const it of items.slice(0, 500)) box.append(libCard(it));
}

/** 音乐/音效 → 音频轨，落在播放头 */
function addLibraryAudio(item) {
  if (!state.project) return;
  snapshot();
  let track = state.project.tracks.find((t) => t.kind === 'audio');
  if (!track) {
    track = { id: uid('t'), kind: 'audio', name: '音频 1', clips: [] };
    state.project.tracks.push(track);
  }
  const dur = Math.max(0.5, Math.round(((item.durationMs || 3000) / 1000) * 100) / 100);
  const clip = {
    id: uid('a'),
    kind: 'audio',
    src: item.path,
    label: item.name,
    start: Math.round(state.time * 100) / 100,
    in: 0,
    duration: dur,
    volume: 1,
    transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
    keys: [],
  };
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
  growDuration();
  state.selected = { trackId: track.id, clipId: clip.id };
  renderAll();
  save();
  flash(`已加入「${item.name}」`);
}

/** 贴纸 → 视频轨上的图片片段 */
function addLibrarySticker(item) {
  if (!state.project) return;
  snapshot();
  let track = state.project.tracks.find((t) => t.kind === 'video');
  if (!track) {
    track = { id: uid('t'), kind: 'video', name: '视频 1', clips: [] };
    state.project.tracks.unshift(track);
  }
  const clip = {
    id: uid('i'),
    kind: 'image',
    src: item.path,
    label: item.name,
    start: Math.round(state.time * 100) / 100,
    in: 0,
    duration: 3,
    transform: { x: 0, y: 0, scale: 0.38, rotate: 0, opacity: 1 },
    keys: [],
  };
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
  growDuration();
  state.selected = { trackId: track.id, clipId: clip.id };
  renderAll();
  save();
  flash(`已加入贴纸「${item.name}」`);
}

/** 滤镜 → 套到当前选中的片段 */
function applyLibraryLut(item) {
  const sel = selectedClip();
  if (!sel) { flash('先在时间线上选一个片段，再套滤镜'); return; }
  snapshot();
  sel.clip.grade = { ...(sel.clip.grade ?? {}), lut: item.path, lutName: item.name };
  renderAll();
  save();
  flash(`已套用「${item.name}」`);
}

// ── 字幕工作台 ──────────────────────────────────────
function textTrack() {
  return state.project.tracks.find((t) => t.kind === 'text');
}

function captionCues() {
  const track = textTrack();
  if (!track) return [];
  return track.clips
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((c) => ({ start: c.start, end: c.start + c.duration, text: c.text ?? '', text2: c.text2 ?? '', clip: c }));
}

function openSubs() {
  renderSubList();
  loadAsrModels();
  $('#subDialog').showModal();
}

function renderSubList() {
  const list = $('#subList');
  const cues = captionCues();
  $('#subCount').textContent = `${cues.length} 条`;
  list.innerHTML = '';
  if (!cues.length) {
    list.innerHTML = '<p class="hint" style="padding:10px">字幕轨上还没有片段。</p>';
    return;
  }
  for (const cue of cues) {
    const row = document.createElement('div');
    row.className = 'subs-row';
    row.innerHTML = `<span class="t">${fmt(cue.start)} → ${fmt(cue.end)}</span>
      <span class="x">${escapeHtml(cue.text.replace(/\n/g, ' / '))}${cue.text2 ? `<br><i class="tr">${escapeHtml(cue.text2)}</i>` : ''}</span>
      <span class="acts"><button class="ghost tiny" data-act="text">改</button><button class="ghost tiny" data-act="tr">译</button></span>`;
    row.querySelector('.t').addEventListener('click', () => { setTime(cue.start); });
    row.querySelector('[data-act="text"]').addEventListener('click', () => {
      const next = window.prompt('字幕文字', cue.text);
      if (next === null) return;
      snapshot();
      cue.clip.text = next;
      renderAll();
      save();
      renderSubList();
    });
    row.querySelector('[data-act="tr"]').addEventListener('click', () => {
      const next = window.prompt('译文（第二行，留空则取消）', cue.text2 ?? '');
      if (next === null) return;
      snapshot();
      cue.clip.text2 = next;
      renderAll();
      save();
      renderSubList();
    });
    list.append(row);
  }
}

function replaceCaptions(cues) {
  const track = textTrack();
  if (!track) return;
  snapshot();
  track.clips = cues
    .filter((c) => c.text?.trim())
    .map((c, i) => ({
      id: uid('s'),
      kind: 'text',
      text: c.text.trim(),
      text2: (c.text2 ?? '').trim(),
      start: Math.round(Math.max(0, c.start) * 100) / 100,
      duration: Math.round(Math.max(0.3, c.end - c.start) * 100) / 100,
      ...(Array.isArray(c.words) && c.words.length >= 2 ? { words: c.words } : {}),
      size: 64,
      color: '#ffffff',
      y: 0.82,
      speed: 1,
      keys: [],
      volume: 1,
      transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
    }))
    .sort((a, b) => a.start - b.start);
  growDuration();
  renderAll();
  save();
  renderSubList();
}

async function importSrt(file) {
  const text = await file.text();
  const cues = parseSrt(text);
  if (!cues.length) {
    window.alert('没解析出字幕，检查一下是不是标准 SRT。');
    return;
  }
  if (captionCues().length && !window.confirm(`将用 ${cues.length} 条替换现有字幕，继续？`)) return;
  replaceCaptions(cues);
}

function exportSrt() {
  const cues = captionCues();
  if (!cues.length) {
    window.alert('没有字幕可导出。');
    return;
  }
  const blob = new Blob([buildSrt(cues)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.project.name || '字幕'}.srt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function shiftSubs(delta) {
  const track = textTrack();
  if (!track || !track.clips.length) return;
  snapshot();
  for (const clip of track.clips) {
    clip.start = Math.round(Math.max(0, clip.start + delta) * 100) / 100;
  }
  track.clips.sort((a, b) => a.start - b.start);
  growDuration();
  renderAll();
  save();
  renderSubList();
}

function splitSentences(text) {
  return text
    .split(/[\n。！？!?]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function genFromText(text, per) {
  const parts = splitSentences(text);
  if (!parts.length) return;
  const track = textTrack();
  if (!track) return;
  snapshot();
  const cues = parts.map((p, i) => ({ start: state.time + i * per, end: state.time + (i + 1) * per, text: p }));
  const created = cues.map((c) => ({
    id: uid('s'),
    kind: 'text',
    text: c.text,
    start: Math.round(c.start * 100) / 100,
    duration: Math.round(per * 100) / 100,
    size: 64,
    color: '#ffffff',
    y: 0.82,
    speed: 1,
    keys: [],
    volume: 1,
    transform: { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 },
  }));
  track.clips.push(...created);
  track.clips.sort((a, b) => a.start - b.start);
  growDuration();
  renderAll();
  save();
  renderSubList();
}

/** 识别：取视频轨上最新加的那段素材做人声识别 */
async function recognizeSubtitles() {
  const btn = $('#subAsr');
  const st = $('#subAsrState');
  const videoTracks = state.project.tracks.filter((t) => t.kind === 'video');
  const clip = videoTracks.flatMap((t) => t.clips).filter((c) => c.src).pop();
  if (!clip) {
    st.textContent = '没有可识别的视频片段';
    return;
  }
  const language = $('#subLang').value;
  const model = $('#subModel').value;
  btn.disabled = true;
  const t0 = Date.now();
  st.textContent = `识别中…（${model}，首次会下载模型）`;
  try {
    const wordMode = $('#subWordMode')?.value ?? 'line';
    const wantWords = wordMode === 'split' ? true : wordMode === 'karaoke' ? 'raw' : false;
    const r = await api('/api/asr/transcribe', { path: clip.src, language, model, words: wantWords });
    if (!r.ok) throw new Error(r.error ?? '识别失败');
    if (!r.cues?.length) {
      st.textContent = '没识别出人声';
      return;
    }
    const offset = clip.start - (clip.in ?? 0);
    const cues = r.cues.map((c) => ({
      start: Math.max(0, c.start + offset),
      end: Math.max(0.3, c.end + offset),
      text: c.text,
      // 整句高亮：把词的起止换算成相对这句字幕的偏移
      words: Array.isArray(c.words) && c.words.length >= 2
        ? c.words.map((w) => ({
            text: String(w.word ?? w.text ?? '').trim(),
            start: Math.max(0, (w.start ?? 0) - c.start),
            end: Math.max(0, (w.end ?? 0) - c.start),
          })).filter((w) => w.text)
        : undefined,
    }));
    if (captionCues().length && !window.confirm(`将用识别到的 ${cues.length} 条替换现有字幕，继续？`)) {
      st.textContent = '已取消';
      return;
    }
    replaceCaptions(cues);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    st.textContent = `识别到 ${cues.length} 条${wantWords ? '词' : ''} · ${secs}s · 语言 ${r.language ?? language}`;
  } catch (e) {
    st.textContent = `失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ── 模型管理 ────────────────────────────────────────
async function loadAsrModels() {
  const sel = $('#subModel');
  let data;
  try {
    data = await api('/api/asr/models');
  } catch {
    return;
  }
  const models = data.models ?? [];
  const installed = models.filter((m) => m.installed);

  const keep = sel.value;
  sel.innerHTML = '';
  for (const m of models) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.installed ? `${m.label}` : `${m.label}（未下载）`;
    o.disabled = !m.installed;
    sel.append(o);
  }
  if (installed.some((m) => m.id === keep)) sel.value = keep;
  else sel.value = installed.some((m) => m.id === 'base') ? 'base' : (installed[0]?.id ?? 'base');

  renderModelRows(models);
}

function renderModelRows(models) {
  const box = $('#asrModelList');
  box.innerHTML = '';
  for (const m of models) {
    const row = document.createElement('div');
    row.className = 'asr-model';
    row.innerHTML = `<b>${m.label}</b><span class="size">${m.sizeMB} MB</span>
      <div class="bar"><i></i></div><span class="state"></span>`;
    const bar = row.querySelector('.bar i');
    const state = row.querySelector('.state');

    if (m.installed) {
      state.textContent = m.bundled ? '随包自带' : '已下载';
      bar.style.width = '100%';
    } else {
      const btn = document.createElement('button');
      btn.className = 'ghost tiny';
      btn.textContent = '下载';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        state.textContent = '下载中…';
        try {
          const { jobId } = await api('/api/asr/download', { model: m.id });
          for (;;) {
            await new Promise((r) => setTimeout(r, 800));
            const j = await api(`/api/asr/download?id=${jobId}`);
            bar.style.width = `${Math.round((j.progress ?? 0) * 100)}%`;
            state.textContent = `${Math.round((j.progress ?? 0) * 100)}%`;
            if (j.status !== 'running') {
              if (j.status === 'failed') {
                state.textContent = `失败：${String(j.error ?? '').slice(0, 60)}`;
                btn.disabled = false;
              } else {
                await loadAsrModels();
              }
              break;
            }
          }
        } catch (e) {
          state.textContent = `失败：${e.message}`;
          btn.disabled = false;
        }
      });
      state.append(btn);
    }
    box.append(row);
  }
}

// ── 出片 ────────────────────────────────────────────
/** 编码器选择：默认自动，记住上次选择 */
async function initCodecSelect() {
  const sel = $('#tlCodec');
  if (!sel) return;
  const saved = localStorage.getItem('aijian.codec') ?? 'cpu';
  sel.value = saved === 'auto' ? 'auto' : 'cpu';
  try {
    const info = await api('/api/export/codec');
    const opt = sel.querySelector('option[value="auto"]');
    if (info?.usable) {
      opt.textContent = `自动（${String(info.name).replace('h264_', '').toUpperCase()}）`;
    } else {
      opt.textContent = '自动（无硬件）';
      if (sel.value === 'auto') sel.value = 'cpu';
    }
  } catch { /* 拿不到就按默认 */ }
  sel.addEventListener('change', () => {
    localStorage.setItem('aijian.codec', sel.value);
    flash(sel.value === 'auto' ? '出片优先用显卡编码' : '出片用 CPU 编码');
  });
}

/** 导出前先确认画面设置：画幅 / 填充 / 字幕样式 */
function openExportDialog() {
  const d = $('#exportDialog');
  if (!d) { exportVideo(); return; }
  $('#exAspect').value = state.project?.aspect ?? '';
  $('#exFit').value = state.project?.fit ?? 'contain';
  $('#exStyle').value = state.project?.captionStyle ?? 'plain';
  d.showModal();
}

async function exportVideo() {
  if (state.exporting) return;
  state.exporting = true;
  const bar = $('#tlExportBar');
  const fill = $('#tlExportFill');
  const text = $('#tlExportText');
  const link = $('#tlExportLink');
  bar.hidden = false;
  link.hidden = true;
  fill.style.width = '0%';
  text.textContent = '导出中…';

  try {
    const codec = $('#tlCodec')?.value === 'auto' ? 'auto' : 'cpu';
    const { jobId } = await api('/api/export/start', { project: state.project, codec });
    for (;;) {
      await new Promise((r) => setTimeout(r, 700));
      const j = await api(`/api/export/job?id=${jobId}`);
      fill.style.width = `${Math.round((j.progress ?? 0) * 100)}%`;
      text.textContent = j.status === 'done'
        ? '导出完成'
        : j.status === 'failed'
          ? `导出失败：${String(j.error ?? '').slice(0, 160)}`
          : `导出中… ${Math.round((j.progress ?? 0) * 100)}%`;
      if (j.status !== 'running') {
        if (j.status === 'done' && j.file) {
          link.href = j.file;
          link.hidden = false;
        }
        break;
      }
    }
  } catch (e) {
    text.textContent = `导出失败：${e.message}`;
  } finally {
    state.exporting = false;
  }
}

// ── 事件 ────────────────────────────────────────────
function boot() {
  $('#tlNew')?.addEventListener('click', () => setProject(newProject()));
  $('#tlAspect')?.addEventListener('change', () => {
    snapshot();
    const v = $('#tlAspect').value;
    if (v) state.project.aspect = v; else delete state.project.aspect;
    renderAll();
    save();
    flash(v ? `画幅：${v}` : '画幅：跟随工程');
  });
  $('#tlFit')?.addEventListener('change', () => {
    snapshot();
    state.project.fit = $('#tlFit').value;
    renderAll();
    save();
    flash(`填充：${$('#tlFit').value === 'cover' ? '铺满裁切' : '留黑'}`);
  });

  $('#tlName').addEventListener('input', () => {
    if (state.project) { state.project.name = $('#tlName').value; save(); }
  });
  $('#tlAddMedia').addEventListener('click', addMedia);
  $('#tlCheckMedia')?.addEventListener('click', checkMissingMedia);
  // 拖放区：拖文件进来导入，点一下打开文件选择
  const drop = $('#tlDrop');
  if (drop) {
    drop.addEventListener('click', () => $('#tlFileInput')?.click());
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('on'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('on'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      drop.classList.remove('on');
      if (e.dataTransfer?.files?.length) importLocalFiles([...e.dataTransfer.files]);
    });
  }
  // 更多：收起不常用工具
  $('#tlMore')?.addEventListener('click', () => document.body.classList.toggle('tools-on'));
  document.querySelectorAll('#tlSteps button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#tlSteps button').forEach((x) => x.classList.toggle('on', x === b));
      const step = b.dataset.step;
      if (step === 'export') { $('#tlExport')?.click(); return; }
      if (step === 'ai' || step === 'insp') {
        document.querySelector(`.tl-assist-tabs button[data-assist="${step === 'ai' ? 'chat' : 'insp'}"]`)?.click();
        return;
      }
      document.querySelector('.tl-side')?.scrollTo({ top: 0, behavior: 'smooth' });
      $('#tlDrop')?.classList.add('pulse');
      setTimeout(() => $('#tlDrop')?.classList.remove('pulse'), 900);
    });
  });
  $('#tlLibraryOpen')?.addEventListener('click', openLibrary);
  // 左侧素材分类：音乐/音效/贴纸直接开素材库对应分类
  document.querySelectorAll('#assetTabs button').forEach((b) => {
    b.addEventListener('click', async () => {
      document.querySelectorAll('#assetTabs button').forEach((x) => x.classList.toggle('on', x === b));
      const tab = b.dataset.tab;
      if (tab === 'media') { $('#tlDrop')?.scrollIntoView({ block: 'nearest' }); return; }
      if (tab === 'text') { flash('在字幕轨左侧点「＋ 字幕」即可加一条文字'); return; }
      if (!state.library) await openLibrary(); else openLibrary();
      const label = { music: '音乐', sfx: '音效', sticker: '贴纸' }[tab];
      const btn = [...document.querySelectorAll('#libTabs .lib-tab')].find((x) => x.textContent.startsWith(label));
      btn?.click();
    });
  });
  $('#libClose')?.addEventListener('click', () => { $('#libPanel').hidden = true; if (libAudio) { libAudio.pause(); libAudio = null; } });
  $('#libSearch')?.addEventListener('input', renderLibList);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#libPanel')?.hidden) { $('#libPanel').hidden = true; if (libAudio) { libAudio.pause(); libAudio = null; } }
  });
  $('#tlVersions')?.addEventListener('click', openVersions);
  $('#tlPickFile')?.addEventListener('click', () => $('#tlFileInput')?.click());
  $('#tlFileInput')?.addEventListener('change', (e) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    if (files.length) importLocalFiles(files);
  });
  // 整页都能接住从资源管理器拖进来的文件
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', async (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    await importLocalFiles([...e.dataTransfer.files]);
  });
  $('#tlMediaPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') addMedia(); });

  canvas.addEventListener('pointerdown', (e) => {
    if (!state.maskDraw) return;
    const r = canvas.getBoundingClientRect();
    const x = Math.round(clamp((e.clientX - r.left) / r.width, 0, 1) * 1000) / 1000;
    const y = Math.round(clamp((e.clientY - r.top) / r.height, 0, 1) * 1000) / 1000;
    state.maskDraw.points.push([x, y]);
    draw();
  });
  canvas.addEventListener('dblclick', () => { if (state.maskDraw) commitMaskDraw(); });
  window.addEventListener('keydown', (e) => {
    if (!state.maskDraw) return;
    if (e.key === 'Enter') { e.preventDefault(); commitMaskDraw(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelMaskDraw(); }
  });
  $('#tlPlay').addEventListener('click', togglePlay);
  $('#tlDelete').addEventListener('click', () => deleteSelected(false));
  $('#tlRipple').addEventListener('click', () => deleteSelected(true));
  $('#tlSplit').addEventListener('click', splitAtPlayhead);
  $('#tlMarker').addEventListener('click', addMarker);
  $('#tlTransition').addEventListener('click', addTransition);
  $('#tlUndo').addEventListener('click', undo);
  $('#tlRedo').addEventListener('click', redo);
  $('#tlZoomIn').addEventListener('click', () => setZoom(state.zoom * 1.4));
  $('#tlZoomOut').addEventListener('click', () => setZoom(state.zoom / 1.4));
  $('#tlBlade').addEventListener('click', () => { state.blade = !state.blade; renderTransport(); });
  $('#tlSnap')?.addEventListener('click', () => { state.snap = !state.snap; renderTransport(); });
  // 导出前先确认画幅 / 填充 / 字幕样式（确认后才真正出片）
  $('#tlExport').addEventListener('click', openExportDialog);
  $('#exCancel')?.addEventListener('click', () => $('#exportDialog').close());
  $('#exStart')?.addEventListener('click', () => {
    snapshot();
    const aspect = $('#exAspect').value;
    if (aspect) state.project.aspect = aspect; else delete state.project.aspect;
    state.project.fit = $('#exFit').value;
    state.project.captionStyle = $('#exStyle').value;
    syncAspectControls();
    const styleSel = $('#subStyle');
    if (styleSel) styleSel.value = state.project.captionStyle;
    renderAll();
    save();
    $('#exportDialog').close();
    exportVideo();
  });
  initCodecSelect();
  $('#tlPack').addEventListener('click', packSequence);
  $('#tlExplode').addEventListener('click', explodeSequence);
  $('#tlGroup').addEventListener('click', groupSelection);
  $('#tlUngroup').addEventListener('click', ungroupSelection);
  $('#tlAuto').addEventListener('click', autoFilm);
  $('#tlMusic').addEventListener('click', autoMusic);
  $('#tlProxy').addEventListener('click', makeProxies);
  $('#tlBatch').addEventListener('click', batchExport);
  $('#tlAlbum').addEventListener('click', makeAlbum);
  $('#tlMeters').addEventListener('click', showMeters);

  // 字幕工作台
  $('#tlSubs').addEventListener('click', openSubs);
  $('#subClose').addEventListener('click', () => $('#subDialog').close());
  $('#subExport').addEventListener('click', exportSrt);
  $('#subAsr').addEventListener('click', recognizeSubtitles);
  $('#subModels').addEventListener('click', () => {
    const box = $('#asrModelList');
    box.hidden = !box.hidden;
  });
  $('#subShiftGo').addEventListener('click', () => {
    const delta = Number($('#subShift').value) || 0;
    if (!delta) return;
    shiftSubs(delta);
  });
  const styleSel = $('#subStyle');
  if (styleSel) {
    styleSel.value = state.project?.captionStyle ?? 'plain';
    styleSel.addEventListener('change', () => {
      snapshot();
      state.project.captionStyle = styleSel.value;
      renderAll();
      save();
      flash(`字幕样式：${styleSel.selectedOptions[0].textContent}`);
    });
  }
  $('#subGen').addEventListener('click', () => {
    const text = $('#subText').value;
    const per = Math.max(0.5, Number($('#subPer').value) || 3);
    if (!text.trim()) return;
    genFromText(text, per);
    $('#subText').value = '';
  });
  $('#subImport').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importSrt(file);
    e.target.value = '';
  });

  $('#tlRuler').addEventListener('pointerdown', beginScrub);
  // 整条播放头竖线都能拖，不用非得抓标尺
  $('#tlPlayhead')?.addEventListener('pointerdown', beginScrub);
  $('#tlScroll').addEventListener('scroll', positionPlayhead);

  window.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea')) return;
    if (document.querySelector('#view-timeline').hidden) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (ctrl && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(e.shiftKey); }
    if (e.key === 's' || e.key === 'S') splitAtPlayhead();
    if (e.key === 'm' || e.key === 'M') addMarker();
    if (e.key === 'c' || e.key === 'C') { state.blade = !state.blade; renderTransport(); }
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const d = e.key === 'ArrowLeft' ? -0.5 : 0.5;
      if (ctrl) applySlip(d); else applySlide(d);
    }
  });

  document.querySelector('.tab[data-view="timeline"]')?.addEventListener('click', () => {
    if (!state.project) setProject(newProject());
    refreshProjects();
    // 助手可能刚改过工程：切回来时同步一次
    api('/api/workspace')
      .then(({ activeProjectId }) => {
        if (activeProjectId && state.project?.id !== activeProjectId) {
          return api(`/api/projects/load?id=${encodeURIComponent(activeProjectId)}`)
            .then(({ project }) => { setProject(project); refreshProjects(); });
        }
        return null;
      })
      .catch(() => {});
    requestAnimationFrame(() => { renderAll(); positionPlayhead(); });
  });

  setInterval(() => { if (!state.playing) draw(); }, 240);

  if (!document.querySelector('#view-timeline').hidden) {
    setProject(newProject());
    refreshProjects();
    requestAnimationFrame(() => { renderAll(); positionPlayhead(); });
  }

  const bootHash = window.__initialHash || location.hash;
  const deep = bootHash.match(/^#timeline\/([\w-]+)(?:\/([\w-]+))?$/);
  if (deep) {
    api(`/api/projects/load?id=${encodeURIComponent(deep[1])}`)
      .then(({ project }) => {
        setProject(project);
        if (deep[2] === 'subs') {
          openSubs();
        } else if (deep[2]) {
          for (const track of project.tracks) {
            if (track.clips.some((c) => c.id === deep[2])) {
              state.selected = { trackId: track.id, clipId: deep[2] };
              break;
            }
          }
          renderAll();
        }
        refreshProjects();
      })
      .catch((e) => console.warn('载入工程失败', e.message));
  }
}

boot();






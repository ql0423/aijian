const $ = (s) => document.querySelector(s);

let lastBrief = '';

const post = async (path, body) => {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
};

function fact(label, value, tone = '') {
  const div = document.createElement('div');
  div.className = `fact ${tone}`;
  div.innerHTML = `<span class="k">${label}</span><span class="v">${value}</span>`;
  return div;
}

async function analyze() {
  const path = refPathValue();
  if (!path) return;
  $('#refEmpty').innerHTML = '<p>正在体检…</p>';
  $('#refEmpty').hidden = false;
  $('#refMain').hidden = true;

  try {
    const { result, brief } = await post('/api/reference/analyze', { path });
    lastBrief = brief;

    $('#refEmpty').hidden = true;
    $('#refMain').hidden = false;
    $('#refName').textContent = path.split(/[\\/]/).pop();
    $('#refMeta').textContent = path;

    const p = result.probe ?? {};
    const c = result.cuts ?? {};
    const bands = result.sharp ?? [];
    const box = $('#refFacts');
    box.innerHTML = '';
    box.append(
      fact('画布', `${p.width}×${p.height}`),
      fact('帧率', `${p.fpsRaw ?? p.fps}`),
      fact('时长', `${Number(p.duration ?? 0).toFixed(3)}s`),
      fact('帧数', String(p.frames ?? '?')),
      fact('切点判读', c.verdict ?? '?', c.verdict === 'every-frame-change' ? 'warn' : ''),
      fact('逐帧中位 / p95', `${c.frameDiff?.medianMae ?? '?'} / ${c.frameDiff?.p95Mae ?? '?'}`),
      fact('音轨', p.audio ? `${p.audio.codec} ${p.audio.sampleRate}Hz ${p.audio.channels}ch` : '无'),
    );
    if (bands.length) {
      box.append(fact('清晰带', bands.map((b) => b.bandFraction.join('–')).join('  ')));
      if (result.bandStable !== null) {
        box.append(fact('清晰带稳定度', result.bandStable.toFixed(3), result.bandStable > 0.05 ? 'warn' : 'ok'));
      }
    }

    $('#refBrief').textContent = brief;
  } catch (e) {
    $('#refEmpty').innerHTML = `<p>分析失败：${escapeHtml(e.message)}</p>`;
    $('#refEmpty').hidden = false;
  }
}

async function region() {
  const path = refPathValue();
  const roi = $('#refRoi').value.trim();
  if (!path || !roi) return;
  const parts = roi.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    $('#refRegionOut').innerHTML = '<p class="hint">roi 要写成 x,y,w,h</p>';
    return;
  }
  $('#refRegionOut').innerHTML = '<p class="hint">正在量…</p>';
  try {
    const r = await post('/api/reference/region', { path, roi: parts, options: { fps: 30 } });
    $('#refRegionOut').innerHTML = `
      <div class="ref-facts" style="margin-top:14px">
        <div class="fact"><span class="k">区域</span><span class="v">${roi}</span></div>
        <div class="fact"><span class="k">平均差异</span><span class="v">${r.meanMae}</span></div>
        <div class="fact"><span class="k">变化帧占比</span><span class="v">${(r.changedRatio * 100).toFixed(1)}%</span></div>
        <div class="fact"><span class="k">样本</span><span class="v">${r.samples}</span></div>
      </div>`;
  } catch (e) {
    $('#refRegionOut').innerHTML = `<p class="hint">量的失败：${escapeHtml(e.message)}</p>`;
  }
}

async function scaffold() {
  const path = refPathValue();
  if (!path) return;
  const btn = $('#refScaffold');
  const withAsr = $('#refAsr')?.checked ?? false;
  btn.disabled = true;
  btn.textContent = withAsr ? '识别台词 + 生成中…' : '生成中…';
  try {
    const r = await post('/api/reference/scaffold', { path, asr: withAsr });
    const capLine = r.captions ? `\n字幕：${r.captions} 条（已写进页面，另存 assets/captions.srt）` : '';
    $('#refBrief').textContent = `${lastBrief}\n\n工程已生成：${r.dir}${capLine}\n文件：${r.files.join(' · ')}`;
    const el = document.createElement('div');
    el.className = 'ref-facts';
    el.style.marginTop = '14px';
    el.innerHTML = `
      <div class="fact ok"><span class="k">工程目录</span><span class="v" style="word-break:break-all">${escapeHtml(r.dir)}</span></div>
      <div class="fact"><span class="k">画布</span><span class="v">${r.spec.width}×${r.spec.height}</span></div>
      <div class="fact"><span class="k">帧率 / 时长</span><span class="v">${r.spec.fps}fps / ${r.spec.duration}s</span></div>
    `;
    $('#refRegionOut').innerHTML = '';
    $('#refRegionOut').append(el);
  } catch (e) {
    $('#refBrief').textContent = `${lastBrief}\n\n生成失败：${e.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '生成工程骨架';
  }
}
// 参考片 → ai剪 自己的时间线工程：按镜头切好铺进轨道，直接进剪辑台改
async function toTimeline() {
  const path = refPathValue();
  if (!path) {
    $('#refBrief').textContent = '先在左边填参考片的完整路径。';
    return;
  }
  const btn = $('#refTimeline');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '切分中…';
  try {
    const r = await post('/api/reference/timeline', { path });
    $('#refBrief').textContent = `${lastBrief}\n\n已建工程 ${r.id}：${r.clips} 个镜头，总长 ${r.duration}s。正在进剪辑台…`;
    location.hash = '#timeline/' + r.id;
    location.reload();
  } catch (e) {
    $('#refBrief').textContent = `${lastBrief}\n\n切进时间线失败：${e.message}`;
    btn.disabled = false;
    btn.textContent = old;
  }
}

function toChat() {
  if (!lastBrief) return;
  const input = document.querySelector('#input');
  if (!input) return;
  input.value = lastBrief;
  input.dispatchEvent(new Event('input'));
  window.__home?.showView?.('chat');
  input.focus();
}

// Windows「复制为路径」会带引号（还有全角引号），直接丢给 ffprobe 会 Invalid argument
function refPathValue() {
  return $('#refPath').value.trim().replace(/^["'\u201c\u201d\u300c\u300d]+|["'\u201c\u201d\u300c\u300d]+$/g, '').trim();
}

// Electron 32 起 File.path 没了，真实路径只能从 preload 的 webUtils 拿
function filePathOf(file) {
  if (!file) return '';
  try {
    return window.aijian?.pathForFile?.(file) || file.path || '';
  } catch {
    return file.path || '';
  }
}

// 没有真实路径（比如用浏览器开 http://127.0.0.1:7717）时，把文件传到服务端，用落地那份分析
async function uploadForAnalyze(file) {
  const res = await fetch(`/api/media/upload?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: await file.arrayBuffer(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.path) throw new Error(data.error ?? `上传失败 HTTP ${res.status}`);
  return data.path;
}

// 拖进来 / 选进来一个文件：有路径直接分析，没路径先上传再分析
async function openFile(file) {
  if (!file) return;
  const p = filePathOf(file);
  if (p) {
    $('#refPath').value = p;
    $('#refPath').dispatchEvent(new Event('input'));
    await analyze();
    return;
  }
  $('#refEmpty').innerHTML = `<p>正在读取「${escapeHtml(file.name)}」…</p>`;
  $('#refEmpty').hidden = false;
  $('#refMain').hidden = true;
  try {
    $('#refPath').value = await uploadForAnalyze(file);
    await analyze();
  } catch (e) {
    $('#refEmpty').innerHTML = `<p>读取失败：${escapeHtml(e.message)}</p>`;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

window.__reference = { openFile };

$('#refAnalyze').addEventListener('click', analyze);
$('#refTimeline').addEventListener('click', toTimeline);
$('#refTimeline2')?.addEventListener('click', toTimeline);
$('#refPick')?.addEventListener('click', () => $('#refFile').click());
$('#refFile')?.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (f) openFile(f);
});

// 直接把视频拖进参考片页：读路径 + 自动分析
const refView = document.querySelector('#view-reference');
if (refView) {
  refView.addEventListener('dragover', (e) => { e.preventDefault(); refView.classList.add('drop-hot'); });
  refView.addEventListener('dragleave', () => refView.classList.remove('drop-hot'));
  refView.addEventListener('drop', async (e) => {
    e.preventDefault();
    refView.classList.remove('drop-hot');
    const files = [...(e.dataTransfer?.files ?? [])];
    const media = files.find((f) => /\.(mp4|mov|mkv|m4v|webm|avi|flv|ts|mp3|wav|m4a|aac|flac)$/i.test(f.name)) ?? files[0];
    if (media) await openFile(media);
  });
}
$('#refRegion').addEventListener('click', region);
$('#refToChat').addEventListener('click', toChat);
$('#refScaffold').addEventListener('click', scaffold);
$('#refPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') analyze(); });

// ── 参考片页左栏收起/展开，状态记进 localStorage ────
const refFoldBtn = document.querySelector('#refSideFold');
if (refFoldBtn && refView) {
  const applyRefFold = (off) => {
    refView.classList.toggle('ref-side-off', off);
    refFoldBtn.textContent = off ? '»' : '«';
    refFoldBtn.title = off ? '展开侧栏' : '收起侧栏';
  };
  refFoldBtn.addEventListener('click', () => {
    const off = !refView.classList.contains('ref-side-off');
    localStorage.setItem('aijian.ref-side-off', off ? '1' : '');
    applyRefFold(off);
  });
  applyRefFold(localStorage.getItem('aijian.ref-side-off') === '1');
}

import * as P from './lib/paths.mjs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync, createReadStream, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { runTurn } from './lib/agent.mjs';
import { chat, looksVisionCapable } from './lib/providers.mjs';
import { callTool, engineState } from './lib/engine.mjs';
import { describeProviders, loadSettings, saveSettings } from './lib/settings.mjs';
import { analyze, inkBox, regionChange, toBrief } from './lib/reference.mjs';
import { planWithAI, shotsFromAnalysis } from './lib/reference-plan.mjs';
import { analyzeFrames } from './lib/reference-vision.mjs';
import { scaffoldProject } from './lib/scaffold.mjs';
import {
  emptyProject, listProjects, loadProject, normalizeProject, probeMedia, projectPath, saveProject, withAspect,
} from './lib/project.mjs';
import { detectShots, planCuts } from './lib/detect.mjs';
import { EXPORT_ROOT, runExport } from './lib/export.mjs';
import { waveform } from './lib/waveform.mjs';
import { DEFAULT_MODEL, asrStatus, downloadModel, listModels, transcribe } from './lib/asr.mjs';
import { applyOps, opsDoc } from './lib/editor.mjs';
import { autoFilm } from './lib/auto.mjs';
import { albumFilm } from './lib/album.mjs';
import { measureProject } from './lib/meters.mjs';
import { importStats, makeFilmstripAsync, makeThumb, saveImport, THUMB_DIR } from './lib/thumbs.mjs';
import { dropVersion, listVersions, readVersion, saveVersion } from './lib/versions.mjs';
import { libraryStats, libraryItem, libraryFile, listLibrary } from './lib/library.mjs';
import { expandToWords } from './lib/words.mjs';
import { checkLut, listLuts, parseCube } from './lib/lut.mjs';
import { renderFrame } from './lib/preview.mjs';
import { batchEta, cancelBatch, getBatch, pauseBatch, startBatchExport } from './lib/batch.mjs';
import { projectThumb } from './lib/project-thumb.mjs';
import { cancelExportRun } from './lib/export.mjs';
import { detectEncoders } from './lib/codec.mjs';
import { listJobs, markInterrupted, readJob, saveJob } from './lib/jobs.mjs';
import { applyPreset, deletePreset, getPreset, listPresets, presetFromProject, savePreset } from './lib/preset.mjs';
import { audioStatus } from './lib/beats.mjs';
import { ensurePythonHome } from './lib/python.mjs';

ensurePythonHome();

const asrDownloads = new Map();

const exportJobs = new Map();
// 上次进程退出时还在跑的作业，现在标成中断
markInterrupted('export');
markInterrupted('batch');
let activeProjectId = null;   // 最近打开/保存的工程，助手改的就是它
import {
  STEP_PROGRESS, dropSession, getSession, listPackages, openPackage, publicView, runStep, saveParams, savePhoto,
} from './lib/template.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, 'web');
const PORT = Number(process.env.PORT ?? 7717);
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
};

function readVersionFile() {
  try {
    // 跟着自己的 studio 目录走：打包后是 resources/studio/version.json，不再是开发盘路径
    const raw = JSON.parse(readFileSync(join(P.STUDIO_DIR, 'version.json'), 'utf8'));
    return { version: String(raw.version ?? '1.0.0'), updateUrl: raw.updateUrl ?? '', downloadUrl: raw.downloadUrl ?? '', notes: raw.notes ?? '' };
  } catch {
    return { version: '1.0.0', updateUrl: '', downloadUrl: '', notes: '' };
  }
}

function compareVersion(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 从资源管理器「复制为路径」粘过来会带引号（含全角），ffprobe 会直接报 Invalid argument
function cleanPath(p) {
  return String(p ?? '').trim().replace(/^["'\u201c\u201d\u300c\u300d]+|["'\u201c\u201d\u300c\u300d]+$/g, '').trim();
}

/** 参考片相关的三条路都先确认文件在不在，不然 ffprobe 只会回一句 Illegal byte sequence */
function requireFile(res, p) {
  if (existsSync(p)) return true;
  sendJson(res, 400, { error: `找不到这个文件：${p}` });
  return false;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  // 所有接口的 path 都在这里统一去引号，前端漏清也不会挂
  if (body && typeof body.path === 'string') body.path = cleanPath(body.path);
  return body;
}

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const MEDIA_MIME = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};

/** 素材直传：浏览器 <video> 要能拖进度，必须支持 Range */
function streamMedia(req, res, file) {
  const stat = statSync(file);
  if (!stat.isFile()) {
    res.writeHead(404).end();
    return;
  }
  const type = MEDIA_MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
    createReadStream(file).pipe(res);
    return;
  }

  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Number(m[2]) : stat.size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }
  end = Math.min(end, stat.size - 1);
  res.writeHead(206, {
    'Content-Type': type,
    'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${stat.size}`,
    'Accept-Ranges': 'bytes',
  });
  createReadStream(file, { start, end }).pipe(res);
}

async function serveFile(res, target, downloadName) {
  try {
    const st = statSync(target);
    if (!st.isFile()) throw new Error('not a file');
    const data = await readFile(target);
    const headers = {
      'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
      // 本地应用：每次都用最新文件，别让 Chromium 启发式缓存住旧的 js/css
      'Cache-Control': 'no-store, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    };
    if (downloadName) headers['Content-Disposition'] = `inline; filename="${downloadName}"`;
    res.writeHead(200, headers);
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const target = normalize(join(WEB, rel));
  if (!target.startsWith(WEB)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  if (await serveFile(res, target)) return;
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
}

function sessionAsset(session, relPath) {
  const base = join(session.instance?.instanceDirectory ?? session.dir, 'project');
  const target = normalize(join(base, relPath));
  if (!target.startsWith(normalize(base))) return null;
  return target;
}

/* ── 异步作业 ──────────────────────────────
   一步一个 job，界面轮询拿进度，HTTP 不再被 7 分钟的渲染占住。 */
const jobs = new Map();
let lastAnalysis = null;   // { path, at, result } —— 供脚手架复用，避免重复分析

function jobSnapshot(job) {
  const spec = STEP_PROGRESS[job.step] ?? { base: 0, span: 100, expect: 10, label: job.step };
  const elapsed = (Date.now() - job.startedAt) / 1000;
  const ratio = Math.min(1, elapsed / Math.max(spec.expect, 0.1));
  const progress = job.status === 'running'
    ? Math.round(spec.base + spec.span * ratio)
    : (job.result?.ok ? 100 : Math.round(spec.base + spec.span * ratio));
  return {
    id: job.id,
    step: job.step,
    label: spec.label,
    status: job.status,
    progress,
    elapsedSec: Math.round(elapsed),
    etaSec: Math.max(0, Math.round(spec.expect - elapsed)),
    lines: job.lines.slice(-24),
    result: job.result,
    error: job.error ?? null,
  };
}

function startJob(session, step) {
  const running = [...jobs.values()].find((j) => j.sessionId === session.id && j.status === 'running');
  if (running) throw new Error(`「${running.step}」还在跑，等它结束`);

  const job = {
    id: `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    sessionId: session.id,
    step,
    startedAt: Date.now(),
    status: 'running',
    lines: [],
    result: null,
    error: null,
  };
  jobs.set(job.id, job);

  runStep(session, step, (event) => {
    if (event.type === 'line') {
      job.lines.push(event.text);
      if (job.lines.length > 400) job.lines.shift();
    }
  })
    .then((result) => {
      job.result = result;
      job.status = result?.ok ? 'done' : 'failed';
    })
    .catch((e) => {
      job.error = e.message;
      job.status = 'failed';
    });

  return job;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const { pathname } = url;

  try {
    // ── 时间线工程 ────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/media/info') {
      const p = url.searchParams.get('path');
      if (!p) return sendJson(res, 400, { error: '缺少 path' });
      return sendJson(res, 200, await probeMedia(p));
    }


    if (req.method === 'GET' && pathname === '/api/version/check') {
      const info = readVersionFile();
      const configured = (info.updateUrl || process.env.AIJIAN_UPDATE_URL || '').trim();
      const base = { current: info.version, configured: Boolean(configured), downloadUrl: info.downloadUrl ?? '' };
      if (!configured) return sendJson(res, 200, { ...base, latest: info.version, hasUpdate: false, note: '本地版没有配置在线更新源，当前就是随包的最新版。' });
      try {
        const r = await fetch(configured, {
          signal: AbortSignal.timeout(8000),
          // GitHub API 不带 User-Agent 会直接 403
          headers: { accept: 'application/json', 'user-agent': 'aijian-update-check' },
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const remote = await r.json();
        // 兼容两种来源：自家 version.json（version/notes/url）和 GitHub Releases API（tag_name/body/html_url）
        const latest = String(remote.version ?? remote.tag_name ?? '').trim().replace(/^v/i, '');
        if (!latest) throw new Error('返回里没有 version 或 tag_name');
        const hasUpdate = compareVersion(latest, info.version) > 0;
        return sendJson(res, 200, {
          ...base,
          latest,
          hasUpdate,
          notes: remote.notes ?? remote.body ?? '',
          downloadUrl: remote.html_url ?? remote.url ?? base.downloadUrl,
          from: configured,
        });
      } catch (e) {
        return sendJson(res, 200, { ...base, latest: info.version, hasUpdate: false, error: '检查更新失败：' + e.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/library') {
      const cat = url.searchParams.get('cat') ?? 'all';
      const q = url.searchParams.get('q') ?? '';
      return sendJson(res, 200, { ...libraryStats(), items: listLibrary({ cat, q }) });
    }

    if (req.method === 'GET' && pathname === '/api/library/file') {
      const id = url.searchParams.get('id') ?? '';
      const item = libraryItem(id);
      if (!item) return sendJson(res, 404, { error: '没有这个素材' });
      const key = url.searchParams.get('kind') === 'poster' ? 'poster' : 'file';
      const file = libraryFile(item, key);
      if (!file) return sendJson(res, 404, { error: '素材文件不见了' });
      return streamMedia(req, res, file);
    }
    if (req.method === 'GET' && pathname === '/api/media/stream') {
      const p = url.searchParams.get('path');
      if (!p || !existsSync(p)) return sendJson(res, 404, { error: '没有这个文件' });
      return streamMedia(req, res, p);
    }

    if (req.method === 'GET' && pathname === '/api/media/thumb') {
      const p = url.searchParams.get('path') ?? '';
      const t = Number(url.searchParams.get('t') ?? 1);
      const w = Number(url.searchParams.get('w') ?? 240);
      const r = makeThumb(p, { t, width: w });
      if (!r.ok) return sendJson(res, 404, { error: r.error });
      return streamMedia(req, res, r.path);
    }

    // 时间线片段缩略帧带：一次请求出一条 N 帧长图（比每帧一个 thumb 请求快一个量级）
    if (req.method === 'GET' && pathname === '/api/media/filmstrip') {
      const p = url.searchParams.get('path') ?? '';
      const t = Number(url.searchParams.get('t') ?? 0);
      const dur = Number(url.searchParams.get('dur') ?? 0);
      const n = Number(url.searchParams.get('n') ?? 4);
      const w = Number(url.searchParams.get('w') ?? 160);
      const r = await makeFilmstripAsync(p, { t, dur, n, width: w });
      if (!r.ok) return sendJson(res, 404, { error: r.error });
      return streamMedia(req, res, r.path);
    }

    if (req.method === 'POST' && pathname === '/api/media/upload') {
      const buf = await readRaw(req);
      const name = url.searchParams.get('name') ?? 'upload-' + Date.now() + '.bin';
      const saved = saveImport(name, buf);
      if (!saved.ok) return sendJson(res, 400, { error: saved.error });
      const info = await probeMedia(saved.path);
      return sendJson(res, 200, { ...saved, info });
    }

    if (req.method === 'GET' && pathname === '/api/media/stats') {
      return sendJson(res, 200, importStats());
    }

    if (req.method === 'GET' && pathname === '/api/versions') {
      const id = url.searchParams.get('id') ?? '';
      return sendJson(res, 200, { versions: listVersions(id) });
    }

    if (req.method === 'POST' && pathname === '/api/versions') {
      const body = await readBody(req);
      if (!body.id || !body.project) return sendJson(res, 400, { error: '缺少 id 或 project' });
      const r = saveVersion(body.id, body.project, body.label ?? '手动快照');
      if (!r.ok) return sendJson(res, 400, r);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && pathname === '/api/versions/restore') {
      const body = await readBody(req);
      if (!body.id || !body.versionId) return sendJson(res, 400, { error: '缺少 id 或 versionId' });
      const project = readVersion(body.id, body.versionId);
      if (!project) return sendJson(res, 404, { error: '这一版不见了' });
      const saved = saveProject(normalizeProject(project));
      saveVersion(saved.id, saved, '回滚前自动备份');
      return sendJson(res, 200, { project: saved });
    }

    if (req.method === 'DELETE' && pathname === '/api/versions') {
      const id = url.searchParams.get('id') ?? '';
      const versionId = url.searchParams.get('versionId') ?? '';
      return sendJson(res, 200, { ok: dropVersion(id, versionId) });
    }
    if (req.method === 'POST' && pathname === '/api/mask/png') {
      const buf = await readRaw(req);
      if (!buf.length) return sendJson(res, 400, { error: '空文件' });
      const dir = P.MASKS_DIR;
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `poly-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.png`);
      writeFileSync(file, buf);
      return sendJson(res, 200, { ok: true, path: file });
    }
    if (req.method === 'POST' && pathname === '/api/media/check') {
      const body = await readBody(req);
      const paths = Array.isArray(body.paths) ? body.paths : [];
      const out = [];
      for (const p of paths.slice(0, 200)) {
        const ok = typeof p === 'string' && existsSync(p);
        out.push({ path: p, ok });
      }
      return sendJson(res, 200, { items: out });
    }
    if (req.method === 'GET' && pathname === '/api/media/waveform') {
      const p = url.searchParams.get('path');
      if (!p) return sendJson(res, 400, { error: '缺少 path' });
      const buckets = Math.min(4000, Math.max(50, Number(url.searchParams.get('buckets') ?? 600)));
      const start = Math.max(0, Number(url.searchParams.get('start') ?? 0));
      const duration = Math.max(0, Number(url.searchParams.get('duration') ?? 0));
      return sendJson(res, 200, await waveform(p, buckets, start, duration));
    }

    if (req.method === 'POST' && pathname === '/api/asr/transcribe') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      try {
        const result = await transcribe(body.path, {
          language: body.language ?? 'zh',
          model: body.model ?? 'small',
        });
        // 整句高亮：把带词时间的 cue 原样返回（前端自己换算相对时间）
        if (body.words === 'raw') return sendJson(res, 200, result);
        // 逐词切条：用词时间戳拆成一条条词级字幕
        if (body.words && result.cues?.length) {
          const words = expandToWords(result.cues);
          return sendJson(res, 200, { ...result, cues: words, wordCount: words.length });
        }
        return sendJson(res, 200, result);
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/asr/status') {
      return sendJson(res, 200, asrStatus());
    }

    if (req.method === 'GET' && pathname === '/api/asr/models') {
      return sendJson(res, 200, { models: listModels(), default: DEFAULT_MODEL });
    }

    if (req.method === 'POST' && pathname === '/api/asr/download') {
      const body = await readBody(req);
      if (!body.model) return sendJson(res, 400, { error: '缺少 model' });
      const job = { id: `d-${Date.now().toString(36)}`, model: body.model, status: 'running', progress: 0, error: null };
      asrDownloads.set(job.id, job);
      downloadModel(body.model, (p) => { job.progress = p; })
        .then(() => { job.status = 'done'; job.progress = 1; })
        .catch((e) => { job.status = 'failed'; job.error = e.message; });
      return sendJson(res, 202, { jobId: job.id });
    }

    if (req.method === 'GET' && pathname === '/api/asr/download') {
      const job = asrDownloads.get(url.searchParams.get('id'));
      if (!job) return sendJson(res, 404, { error: '作业不存在' });
      return sendJson(res, 200, { status: job.status, progress: job.progress, error: job.error, model: job.model });
    }

    if (req.method === 'GET' && pathname === '/api/projects') {
      return sendJson(res, 200, { projects: listProjects() });
    }

    if (req.method === 'POST' && pathname === '/api/projects/save') {
      const body = await readBody(req);
      if (!body.project) return sendJson(res, 400, { error: '缺少 project' });
      const saved = saveProject(body.project);
      activeProjectId = saved.id;
      return sendJson(res, 200, { ok: true, project: saved });
    }

    if (req.method === 'GET' && pathname === '/api/projects/load') {
      const id = url.searchParams.get('id');
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      const project = loadProject(id);
      if (!project) return sendJson(res, 404, { error: '找不到这个工程' });
      activeProjectId = project.id;
      return sendJson(res, 200, { project });
    }

    // 删除工程（只删工程文件，不动素材）
    const projDel = pathname.match(/^\/api\/projects\/([\w-]{1,64})$/);
    if (req.method === 'DELETE' && projDel) {
      const id = projDel[1];
      const file = projectPath(id);
      if (!existsSync(file)) return sendJson(res, 404, { error: '找不到这个工程' });
      unlinkSync(file);
      if (activeProjectId === id) activeProjectId = null;
      return sendJson(res, 200, { ok: true, id });
    }

    // ── 助手编辑接口 ──────────────────────────────
    if (req.method === 'GET' && pathname === '/api/editor/read') {
      const id = url.searchParams.get('id');
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      const project = loadProject(id);
      if (!project) return sendJson(res, 404, { error: '找不到这个工程' });
      return sendJson(res, 200, { project, ops: opsDoc() });
    }

    if (req.method === 'GET' && pathname === '/api/editor/ops') {
      return sendJson(res, 200, { doc: opsDoc() });
    }

    if (req.method === 'POST' && pathname === '/api/editor/apply') {
      const body = await readBody(req);
      if (!body.id) return sendJson(res, 400, { error: '缺少 id' });
      const current = loadProject(body.id);
      if (!current) return sendJson(res, 404, { error: '找不到这个工程' });
      const { project, results } = await applyOps(current, body.ops ?? []);
      saveProject(project);
      return sendJson(res, 200, {
        ok: results.every((r) => r.ok !== false),
        results,
        project,
      });
    }

    // ── 出片 ──────────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/export/batch') {
      const body = await readBody(req);
      if (!body.project) return sendJson(res, 400, { error: '缺少 project' });
      const project = saveProject(body.project);
      project.lastExportAt = new Date().toISOString();
      saveProject(project);
      const r = await startBatchExport(normalizeProject(project), body.variants ?? []);
      return sendJson(res, 202, { batchId: r.batchId, count: r.count });
    }

    if (req.method === 'GET' && pathname === '/api/export/batch') {
      const id = url.searchParams.get('id');
      const batch = getBatch(id);
      if (!batch) return sendJson(res, 404, { error: '作业不存在' });
      return sendJson(res, 200, {
        id: batch.id,
        status: batch.status,
        paused: Boolean(batch.paused),
        startedAt: batch.startedAt ?? null,
        duration: batch.duration ?? null,
        fps: batch.fps ?? 30,
        eta: batchEta(batch),
        variants: batch.variants.map((v) => ({
          aspect: v.aspect,
          fit: v.fit,
          status: v.status,
          progress: v.progress ?? 0,
          t: v.t ?? 0,
          seconds: v.seconds ?? null,
          error: v.error,
          file: v.file ? `/api/export/download?file=${encodeURIComponent(basename(v.file))}` : null,
        })),
      });
    }

    // 多版本导出进度：SSE 推送，省掉客户端每 900ms 一次轮询
    if (req.method === 'GET' && pathname === '/api/export/batch/stream') {
      const id = url.searchParams.get('id') ?? '';
      const batch = getBatch(id);
      if (!batch) return sendJson(res, 404, { error: '作业不存在' });
      const snapshot = () => ({
        id: batch.id,
        status: batch.status,
        paused: Boolean(batch.paused),
        startedAt: batch.startedAt ?? null,
        duration: batch.duration ?? null,
        fps: batch.fps ?? 30,
        eta: batchEta(batch),
        variants: batch.variants.map((v) => ({
          aspect: v.aspect,
          fit: v.fit,
          status: v.status,
          progress: v.progress ?? 0,
          t: v.t ?? 0,
          seconds: v.seconds ?? null,
          error: v.error,
          file: v.file ? `/api/export/download?file=${encodeURIComponent(basename(v.file))}` : null,
        })),
      });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      let closed = false;
      let lastJson = '';
      const tick = () => {
        if (closed) return;
        const data = JSON.stringify(snapshot());
        if (data !== lastJson) {
          lastJson = data;
          res.write(`data: ${data}\n\n`);
        } else {
          res.write(': keep-alive\n\n');
        }
        const done = batch.variants.every((v) => v.status !== 'running' && v.status !== 'waiting');
        if (done && batch.status !== 'running') {
          res.write(`event: end\ndata: ${data}\n\n`);
          clearInterval(timer);
          closed = true;
          res.end();
        }
      };
      const timer = setInterval(tick, 600);
      req.on('close', () => { closed = true; clearInterval(timer); });
      tick();
      return;
    }

    if (req.method === 'GET' && pathname === '/api/export/download') {
      const name = url.searchParams.get('file') ?? '';
      if (!/^[\w\-.]+\.(mp4|png)$/.test(name)) return sendJson(res, 400, { error: '文件名不合法' });
      const full = join(EXPORT_ROOT, name);
      if (!existsSync(full)) return sendJson(res, 404, { error: '文件不存在' });
      res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'video/mp4' });
      return createReadStream(full).pipe(res);
    }

    if (req.method === 'POST' && pathname === '/api/export/start') {
      const body = await readBody(req);
      if (!body.project) return sendJson(res, 400, { error: '缺少 project' });
      const project = saveProject(body.project);
      project.lastExportAt = new Date().toISOString();
      saveProject(project);
      const out = join(EXPORT_ROOT, `${project.id}-${Date.now().toString(36)}.mp4`);
      const job = {
        id: `e-${Date.now().toString(36)}`, status: 'running', progress: 0, t: 0,
        output: out, error: null, projectId: project.id, name: project.name, createdAt: new Date().toISOString(),
      };
      exportJobs.set(job.id, job);
      saveJob('export', job);

      const codec = body.codec === 'auto' ? 'auto' : 'cpu';
      job.codec = codec;
      job.encoder = codec === 'auto' ? (detectEncoders().usable ? detectEncoders().name : 'libx264') : 'libx264';
      let lastSave = 0;
      const onProgress = (p, t) => {
        job.progress = p; job.t = t;
        if (Date.now() - lastSave > 2000) { lastSave = Date.now(); saveJob('export', job); }
      };
      const fail = (e) => { job.status = 'failed'; job.error = e.message; saveJob('export', job); };
      const finish = (r) => {
        job.status = r.ok ? 'done' : (r.cancelled ? 'cancelled' : 'failed');
        job.progress = r.ok ? 1 : job.progress;
        job.error = r.ok ? null : (r.error ?? '导出失败');
        job.file = r.ok ? r.output : null;
        saveJob('export', job);
      };

      runExport(project, out, onProgress, { codec, jobId: job.id })
        .then((r) => {
          // 硬件编码器跑挂了就退回 CPU 再来一次
          if (r.ok || codec !== 'auto') return finish(r);
          job.fallback = true;
          job.error = `硬件编码失败，已回退 CPU：${String(r.error ?? '').slice(0, 120)}`;
          saveJob('export', job);
          return runExport(project, out, onProgress, { codec: 'cpu', jobId: job.id }).then(finish);
        })
        .catch(fail);

      return sendJson(res, 202, { jobId: job.id });
    }

    if (req.method === 'POST' && pathname === '/api/export/batch/pause') {
      const body = await readBody(req);
      const id = body.id ?? body.batchId;
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      return sendJson(res, 200, { ok: pauseBatch(id, Boolean(body.paused)) });
    }

    if (req.method === 'POST' && pathname === '/api/export/batch/cancel') {
      const body = await readBody(req);
      const id = body.id ?? body.batchId;
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      return sendJson(res, 200, { ok: cancelBatch(id) });
    }

    if (req.method === 'POST' && pathname === '/api/export/reveal') {
      const body = await readBody(req);
      // 只要文件夹（多版本出片这种一次好几个文件）
      if (body.folder || body.all) {
        mkdirSync(EXPORT_ROOT, { recursive: true });
        try {
          spawn('explorer.exe', [EXPORT_ROOT], { detached: true, windowsHide: false }).unref();
        } catch (e) {
          return sendJson(res, 500, { error: e.message });
        }
        return sendJson(res, 200, { ok: true, path: EXPORT_ROOT });
      }
      const id = body.id ?? null;
      let full = null;
      if (id) {
        const job = exportJobs.get(id) ?? readJob('export', id);
        if (job?.file && existsSync(job.file)) full = job.file;
      }
      if (!full) {
        const name = String(body.file ?? '');
        if (/^[\w\-.]+\.(mp4|png)$/.test(name)) {
          const cand = join(EXPORT_ROOT, name);
          if (existsSync(cand)) full = cand;
        }
      }
      if (!full) return sendJson(res, 404, { error: '找不到这个文件' });
      if (body.quiet) return sendJson(res, 200, { ok: true, path: full });   // 只要路径，不弹资源管理器
      try {
        spawn('explorer.exe', ['/select,', full], { detached: true, windowsHide: false }).unref();
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
      return sendJson(res, 200, { ok: true, path: full });
    }

    if (req.method === 'POST' && pathname === '/api/export/cancel') {
      const body = await readBody(req);
      const id = body.id ?? body.jobId;
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      const job = exportJobs.get(id) ?? readJob('export', id);
      const killed = cancelExportRun(id);
      if (job && job.status === 'running') {
        job.status = 'cancelled';
        job.error = '已取消';
        saveJob('export', job);
      }
      return sendJson(res, 200, { ok: true, killed });
    }

    if (req.method === 'GET' && pathname === '/api/export/codec') {
      return sendJson(res, 200, detectEncoders());
    }

    if (req.method === 'GET' && pathname === '/api/export/history') {
      const jobs = listJobs('export').map((j) => ({
        id: j.id, status: j.status, name: j.name ?? '', projectId: j.projectId ?? '',
        createdAt: j.createdAt ?? j.savedAt, hasFile: Boolean(j.file && existsSync(j.file)),
        file: j.file && existsSync(j.file) ? `/api/export/download?file=${encodeURIComponent(basename(j.file))}` : null,
      }));
      return sendJson(res, 200, { jobs });
    }

    if (req.method === 'GET' && pathname === '/api/export/job') {
      const id = url.searchParams.get('id');
      const job = exportJobs.get(id) ?? readJob('export', id);
      if (!job) return sendJson(res, 404, { error: '作业不存在' });
      let duration = null;
      if (job.status === 'done' && job.file && existsSync(job.file)) {
        try {
          const info = await probeMedia(job.file);
          if (info?.ok && info.duration) duration = info.duration;
        } catch { /* 量不到就算了 */ }
      }
      return sendJson(res, 200, {
        status: job.status, progress: job.progress, t: job.t, error: job.error,
        file: job.file ? `/api/export/file?id=${job.id}` : null,
        // 本地绝对路径：界面用来「复制成片路径」
        path: job.file ?? null,
        // 成片实际时长（和工程时长对比用）
        duration,
      });
    }

    if (req.method === 'GET' && pathname === '/api/export/file') {
      const id = url.searchParams.get('id');
      const job = exportJobs.get(id) ?? readJob('export', id);
      if (!job?.file || !existsSync(job.file)) return sendJson(res, 404, { error: '没有成片' });
      return streamMedia(req, res, job.file);
    }

    // ── 助手 / 引擎 ───────────────────────────────
    if (req.method === 'GET' && pathname === '/api/state') {
      const settings = loadSettings();
      return sendJson(res, 200, {
        engine: await engineState(),
        providers: describeProviders().map((p) => ({
          ...p,
          vision: looksVisionCapable(settings.providers.find((x) => x.id === p.id) ?? p),
        })),
        defaultProvider: settings.defaultProvider,
        paths: P.ENV_INFO,
      });
    }

    if (req.method === 'POST' && pathname === '/api/brief') {
      const result = await callTool('adudir_brief', {});
      return sendJson(res, 200, { ok: result.ok, text: result.text, ms: result.ms });
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      const body = await readBody(req);
      const providerId = body.providerId ?? loadSettings().defaultProvider;
      const history = Array.isArray(body.messages) ? body.messages : [];
      if (!history.length) return sendJson(res, 400, { error: 'messages 不能为空' });
      const turn = await runTurn({ providerId, history, projectId: body.projectId ?? activeProjectId });
      return sendJson(res, 200, {
        text: turn.text,
        trace: turn.trace,
        changed: Boolean(turn.changed),
        projectId: turn.changed ? activeProjectId : undefined,
      });
    }

    if (req.method === 'GET' && pathname === '/api/lut/check') {
      const p = url.searchParams.get('path') ?? '';
      return sendJson(res, 200, checkLut(p));
    }

    if (req.method === 'GET' && pathname === '/api/lut/list') {
      const dir = url.searchParams.get('dir') ?? '';
      return sendJson(res, 200, { luts: listLuts(dir) });
    }

    if (req.method === 'GET' && pathname === '/api/lut/json') {
      const p = url.searchParams.get('path') ?? '';
      const r = checkLut(p);
      if (!r.ok) return sendJson(res, 400, { error: r.error });
      const parsed = parseCube(readFileSync(p, 'utf8'));
      if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
      if (parsed.size > 33) return sendJson(res, 400, { error: 'LUT 太大，预览只支持 ≤33 级' });
      return sendJson(res, 200, {
        size: parsed.size,
        domain: parsed.domain,
        data: Array.from(parsed.data, (v) => Math.round(v * 1000) / 1000),
      });
    }

    if (req.method === 'POST' && pathname === '/api/audio/meters') {
      const body = await readBody(req);
      const project = body.project ? normalizeProject(body.project) : (body.id ? loadProject(body.id) : null);
      if (!project) return sendJson(res, 400, { error: '缺少工程 id 或 project' });
      const r = await measureProject(project);
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && pathname === '/api/album/film') {
      const body = await readBody(req);
      const result = await albumFilm(body);
      if (!result.ok) return sendJson(res, 400, { error: result.error });
      const saved = saveProject(result.project);
      activeProjectId = saved.id;
      return sendJson(res, 200, { project: saved, summary: result.summary });
    }

    if (req.method === 'POST' && pathname === '/api/auto/film') {
      const body = await readBody(req);
      const result = await autoFilm(body);
      if (!result.ok) return sendJson(res, 400, { error: result.error });
      const saved = saveProject(result.project);
      activeProjectId = saved.id;
      return sendJson(res, 200, { project: saved, summary: result.summary });
    }

    if (req.method === 'GET' && pathname === '/api/audio/status') {
      const st = await audioStatus();
      return sendJson(res, 200, st);
    }

    if (req.method === 'GET' && pathname === '/api/presets') {
      return sendJson(res, 200, { presets: listPresets() });
    }

    if (req.method === 'POST' && pathname === '/api/presets') {
      const body = await readBody(req);
      const project = body.project ?? (body.id ? loadProject(body.id) : null);
      if (!project) return sendJson(res, 400, { error: '缺少 project 或 id' });
      const preset = body.preset ?? presetFromProject(project);
      const saved = savePreset(body.name, preset);
      return sendJson(res, 200, saved);
    }

    if (req.method === 'POST' && pathname === '/api/presets/apply') {
      const body = await readBody(req);
      const project = body.id ? loadProject(body.id) : null;
      if (!project) return sendJson(res, 400, { error: '缺少工程 id' });
      const preset = body.preset ?? getPreset(body.presetId)?.preset;
      if (!preset) return sendJson(res, 404, { error: '找不到这个预设' });
      const r = applyPreset(project, preset, {
        overwrite: Boolean(body.overwrite),
        addTransitions: Boolean(body.addTransitions),
      });
      if (!r.ok) return sendJson(res, 400, { error: r.reason });
      const saved = saveProject(normalizeProject(project));
      return sendJson(res, 200, { message: r.message, project: saved });
    }

    if (req.method === 'DELETE' && pathname === '/api/presets') {
      const id = url.searchParams.get('id');
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      return sendJson(res, 200, { ok: deletePreset(id) });
    }

    if (req.method === 'POST' && pathname === '/api/preview/frame') {
      const body = await readBody(req);
      const project = body.project ?? (body.id ? loadProject(body.id) : null);
      if (!project) return sendJson(res, 400, { error: '缺少 project 或 id' });
      const r = await renderFrame(project, body.t ?? 0);
      if (!r.ok) return sendJson(res, 500, { error: r.error });
      return sendJson(res, 200, { t: r.t, file: r.file, url: '/api/export/download?file=' + encodeURIComponent(basename(r.file)) });
    }

    if (req.method === 'POST' && pathname === '/api/projects/locate') {
      const body = await readBody(req);
      const id = String(body.id ?? '');
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      let full;
      try { full = projectPath(id); } catch (e) { return sendJson(res, 400, { error: e.message }); }
      if (!existsSync(full)) return sendJson(res, 404, { error: '工程文件不见了' });
      if (body.reveal) {
        try { spawn('explorer.exe', ['/select,', full], { detached: true, stdio: 'ignore' }).unref(); } catch { /* 打开失败就算了 */ }
      }
      return sendJson(res, 200, { path: full, name: basename(full) });
    }

    if (req.method === 'GET' && pathname === '/api/projects/thumb') {
      const id = url.searchParams.get('id') ?? '';
      if (!id) return sendJson(res, 400, { error: '缺少 id' });
      const r = await projectThumb(id);
      if (!r.ok) return sendJson(res, 404, { error: r.error });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(r.buf);
    }

    if (req.method === 'GET' && pathname === '/api/workspace') {
      return sendJson(res, 200, { activeProjectId });
    }

    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readBody(req);
      const current = loadSettings();
      const patch = { ...body };
      if (body.providerPatches && typeof body.providerPatches === 'object') {
        delete patch.providerPatches;
        const known = new Set(current.providers.map((p) => p.id));
      // 新增供应商时 patch.providers 还是 undefined，先铺平再 push
      if (!Array.isArray(patch.providers)) patch.providers = [...current.providers];
        patch.providers = current.providers.map((p) => {
          const incoming = body.providerPatches[p.id];
          return incoming ? { ...p, ...incoming } : p;
        });
        // 新增供应商：不在原列表里的追加
        for (const [id, incoming] of Object.entries(body.providerPatches)) {
          if (!known.has(id) && incoming && typeof incoming === 'object') {
            patch.providers.push({ ...incoming, id });
          }
        }
      }
      saveSettings(patch);
      return sendJson(res, 200, { providers: describeProviders(), defaultProvider: loadSettings().defaultProvider });
    }

    // 设置页的「测试连接」：真发一句最小的话，上游回什么就报什么，不许假装成功
    if (req.method === 'POST' && pathname === '/api/providers/test') {
      const body = await readBody(req);
      const providerId = body.providerId ?? loadSettings().defaultProvider;
      const started = Date.now();
      try {
        const reply = await chat(providerId, [{ role: 'user', content: '回复两个字：可用' }], []);
        return sendJson(res, 200, {
          ok: true,
          ms: Date.now() - started,
          text: String(reply.text ?? '').slice(0, 200),
          model: reply.rawMessage?.model ?? null,
        });
      } catch (e) {
        return sendJson(res, 200, { ok: false, ms: Date.now() - started, error: e.message });
      }
    }

    // ── 参考片分析 ────────────────────────────────
    if (req.method === 'POST' && pathname === '/api/reference/analyze') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      if (!requireFile(res, body.path)) return;
      try {
        const result = await analyze(body.path, { at: body.at ?? [2, 5, 8] });
        lastAnalysis = { path: body.path, at: Date.now(), result };
        return sendJson(res, 200, { result, brief: toBrief(result) });
      } catch (e) {
        return sendJson(res, 400, { error: `读不出这条片子：${e.message}` });
      }
    }

    if (req.method === 'POST' && pathname === '/api/reference/scaffold') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      if (!requireFile(res, body.path)) return;
      const cached = lastAnalysis && lastAnalysis.path === body.path && Date.now() - lastAnalysis.at < 5 * 60_000;
      const result = cached ? lastAnalysis.result : await analyze(body.path, {});
      if (!cached) lastAnalysis = { path: body.path, at: Date.now(), result };

      // 台词：显式传入 > 缓存 > 现识别
      let cues = Array.isArray(body.cues) ? body.cues : (lastAnalysis?.cues ?? []);
      let asrError = null;
      if (!cues.length && body.asr) {
        try {
          const t = await transcribe(body.path, { model: body.model ?? 'base', language: 'zh' });
          cues = t.cues ?? [];
        } catch (e) {
          asrError = e.message;
        }
        if (lastAnalysis?.path === body.path) lastAnalysis.cues = cues;
      }

      const made = scaffoldProject(body.path, result, { name: body.name, root: body.root, cues });
      return sendJson(res, 200, { ...made, brief: toBrief(result), asrError });
    }

    // 参考片 + AI：把体检数据和台词交给模型，产出一份「复刻方案」
    if (req.method === 'POST' && pathname === '/api/reference/plan') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      if (!requireFile(res, body.path)) return;

      const cached = lastAnalysis && lastAnalysis.path === body.path && Date.now() - lastAnalysis.at < 5 * 60_000;
      const result = cached ? lastAnalysis.result : await analyze(body.path, {});
      if (!cached) lastAnalysis = { path: body.path, at: Date.now(), result };

      let cues = Array.isArray(body.cues) ? body.cues : (lastAnalysis?.cues ?? []);
      let asrError = null;
      if (!cues.length && body.asr) {
        try {
          const t = await transcribe(body.path, { model: body.model ?? 'base', language: 'zh' });
          cues = t.cues ?? [];
        } catch (e) {
          asrError = e.message;
        }
        if (lastAnalysis?.path === body.path) lastAnalysis.cues = cues;
      }

      const providerId = body.providerId ?? loadSettings().defaultProvider;
      const shots = shotsFromAnalysis(result);

      // 第 ④ 层：抽关键帧交给视觉模型看画面（失败不影响纯文本方案）
      let frames = [];
      let visionError = null;
      let visionProviderId = null;
      if (body.vision) {
        const list = loadSettings().providers ?? [];
        // 显式指定 > 能看图的供应商；绝不把图塞给不支持图片的默认文本模型
        // （以前默认发回默认助手，anthropic 协议把图片数组变成 "[object Object]"，用户只看到一句看不懂的报错）
        const picked = body.visionProviderId
          ? list.find((p) => p.id === body.visionProviderId)
          : list.find((p) => looksVisionCapable(p));
        if (!picked) {
          visionError = '没有能看画面的模型：在设置里选一个支持图片的供应商（例如 Kimi），或先关掉「看画面」';
        } else {
          visionProviderId = picked.id;
          const seen = await analyzeFrames(picked.id, { path: body.path, shots, max: body.visionMax ?? 12 });
          frames = seen.descriptions;
          visionError = seen.error;
        }
      }

      try {
        const { plan, digest } = await planWithAI(providerId, {
          analysis: result, cues, target: body.target, path: body.path, frames,
        });
        return sendJson(res, 200, {
          plan, digest, brief: toBrief(result), cues, asrError,
          shots,
          frames,
          visionError,
          providerId,
          visionProviderId,
        });
      } catch (e) {
        return sendJson(res, 502, {
          error: e.message, brief: toBrief(result), cues, asrError,
          shots, frames, visionError, providerId, visionProviderId,
        });
      }
    }

    // 参考片 → 时间线工程：按镜头切点把源片铺到轨道上，出来直接能剪
    if (req.method === 'POST' && pathname === '/api/reference/timeline') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      if (!requireFile(res, body.path)) return;
      const info = await probeMedia(body.path);
      if (!info.ok) return sendJson(res, 400, { error: info.error ?? '读不出媒体信息' });
      const duration = Number(info.duration) || 0;
      if (!duration) return sendJson(res, 400, { error: '这条素材没有时长' });

      let cuts = [];
      try {
        const det = await detectShots(body.path, {
          threshold: body.threshold ?? 30, minShot: 0.6, duration,
        });
        if (det.ok && det.shots?.length) {
          cuts = planCuts(det.shots, { maxClip: body.maxClip ?? 8, minClip: 0.5 });
        }
      } catch { /* 切不出来就整条铺进去 */ }
      if (!cuts.length) cuts = [{ start: 0, end: duration }];

      const project = emptyProject(String(body.name || '参考片 · 剪同款'));
      project.width = info.width || 1920;
      project.height = info.height || 1080;
      const track = project.tracks.find((t) => t.id === 't-v1');
      let at = 0;
      track.clips = cuts.map((c, i) => {
        const len = Math.max(0.1, c.end - c.start);
        const clip = {
          id: `v${i + 1}`,
          kind: 'video',
          src: body.path,
          in: Math.round(c.start * 1000) / 1000,
          start: Math.round(at * 1000) / 1000,
          duration: Math.round(len * 1000) / 1000,
          label: String(i + 1),
        };
        at += len;
        return clip;
      });
      project.duration = Math.max(1, Math.ceil(at));
      const saved = saveProject(project);
      return sendJson(res, 200, {
        id: saved.id,
        clips: saved.tracks.find((t) => t.id === 't-v1')?.clips.length ?? 0,
        duration: saved.duration,
        width: saved.width,
        height: saved.height,
      });
    }

    if (req.method === 'POST' && pathname === '/api/reference/region') {
      const body = await readBody(req);
      if (!body.path || !body.roi) return sendJson(res, 400, { error: '缺少 path 或 roi' });
      const result = await regionChange(body.path, body.roi, body.options ?? {});
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/reference/ink') {
      const body = await readBody(req);
      if (!body.path || !body.roi || body.at === undefined) return sendJson(res, 400, { error: '缺少 path / roi / at' });
      const result = await inkBox(body.path, body.at, body.roi, body.threshold ?? 140);
      return sendJson(res, 200, result);
    }

    // 导出前体检：素材丢没丢、片长够不够、同轨有没有硬叠、字幕是不是超大
    if (req.method === 'POST' && pathname === '/api/projects/check') {
      const body = await readBody(req);
      const p = normalizeProject(body.project ?? {});
      const tracks = Array.isArray(p.tracks) ? p.tracks : [];
      const clips = tracks.flatMap((t) => t.clips.map((c) => ({ track: t, clip: c })));
      const errors = [];
      const warnings = [];
      const hints = [];

      if (!clips.length) errors.push({ level: 'error', msg: '工程里还没有任何片段，导出来是黑屏' });

      for (const { track, clip } of clips) {
        if (clip.kind === 'text' || !clip.src) continue;
        if (!existsSync(clip.src)) {
          errors.push({ level: 'error', msg: `找不到素材：${clip.label || String(clip.src).split(/[\\/]/).pop()}`, trackId: track.id, clipId: clip.id });
        }
      }

      const end = Math.max(0, ...clips.map(({ clip }) => clip.start + clip.duration));
      const firstStart = Math.min(...clips.map(({ clip }) => clip.start), Infinity);
      if (clips.length && firstStart > 0.5) {
        hints.push({ level: 'hint', msg: `片头有 ${firstStart.toFixed(2)}s 空白` });
      }
      if (clips.length && p.duration - end > 3) {
        hints.push({ level: 'hint', msg: `片尾有 ${(p.duration - end).toFixed(1)}s 空白（导出会保留）` });
      }

      for (const { track, clip } of clips) {
        if (clip.start < -0.001) {
          errors.push({ level: 'error', msg: `「${clip.label ?? '片段'}」起点是负数（${clip.start}s）`, trackId: track.id, clipId: clip.id });
        }
      }

      for (const track of tracks) {
        const sorted = [...track.clips].sort((a, b) => a.start - b.start);
        for (let i = 1; i < sorted.length; i += 1) {
          const prev = sorted[i - 1];
          const cur = sorted[i];
          const gap = cur.start - (prev.start + prev.duration);
          if (gap < -0.02 && !cur.transitionIn) {
            warnings.push({
              level: 'warn',
              msg: `「${track.name}」上两段直接叠了 ${Math.abs(gap).toFixed(2)}s 却没有转场`,
              trackId: track.id,
              clipId: cur.id,
            });
            break;
          }
        }
      }

      const empty = tracks.filter((t) => !t.clips.length);
      if (empty.length) hints.push({ level: 'hint', msg: `有 ${empty.length} 条空轨：${empty.map((t) => t.name).join('、')}` });

      const hasSound = clips.some(({ clip }) => !clip.muted && clip.kind !== 'text' && Number(clip.volume ?? 1) > 0);
      if (clips.length && !hasSound) hints.push({ level: 'hint', msg: '整条片子没有可听的声音' });

      const bigCaption = clips.find(({ clip }) => clip.kind === 'text' && Number(clip.size ?? 64) > Math.round(p.height * 0.12));
      if (bigCaption) {
        hints.push({
          level: 'hint',
          msg: `字幕字号 ${bigCaption.clip.size}px 偏大（${p.height}p 建议不超过 ${Math.round(p.height * 0.12)}px）`,
          trackId: bigCaption.track.id,
          clipId: bigCaption.clip.id,
        });
      }

      const locked = tracks.filter((t) => t.locked);
      if (locked.length) hints.push({ level: 'hint', msg: `${locked.length} 条轨道锁定中（只是锁编辑，不影响导出）` });

      return sendJson(res, 200, { ok: true, errors, warnings, hints, duration: p.duration, clips: clips.length, tracks: tracks.length });
    }

    // ── 模板工坊 ──────────────────────────────────
    if (req.method === 'GET' && pathname === '/api/templates') {
      return sendJson(res, 200, { packages: listPackages() });
    }

    if (req.method === 'POST' && pathname === '/api/template/upload') {
      const name = (url.searchParams.get('name') ?? 'template.motion').replace(/[^\w.-]/g, '_');
      const buf = await readRaw(req);
      if (!buf.length) return sendJson(res, 400, { error: '空文件' });
      const dir = P.TEMPLATES_DIR;
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${Date.now().toString(36)}-${name}`);
      writeFileSync(file, buf);
      return sendJson(res, 200, { ok: true, path: file });
    }

    if (req.method === 'POST' && pathname === '/api/template/open') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, { error: '缺少 path' });
      const view = await openPackage(body.path);
      return sendJson(res, 200, view);
    }

    const tplMatch = pathname.match(/^\/api\/template\/([a-f0-9]{12})(\/.*)?$/);
    if (tplMatch) {
      const session = getSession(tplMatch[1]);
      if (!session) return sendJson(res, 404, { error: '会话不存在，请重新打开包' });
      const action = tplMatch[2] ?? '';

      if (req.method === 'GET' && action === '') return sendJson(res, 200, publicView(session));

      if (req.method === 'POST' && action === '/params') {
        const body = await readBody(req);
        if (!body.params) return sendJson(res, 400, { error: '缺少 params' });
        saveParams(session, body.params);
        return sendJson(res, 200, { ok: true, message: '参数已保存' });
      }

      if (req.method === 'POST' && action === '/photo') {
        const buf = await readRaw(req);
        if (!buf.length) return sendJson(res, 400, { error: '空文件' });
        const name = url.searchParams.get('name') ?? 'photo.jpg';
        const saved = savePhoto(session, name, buf);
        return sendJson(res, 200, saved);
      }

      // 起一步（异步）：立刻返回 jobId，进度另查
      if (req.method === 'POST' && action === '/step') {
        const body = await readBody(req);
        try {
          const job = startJob(session, body.step);
          return sendJson(res, 202, { jobId: job.id, step: job.step, snapshot: jobSnapshot(job) });
        } catch (e) {
          return sendJson(res, 409, { error: e.message });
        }
      }

      if (req.method === 'GET' && action.startsWith('/job/')) {
        const job = jobs.get(action.slice('/job/'.length));
        if (!job) return sendJson(res, 404, { error: '作业不存在（服务重启过？）' });
        return sendJson(res, 200, jobSnapshot(job));
      }

      // 刷新页面后能找回正在跑/刚跑完的作业
      if (req.method === 'GET' && action === '/jobs') {
        const list = [...jobs.values()]
          .filter((j) => j.sessionId === session.id)
          .slice(-5)
          .map(jobSnapshot);
        return sendJson(res, 200, { jobs: list });
      }

      if (req.method === 'GET' && action === '/asset') {
        const file = sessionAsset(session, url.searchParams.get('path') ?? '');
        if (!file) return sendJson(res, 400, { error: '非法路径' });
        if (await serveFile(res, file)) return;
        return sendJson(res, 404, { error: '没有这个文件' });
      }

      if (req.method === 'GET' && action === '/video') {
        const inst = session.instance?.instanceDirectory;
        const file = inst ? join(inst, 'video.mp4') : null;
        if (file && existsSync(file) && (await serveFile(res, file, `${session.name}.mp4`))) return;
        return sendJson(res, 404, { error: '还没有成片' });
      }

      if (req.method === 'DELETE' && action === '') {
        dropSession(session.id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === 'GET') return serveStatic(res, pathname);

    res.writeHead(405).end('method not allowed');
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`adu-studio 已启动: http://${HOST}:${PORT}`);
});




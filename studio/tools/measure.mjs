#!/usr/bin/env node
/**
 * measure — 参考片测量工具链
 *
 * 规程见 docs/M4-reference-to-template.md。所有测量都接受 --roi，输出 JSON。
 *
 *   node tools/measure.mjs probe   <video>
 *   node tools/measure.mjs cuts    <video> [--thresholds 0.1,0.15,0.25] [--diff-fps 30] [--min-mae 6]
 *   node tools/measure.mjs events  <video> --roi x,y,w,h [--fps 30] [--from a --to b] [--min-mae 8]
 *   node tools/measure.mjs sharp   <video> [--at 1,2,3] [--roi x,y,w,h]
 *   node tools/measure.mjs ink     <video> --at t --roi x,y,w,h [--threshold 140]
 *   node tools/measure.mjs diff    <video> --a t1 --b t2 [--roi x,y,w,h] --out file.png
 *   node tools/measure.mjs frames  <video> --at t1,t2,t3 [--roi x,y,w,h] --out dir
 *   node tools/measure.mjs compare <source> <render> --at t1,t2 --out dir [--width 420]
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 二进制路径不要写死：以前写死了带中文的安装路径，spawn 会报 Illegal byte sequence
import { FFMPEG as DEFAULT_FFMPEG, FFPROBE as DEFAULT_FFPROBE } from '../lib/paths.mjs';
const FFMPEG = process.env.FFMPEG ?? DEFAULT_FFMPEG;
const FFPROBE = process.env.FFPROBE ?? DEFAULT_FFPROBE;

/* ── 进程 ─────────────────────────────── */
function run(cmd, args, { collect = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => { if (collect) out.push(d); });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(out),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

/* ── 参数 ─────────────────────────────── */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i += 1; } else { out[key] = true; }
    } else out._.push(a);
  }
  return out;
}

const parseRoi = (s) => (s ? s.split(',').map(Number) : null);
const parseList = (s) => (typeof s === 'string' ? s.split(',').map(Number) : []);

/* ── 基础能力 ─────────────────────────── */
export async function probe(file) {
  const r = await run(FFPROBE, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ]);
  if (r.code !== 0) throw new Error(`ffprobe 失败：${r.stderr.slice(-400)}`);
  const j = JSON.parse(r.stdout.toString('utf8'));
  const v = (j.streams ?? []).find((s) => s.codec_type === 'video') ?? {};
  const a = (j.streams ?? []).find((s) => s.codec_type === 'audio') ?? null;
  const [num, den] = String(v.r_frame_rate ?? '0/1').split('/').map(Number);
  return {
    file,
    duration: Number(j.format?.duration ?? 0),
    videoDuration: Number(v.duration ?? 0) || null,
    width: v.width ?? null,
    height: v.height ?? null,
    fps: den ? num / den : null,
    fpsRaw: v.r_frame_rate ?? null,
    codec: v.codec_name ?? null,
    frames: v.nb_frames ? Number(v.nb_frames) : null,
    audio: a ? { codec: a.codec_name, sampleRate: Number(a.sample_rate), channels: a.channels } : null,
  };
}

/** 解出连续灰度帧（可缩放、可裁 ROI），返回 {w,h,frames:Buffer[]} */
async function grayFrames(file, { fps = null, roi = null, width = null, from = null, to = null, maxFrames = 4000 } = {}) {
  const filters = [];
  if (fps) filters.push(`fps=${fps}`);
  if (width) filters.push(`scale=${width}:-2`);
  if (roi) filters.push(`crop=${roi[2]}:${roi[3]}:${roi[0]}:${roi[1]}`);

  const args = ['-v', 'error'];
  if (from !== null) { args.push('-ss', String(from)); }
  args.push('-i', file);
  if (to !== null) { args.push('-t', String(Math.max(0.05, to - (from ?? 0)))); }
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-f', 'rawvideo', '-pix_fmt', 'gray', '-');

  const r = await run(FFMPEG, args);
  if (r.code !== 0) throw new Error(`解码失败：${r.stderr.slice(-400)}`);

  // 尺寸：缩放后由 -2 决定高度，用 ffprobe 推算
  let w;
  let h;
  if (roi && !width) { w = roi[2]; h = roi[3]; }
  else if (roi && width) { w = width; h = Math.round(roi[3] * width / roi[2]); }
  else {
    const p = await probe(file);
    w = width ?? p.width;
    h = Math.round((p.height * w) / p.width);
  }

  const size = w * h;
  const total = Math.floor(r.stdout.length / size);
  const n = Math.min(total, maxFrames);
  const frames = [];
  for (let i = 0; i < n; i += 1) frames.push(r.stdout.subarray(i * size, (i + 1) * size));
  return { w, h, frames, size, truncated: total > n };
}

const mae = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i += 3) s += Math.abs(a[i] - b[i]);
  return s / Math.ceil(a.length / 3);
};

/* ── 切点 ─────────────────────────────── */
export async function cuts(file, { thresholds = [0.1, 0.15, 0.25], diffFps = 30, minMae = 6 } = {}) {
  const perThreshold = {};
  for (const t of thresholds) {
    const r = await run(FFMPEG, [
      '-v', 'error', '-i', file,
      '-filter:v', `select='gt(scene,${t})',showinfo`,
      '-f', 'null', '-',
    ]);
    const times = [...r.stderr.matchAll(/pts_time:\s*([\d.]+)/g)].map((m) => Number(m[1]));
    perThreshold[t] = times;
  }

  // scene 检测对"每帧一切"的片子会失灵，补一条逐帧差分
  const { frames } = await grayFrames(file, { fps: diffFps, width: 96 });
  const series = [];
  for (let i = 1; i < frames.length; i += 1) {
    series.push({ t: +(i / diffFps).toFixed(3), mae: +mae(frames[i - 1], frames[i]).toFixed(2) });
  }
  const diffs = series.map((s) => s.mae);
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  const changes = series.filter((s) => s.mae >= Math.max(minMae, median * 1.8));

  // 判读：三种形态必须分开，否则会像我第一次那样把"每帧换图"读成"无变化"
  let verdict;
  if (Object.values(perThreshold).some((v) => v.length > 0)) {
    verdict = 'scene-cuts';
  } else if (median >= 3 && p95 <= median * 2.2) {
    verdict = 'every-frame-change';   // 每帧内容都在换，scene 检测抓不到
  } else if (p95 >= median * 3) {
    verdict = 'sparse-hard-cuts';     // 有尖峰，是离散硬切
  } else {
    verdict = 'near-static';
  }

  return {
    verdict,
    scene: perThreshold,
    sceneCutCount: Object.fromEntries(Object.entries(perThreshold).map(([k, v]) => [k, v.length])),
    frameDiff: {
      fps: diffFps,
      samples: series.length,
      medianMae: +median.toFixed(2),
      p95Mae: +p95.toFixed(2),
      maxMae: +max.toFixed(2),
      changedSamples: changes.length,
      estimatedCutsPerSecond: +(changes.length / (series.length / diffFps)).toFixed(2),
      firstChanges: changes.slice(0, 12),
    },
  };
}

/* ── 区域变化 ─────────────────────────── */
export async function events(file, { roi, fps = 30, from = null, to = null, minMae = 8 }) {
  const { w, h, frames } = await grayFrames(file, { fps, roi, from, to });
  const series = [];
  for (let i = 1; i < frames.length; i += 1) {
    series.push({ t: +(((from ?? 0) + i / fps)).toFixed(3), mae: +mae(frames[i - 1], frames[i]).toFixed(2) });
  }
  const values = series.map((s) => s.mae);
  const avg = values.reduce((a, b) => a + b, 0) / (values.length || 1);
  const changed = series.filter((s) => s.mae >= minMae);
  return {
    roi: roi ?? [0, 0, w, h],
    size: [w, h],
    fps,
    samples: series.length,
    meanMae: +avg.toFixed(2),
    changedSamples: changed.length,
    changedRatio: +(changed.length / (series.length || 1)).toFixed(3),
    peaks: [...series].sort((a, b) => b.mae - a.mae).slice(0, 8),
    series: series.map((s) => s.mae),
  };
}

/* ── 逐行锐度 ─────────────────────────── */
export async function sharp(file, { at = [], roi = null }) {
  const results = [];
  for (const t of at) {
    const { w, h, frames } = await grayFrames(file, { roi, from: t, to: t + 0.04 });
    if (!frames.length) { results.push({ at: t, error: '没有解出帧' }); continue; }
    const f = frames[0];
    const rows = [];
    for (let y = 0; y < h; y += 1) {
      let s = 0;
      for (let x = 1; x < w - 1; x += 1) s += Math.abs(f[y * w + x + 1] - f[y * w + x - 1]);
      rows.push(s / (w - 2));
    }
    const order = rows.map((v, y) => ({ y, v })).sort((a, b) => b.v - a.v);
    const peak = order[0];
    const top = order.slice(0, Math.max(4, Math.round(h * 0.06))).map((r) => r.y).sort((a, b) => a - b);
    results.push({
      at: t,
      peakRow: peak.y,
      peakValue: +peak.v.toFixed(2),
      sharpBand: [top[0], top[top.length - 1]],
      bandFraction: [+(top[0] / h).toFixed(3), +(top[top.length - 1] / h).toFixed(3)],
    });
  }
  return results;
}

/* ── 墨迹范围（量字号） ───────────────── */
export async function ink(file, { at, roi, threshold = 140, profile = false }) {
  const { w, h, frames } = await grayFrames(file, { roi, from: at, to: at + 0.04 });
  if (!frames.length) throw new Error('没有解出帧');
  const f = frames[0];
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1; let count = 0;
  const rowCounts = new Array(h).fill(0);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (f[y * w + x] >= threshold) {
        count += 1;
        rowCounts[y] += 1;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { at, roi, found: false, threshold };

  const base = {
    at, roi, threshold, found: true,
    box: [x0, y0, x1 - x0 + 1, y1 - y0 + 1],
    inkWidth: x1 - x0 + 1,
    inkHeight: y1 - y0 + 1,
    coverage: +(count / (w * h)).toFixed(4),
  };

  if (!profile) return base;

  // 逐行墨迹峰值 → 行距（相邻峰的中位间距）
  const peak = Math.max(...rowCounts);
  const on = rowCounts.map((c) => c > peak * 0.25);
  const bands = [];
  for (let y = 0; y < h; y += 1) {
    if (on[y] && !on[y - 1]) {
      let end = y;
      while (end + 1 < h && on[end + 1]) end += 1;
      bands.push([y + (roi?.[1] ?? 0), end + (roi?.[1] ?? 0)]);
    }
  }
  const pitches = [];
  for (let i = 1; i < bands.length; i += 1) pitches.push(bands[i][0] - bands[i - 1][0]);
  pitches.sort((a, b) => a - b);
  return {
    ...base,
    lineBands: bands,
    linePitch: pitches.length ? pitches[Math.floor(pitches.length / 2)] : null,
  };
}

/* ── 差异图 ───────────────────────────── */
export async function diff(file, { a, b, roi, out, gain = 6 }) {
  const crop = roi ? `,crop=${roi[2]}:${roi[3]}:${roi[0]}:${roi[1]}` : '';
  mkdirSync(join(out, '..'), { recursive: true });
  const r = await run(FFMPEG, [
    '-y', '-v', 'error',
    '-ss', String(a), '-i', file,
    '-ss', String(b), '-i', file,
    '-filter_complex',
    `[0:v]format=gray${crop}[x];[1:v]format=gray${crop}[y];[x][y]blend=all_mode=difference,eq=contrast=${gain}:brightness=0.05`,
    '-frames:v', '1',
    out,
  ]);
  if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  return { out, a, b, roi };
}

/* ── 抽帧 ─────────────────────────────── */
export async function frames(file, { at, roi, out }) {
  mkdirSync(out, { recursive: true });
  const written = [];
  for (const t of at) {
    const p = join(out, `t${t}.png`);
    const crop = roi ? `crop=${roi[2]}:${roi[3]}:${roi[0]}:${roi[1]},` : '';
    const r = await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1',
      '-vf', `${crop}scale=iw:ih`, p]);
    if (r.code === 0) written.push(p);
  }
  return { written };
}

/* ── 并排比对 ─────────────────────────── */
export async function compare(source, render, { at, out, width = 420 }) {
  mkdirSync(out, { recursive: true });
  const results = [];
  for (const t of at) {
    const a = join(out, `ref-${t}.png`);
    const b = join(out, `mine-${t}.png`);
    const c = join(out, `cmp-${t}.png`);
    await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(t), '-i', source, '-frames:v', '1',
      '-vf', `scale=${width}:-2`, a]);
    await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(t), '-i', render, '-frames:v', '1',
      '-vf', `scale=${width}:-2`, b]);
    await run(FFMPEG, ['-y', '-v', 'error', '-i', a, '-i', b, '-filter_complex', 'hstack', c]);
    results.push({ at: t, cmp: c });
  }
  return results;
}

/* ── CLI ──────────────────────────────── */
const cmds = { probe, cuts, events, sharp, ink, diff, frames, compare };

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || !cmds[cmd]) {
    console.log('用法: measure <probe|cuts|events|sharp|ink|diff|frames|compare> ...');
    process.exit(2);
  }
  const args = parseArgs(rest);
  const file = args._[0];
  const opts = {
    roi: parseRoi(args.roi),
    at: parseList(args.at),
    thresholds: args.thresholds ? String(args.thresholds).split(',').map(Number) : undefined,
    from: args.from !== undefined ? Number(args.from) : null,
    to: args.to !== undefined ? Number(args.to) : null,
    fps: args.fps !== undefined ? Number(args.fps) : undefined,
    out: args.out,
    width: args.width !== undefined ? Number(args.width) : undefined,
    threshold: args.threshold !== undefined ? Number(args.threshold) : undefined,
    a: args.a !== undefined ? Number(args.a) : undefined,
    b: args.b !== undefined ? Number(args.b) : undefined,
    minMae: args['min-mae'] !== undefined ? Number(args['min-mae']) : undefined,
    profile: args.profile === true ? true : undefined,
  };
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];

  try {
    const result = cmd === 'compare'
      ? await compare(file, args._[1], opts)
      : await cmds[cmd](file, opts);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ error: e.message }));
    process.exit(1);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();

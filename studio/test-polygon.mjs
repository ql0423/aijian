// 手画多边形蒙版：模型、出片像素、上传接口
import { normalizeProject } from './lib/project.mjs';
import { buildExportArgs, runExport, FFMPEG } from './lib/export.mjs';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const W = 'E:\\ai剪辑\\studio\\.work';
const RED = `${W}\\poly-red.mp4`;
const MASK = `${W}\\poly-mask.png`;
mkdirSync(W, { recursive: true });
if (!existsSync(RED)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=2:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', RED]);
// 用「X+Y < 768」的对角区域当遮罩：左上可见，右下被切掉
if (!existsSync(MASK)) {
  spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=1',
    '-vf', "format=gray,geq=lum='if(lt(X+Y,768),255,0)'", '-frames:v', '1', MASK]);
}

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, extra); }
};

const project = (mask) => normalizeProject({
  schema: 'adu-timeline/1', id: 'p-poly', name: '多边形蒙版', width: 640, height: 360, fps: 30, duration: 2, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'v', kind: 'video', src: RED, start: 0, duration: 2, mask }] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
});

console.log('=== 归一化 ===');
{
  const m = project({ type: 'polygon', points: [[0.1, 0.1], [0.9, 0.1], [0.5, 0.9]], feather: 0.1, file: MASK }).tracks[1].clips[0].mask;
  check('多边形保留', m?.type === 'polygon' && m.points.length === 3, JSON.stringify(m).slice(0, 120));
  check('遮罩文件保留', m.file === MASK, m.file);
  const clamped = project({ type: 'polygon', points: [[-1, -1], [5, 0.5], [0.5, 9]] }).tracks[1].clips[0].mask;
  check('坐标夹到 0–1', clamped.points.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1), JSON.stringify(clamped.points));
  check('少于 3 点不成立', !project({ type: 'polygon', points: [[0.1, 0.1], [0.2, 0.2]] }).tracks[1].clips[0].mask);
  const many = project({ type: 'polygon', points: Array.from({ length: 90 }, (_, i) => [i / 90, 0.5]) }).tracks[1].clips[0].mask;
  check('点数上限 60', many.points.length === 60, String(many.points.length));
}

console.log('=== 出片链 ===');
{
  const p = project({ type: 'polygon', points: [[0.1, 0.1], [0.9, 0.1], [0.5, 0.9]], feather: 0.1, file: MASK });
  const args = buildExportArgs(p, 'x.mp4', W, new Set(), new Map([['v', MASK]])).args;
  const g = args[args.indexOf('-filter_complex') + 1];
  check('用 alphamerge', g.includes('alphamerge'), '');
  check('遮罩作为输入', args.some((a) => String(a).includes('poly-mask.png')), '');
}

console.log('=== 真出片：多边形真的抠出来了 ===');
{
  const p = project({ type: 'polygon', points: [[0.1, 0.1], [0.9, 0.1], [0.5, 0.9]], feather: 0.1, file: MASK });
  const out = `${W}\\poly-out.mp4`;
  const r = await runExport(p, out, () => {});
  check('出片成功', r.ok === true, r.error);
  const px = (x, y) => {
    const raw = `${W}\\poly.raw`;
    spawnSync(FFMPEG, ['-y', '-v', 'error', '-ss', '0.5', '-i', out, '-frames:v', '1',
      '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const b = readFileSync(raw);
    return [b[0], b[1], b[2]];
  };
  const inside = px(40, 40);
  const outside = px(600, 320);
  check('左上（遮罩内）是红的', inside[0] > 180 && inside[2] < 60, inside.join(','));
  check('右下（遮罩外）是黑的', outside[0] < 60 && outside[1] < 60 && outside[2] < 60, outside.join(','));
}

console.log('=== 上传接口 ===');
{
  const base = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
  let up = false;
  try { await fetch(base + '/api/state'); up = true; } catch { /* 没服务 */ }
  if (!up) {
    console.log('  （服务没在跑，跳过接口测试）');
  } else {
    const png = readFileSync(MASK);
    const r = await fetch(base + '/api/mask/png', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
    const data = await r.json();
    check('上传成功', r.status === 200 && Boolean(data.path), JSON.stringify(data).slice(0, 100));
    check('文件真的写出来了', data.path && existsSync(data.path), data.path);
    const empty = await fetch(base + '/api/mask/png', { method: 'POST', body: Buffer.alloc(0) });
    check('空文件被拒', empty.status === 400, String(empty.status));
  }
}

console.log(`\n多边形蒙版通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

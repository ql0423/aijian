// 手画多边形蒙版的交互测试（真鼠标点击 + Enter 完成）
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const W = 'E:\\ai剪辑\\studio\\.work\\polyui';
const SRC = `${W}\\poly-ui.mp4`;
const FFMPEG = 'E:\\ai剪辑\\ADu Director\\resources\\resources\\motion-toolchain\\win32-x64\\ffmpeg\\bin\\ffmpeg.exe';
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';

mkdirSync(W, { recursive: true });
if (!existsSync(SRC)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=2:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', SRC]);
try { await fetch(BASE + '/api/state'); } catch { console.log('跳过：服务没在跑'); process.exit(0); }

const project = {
  schema: 'adu-timeline/1', id: 'p-polyui', name: '手画蒙版', width: 640, height: 360, fps: 30, duration: 2, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'v', kind: 'video', src: SRC, start: 0, duration: 2 }] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
};
await fetch(BASE + '/api/projects/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }) });

const child = spawn(process.execPath, ['tools/cdp.mjs', `${BASE}/?bench=1#timeline/p-polyui/v`, 'tools/polygon-driver.mjs'], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', (b) => { out += b; });
await new Promise((r) => child.on('close', r));

let data = null;
try { data = JSON.parse(out.slice(out.indexOf('{'))); } catch { console.log('驱动输出解析失败:', out.slice(0, 400)); process.exit(1); }
if (data.error) { console.log('驱动报错:', data.error); process.exit(1); }

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, JSON.stringify(extra)); }
};

console.log('=== 进入画蒙版模式 ===');
check('蒙版下拉切到多边形', data.switched?.ok === true, data.switched);
check('画布进入绘制状态', data.drawing === true, data.drawing);

console.log('=== 点三个点 ===');
check('记录了 3 个点', data.points === 3, data.points);

console.log('=== Enter 完成 ===');
check('生成了多边形蒙版', data.mask?.type === 'polygon', data.mask);
check('点数正确', data.mask?.points === 3, data.mask);
check('遮罩文件已上传', data.mask?.hasFile === true, data.mask);
check('退出绘制模式', data.done === true, data.done);

rmSync(W, { recursive: true, force: true });
try { await fetch(BASE + '/api/projects/p-polyui', { method: 'DELETE' }); } catch { /* 忽略 */ }

console.log(`\n手画蒙版交互通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

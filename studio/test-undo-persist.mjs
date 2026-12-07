// 撤销持久化：刷新之后还能撤销
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const W = 'E:\\ai剪辑\\studio\\.work\\undo';
const SRC = `${W}\\undo-src.mp4`;
const FFMPEG = 'E:\\ai剪辑\\ADu Director\\resources\\resources\\motion-toolchain\\win32-x64\\ffmpeg\\bin\\ffmpeg.exe';
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';

mkdirSync(W, { recursive: true });
if (!existsSync(SRC)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=6:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', SRC]);

try { await fetch(BASE + '/api/state'); } catch { console.log('跳过：服务没在跑'); process.exit(0); }

const project = {
  schema: 'adu-timeline/1', id: 'p-undo', name: '撤销持久化', width: 640, height: 360, fps: 30, duration: 8, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'a', kind: 'video', src: SRC, start: 1, in: 0, duration: 3 }] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
};
await fetch(BASE + '/api/projects/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }) });

const child = spawn(process.execPath, ['tools/cdp.mjs', `${BASE}/?bench=1#timeline/p-undo/a`, 'tools/undo-driver.mjs'], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', (b) => { out += b; });
const code = await new Promise((r) => child.on('close', r));

let data = null;
try { data = JSON.parse(out.slice(out.indexOf('{'))); } catch { console.log('驱动输出解析失败:', out.slice(0, 400)); process.exit(1); }
if (data.error) { console.log('驱动报错:', data.error); process.exit(1); }

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, JSON.stringify(extra)); }
};

console.log('=== 拖动 ===');
check('拖动改变了起点', data.drag?.start > data.drag?.before, data.drag);
check('产生了撤销记录', data.drag?.undo >= 1, data.drag);
check('撤销栈写进了 localStorage', data.drag?.saved === true, data.drag);

console.log('=== 刷新后 ===');
check('刷新的状态保留了拖动结果', data.reload?.start === data.drag?.start, data.reload);
check('刷新后撤销栈还在', data.reload?.undo >= 1, data.reload);

console.log('=== 刷新后撤销 ===');
check('撤销能回到拖动前', Math.abs((data.undone?.start ?? -1) - data.drag?.before) < 0.01, data.undone);
check('重做栈里有内容', data.undone?.redo >= 1, data.undone);

rmSync(W, { recursive: true, force: true });
try { await fetch(BASE + '/api/projects/p-undo', { method: 'DELETE' }); } catch { /* 忽略 */ }

console.log(`\n撤销持久化通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

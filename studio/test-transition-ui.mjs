// 转场时长拖边缘：交互测试
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const W = 'E:\\ai剪辑\\studio\\.work\\transui';
const SRC = `${W}\\trans-src.mp4`;
const FFMPEG = 'E:\\ai剪辑\\ADu Director\\resources\\resources\\motion-toolchain\\win32-x64\\ffmpeg\\bin\\ffmpeg.exe';
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';

mkdirSync(W, { recursive: true });
if (!existsSync(SRC)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=8:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', SRC]);
try { await fetch(BASE + '/api/state'); } catch { console.log('跳过：服务没在跑'); process.exit(0); }

const project = {
  schema: 'adu-timeline/1', id: 'p-transui', name: '转场拖拽', width: 640, height: 360, fps: 30, duration: 8, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [
      { id: 'a', kind: 'video', src: SRC, start: 0, in: 0, duration: 3, srcDuration: 8 },
      { id: 'b', kind: 'video', src: SRC, start: 2.8, in: 3, duration: 3, srcDuration: 8, transitionIn: { type: 'dissolve', duration: 0.2 } },
    ] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
};
await fetch(BASE + '/api/projects/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }) });

const child = spawn(process.execPath, ['tools/cdp.mjs', `${BASE}/?bench=1#timeline/p-transui/b`, 'tools/trans-driver.mjs'], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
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

console.log('=== 起始 ===');
check('找到转场抓手', data.hasGrip === true, data);
check('初始转场 0.2s', Math.abs((data.before?.bTrans ?? 0) - 0.2) < 0.01, data.before);

console.log('=== 往右拖 24px（+0.4s）===');
check('转场变长约 0.4s', Math.abs((data.afterRight?.bTrans ?? 0) - 0.6) < 0.08, data.afterRight);
check('前一段跟着变长（盖住转场）', (data.afterRight?.aDur ?? 0) > (data.before?.aDur ?? 0) + 0.3, data.afterRight);
check('后一段起点没动', Math.abs((data.afterRight?.bStart ?? 0) - 2.8) < 0.01, data.afterRight);

console.log('=== 往左猛拖（下限）===');
check('转场被夹在 0.1s', Math.abs((data.afterLeft?.bTrans ?? 0) - 0.1) < 0.02, data.afterLeft);

rmSync(W, { recursive: true, force: true });
try { await fetch(BASE + '/api/projects/p-transui', { method: 'DELETE' }); } catch { /* 忽略 */ }

console.log(`\n转场拖拽交互通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

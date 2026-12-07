// 素材库面板的交互测试：打开 → 加音乐 → 加贴纸 → 套滤镜
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const W = 'E:\\ai剪辑\\studio\\.work\\libui';
const SRC = `${W}\\lib-ui.mp4`;
const FFMPEG = 'E:\\ai剪辑\\ADu Director\\resources\\resources\\motion-toolchain\\win32-x64\\ffmpeg\\bin\\ffmpeg.exe';
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';

mkdirSync(W, { recursive: true });
if (!existsSync(SRC)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=6:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', SRC]);
try { await fetch(BASE + '/api/state'); } catch { console.log('跳过：服务没在跑'); process.exit(0); }

const project = {
  schema: 'adu-timeline/1', id: 'p-libui', name: '素材库', width: 640, height: 360, fps: 30, duration: 10, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'v', kind: 'video', src: SRC, start: 0, duration: 6 }] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
};
await fetch(BASE + '/api/projects/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }) });

const child = spawn(process.execPath, ['tools/cdp.mjs', `${BASE}/?bench=1#timeline/p-libui/v`, 'tools/library-driver.mjs'], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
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

console.log('=== 打开面板 ===');
check('面板打开了', data.opened?.visible === true, data.opened);
check('卡片渲染出来了', (data.opened?.cards ?? 0) > 0, data.opened);
check('五个分类标签', (data.opened?.tabs ?? 0) === 5, data.opened);

console.log('=== 音乐 ===');
check('切到音乐分类', data.music === true);
check('找到并点了「加入时间线」', data.musicAdd?.ok === true, data.musicAdd);
check('音频轨多了片段', (data.audioClips?.n ?? 0) === 1, data.audioClips);
check('片段名字来自素材', data.audioClips?.label === data.musicAdd?.name, data.audioClips);
check('时长来自素材', (data.audioClips?.dur ?? 0) > 1, data.audioClips);

console.log('=== 贴纸 ===');
check('找到并点了「加入时间线」', data.stickerAdd?.ok === true, data.stickerAdd);
check('多了图片片段', (data.imageClips?.n ?? 0) === 1, data.imageClips);
check('贴纸默认缩放 0.38', Math.abs((data.imageClips?.scale ?? 0) - 0.38) < 0.001, data.imageClips);

console.log('=== 滤镜 ===');
check('找到视频片段', data.hasVideoClip === true);
check('滤镜卡片有预览图', data.lutApply?.hasPoster === true, data.lutApply);
check('套用后片段有 lut', Boolean(data.lutApply?.lut) && String(data.lutApply.lut).endsWith('.cube'), data.lutApply);

console.log('=== 关闭 ===');
check('面板能关掉', data.closed === true, data.closed);

rmSync(W, { recursive: true, force: true });
try { await fetch(BASE + '/api/projects/p-libui', { method: 'DELETE' }); } catch { /* 忽略 */ }

console.log(`\n素材库交互通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

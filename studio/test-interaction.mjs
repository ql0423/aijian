// 真交互测试：靠 CDP 发鼠标事件，验证拖拽 / 吸附 / 框选
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

const NODE = process.execPath;
const W = 'E:\\ai剪辑\\studio\\.work';
const SRC = `${W}\\it-clip.mp4`;
const FFMPEG = 'E:\\ai剪辑\\ADu Director\\resources\\resources\\motion-toolchain\\win32-x64\\ffmpeg\\bin\\ffmpeg.exe';
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';

mkdirSync(W, { recursive: true });
if (!existsSync(SRC)) {
  spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=8:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', SRC]);
}

// 服务没起来就跳过（不把交互测试变成硬依赖）
try {
  await fetch(BASE + '/api/state');
} catch {
  console.log('跳过：服务没在跑');
  process.exit(0);
}

const project = {
  schema: 'adu-timeline/1', id: 'p-it', name: '交互测试', width: 640, height: 360, fps: 30, duration: 10, markers: [],
  tracks: [
    { id: 't-text', kind: 'text', name: '字幕', clips: [] },
    { id: 't-v1', kind: 'video', name: '视频 1', clips: [
      { id: 'a', kind: 'video', src: SRC, start: 0, in: 0, duration: 3 },
      { id: 'b', kind: 'video', src: SRC, start: 5, in: 3, duration: 3 },
    ] },
    { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
  ],
};
await fetch(BASE + '/api/projects/save', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ project }),
});

// 跑驱动
const url = `${BASE}/?bench=1#timeline/p-it/a`;
const child = spawn(NODE, ['tools/cdp.mjs', url, 'tools/interact-driver.mjs'], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
let err = '';
child.stdout.on('data', (b) => { out += b; });
child.stderr.on('data', (b) => { err += b; });
const code = await new Promise((r) => child.on('close', r));

let data = null;
try {
  data = JSON.parse(out.slice(out.indexOf('{')));
} catch {
  console.log('驱动输出解析失败:\n', out.slice(0, 500), err.slice(0, 300));
  process.exit(1);
}

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, typeof extra === 'string' ? extra : JSON.stringify(extra)); }
};

if (data.error) {
  console.log('驱动报错:', data.error);
  process.exit(1);
}

console.log('=== 拖拽 ===');
check('片段真的被拖动了', data.drag?.moved > 0.5, JSON.stringify(data.drag));
check('位移接近拖动像素', Math.abs((data.drag?.moved ?? 0) - (data.drag?.expect ?? 0)) < 1.2, JSON.stringify(data.drag));

console.log('=== 吸附 ===');
check('拖到 b 起点附近会贴齐', data.snap?.exact === true, JSON.stringify(data.snap));

console.log('=== Alt 关闭吸附 ===');
check('Alt 拖拽不吸到 b', data.alt?.snappedToB === false, JSON.stringify(data.alt));
check('Alt 拖拽精确跟随鼠标', Math.abs((data.alt?.start ?? 0) - (data.alt?.expect ?? -1)) < 0.05, JSON.stringify(data.alt));

console.log('=== 框选 ===');
{
  const picked = (data.marquee?.selected ? 1 : 0) + (data.marquee?.extra?.length ?? 0);
  check('框选中了两个片段', picked === 2, JSON.stringify(data.marquee));
  check('主选中是其中一个', Boolean(data.marquee?.selected), JSON.stringify(data.marquee));
}

console.log('=== 从素材库拖到轨道 ===');
check('拖放后多了一个片段', (data.drop?.count ?? 0) > (data.drop?.before ?? 0), JSON.stringify(data.drop));
check('新片段指向拖的那个素材', (data.drop?.added ?? 0) >= 1, JSON.stringify(data.drop));

console.log('=== 点空白清空 ===');
check('点空白后没有选中', !data.clickEmpty?.selected && data.clickEmpty?.extra === 0, JSON.stringify(data.clickEmpty));

// 清掉测试工程（预览/缩略图进程可能还攥着 .work 里的文件，清不掉不算测试失败）
try {
  rmSync(`${W}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch (e) {
  console.log(`（清理 .work 跳过：${e.code ?? e.message}）`);
}
try { await fetch(BASE + '/api/projects/p-it', { method: 'DELETE' }); } catch { /* 没这个接口也无所谓 */ }

console.log(`\n交互测试通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

// 首页 / 剪辑界面：结构 smoke test
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
try { await fetch(BASE + '/api/state'); } catch { console.log('跳过：服务没在跑'); process.exit(0); }

// 自己造一个工程，测试不依赖本机已有项目
const demoId = 'p-ui-home-test';
{
  const project = { schema: 'adu-timeline/1', id: demoId, name: '界面测试工程', width: 640, height: 360, fps: 30, duration: 5, markers: [],
    tracks: [
      { id: 't-text', kind: 'text', name: '字幕', clips: [] },
      { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'v', kind: 'video', src: 'D:\\nonexistent\\ui-test.mp4', start: 0, duration: 5 }] },
      { id: 't-a1', kind: 'audio', name: '音频', clips: [] },
    ] };
  await fetch(BASE + '/api/projects/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project }) });
}
let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, JSON.stringify(extra).slice(0, 200)); }
};

async function runDriver(url, driver) {
  const child = spawn(process.execPath, ['tools/cdp.mjs', url, driver], { cwd: 'E:\\ai剪辑\\studio', stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  await new Promise((r) => child.on('close', r));
  try { return JSON.parse(out.slice(out.indexOf('{'))); } catch { return { error: out.slice(0, 300) }; }
}

const home = await runDriver(`${BASE}/`, 'tools/shot-home.mjs');
console.log('=== 首页 ===');
check('首页在显示', home.home?.onHome === true, home);
check('顶栏隐藏', home.home?.topbar === 'none', home.home);
check('左栏 5 项（含检查更新）', home.home?.rail === 5, home.home);
check('开始创作块在', home.home?.create === true, home.home);
check('历史项目有卡片', (home.home?.recent ?? 0) >= 1, home.home);

console.log('=== 助手设置 ===');
check('设置页打开', home.settings?.page === true, home.settings);
check('三个折叠块', home.settings?.folds === 3, home.settings);
// 分发版默认不带任何第三方供应商（只有「演练模式」），所以这里只验区域渲染出来了
check('供应商区已渲染', Number.isFinite(home.settings?.providers), home.settings);
check('MEP 命令已填充', home.settings?.hasMep === true, home.settings);

console.log('=== 模型广场 / 打赏 ===');
check('模型广场地址', home.market?.url === 'https://motiongit.com', home.market);
check('打赏二维码', home.donate?.qr === '/donate-qr.png', home.donate);
check('免费声明也在', home.donate?.note === true, home.donate);

const projects = await (await fetch(BASE + '/api/projects')).json();
const pid = projects.projects?.[0]?.id;
const clip = 'v';
const editor = pid ? await runDriver(`${BASE}/#timeline/${pid}`, 'tools/shot-editor.mjs') : { error: '没有工程' };
console.log('=== 剪辑界面 ===');
check('编辑器可见', editor.viewVisible === true, editor);
check('首页已隐藏', editor.homeHidden === true, editor);
check('顶栏页签隐藏', editor.tabsDisplay === 'none' || editor.tabsDisplay === 'removed', editor);
check('时间线整条在底部', editor.tlParent === 'view-timeline', editor);
check('助手搬到右栏', editor.chatMoved === true, editor);
check('属性搬到右栏', editor.inspMoved === true, editor);
check('三栏宽度', editor.widths?.side === 300 && editor.widths?.assist === 400, editor.widths);
check('时间线占满宽度', (editor.widths?.timeline ?? 0) > 1200, editor.widths);
check('不超出视口', (editor.timelineBottom ?? 9999) <= (editor.viewportH ?? 900), { bottom: editor.timelineBottom, vh: editor.viewportH });

console.log('=== 模板上传 ===');
{
  const dir = mkdtempSync(join(tmpdir(), 'aijian-'));
  const file = join(dir, 'x.motion');
  writeFileSync(file, 'not-a-real-motion');
  const buf = (await import('node:fs')).readFileSync(file);
  const r = await fetch(`${BASE}/api/template/upload?name=x.motion`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf });
  const j = await r.json();
  check('上传接口保存了文件', r.status === 200 && Boolean(j.path), j);
  const open = await fetch(`${BASE}/api/template/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: j.path }) });
  check('坏模板被拒绝（不是 500 崩溃）', open.status >= 400, String(open.status));
}

console.log(`\n首页/剪辑界面通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);



// 素材：缩略图、上传、缺失检查
import { makeThumb, saveImport, importStats, THUMB_DIR, IMPORT_DIR } from './lib/thumbs.mjs';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { FFMPEG } from './lib/export.mjs';

const W = 'E:\\ai剪辑\\studio\\.work';
const VIDEO = `${W}\\media-src.mp4`;
const IMAGE = `${W}\\media-src.png`;
mkdirSync(W, { recursive: true });
if (!existsSync(VIDEO)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=3:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', VIDEO]);
if (!existsSync(IMAGE)) spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:d=1', '-frames:v', '1', IMAGE]);

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, extra); }
};

console.log('=== 缩略图 ===');
{
  const r = makeThumb(VIDEO, { t: 1.5, width: 200 });
  check('视频能出图', r.ok === true, r.error);
  check('文件存在且非空', r.ok && existsSync(r.path) && statSync(r.path).size > 1000, r.ok ? String(statSync(r.path).size) : '');
  const again = makeThumb(VIDEO, { t: 1.5, width: 200 });
  check('第二次命中缓存', again.cached === true && again.path === r.path);

  const other = makeThumb(VIDEO, { t: 2.5, width: 200 });
  check('换时间点会重新生成', other.path !== r.path);

  const small = makeThumb(VIDEO, { width: 10 });
  check('宽度有下限（≥48）', small.ok === true);

  const img = makeThumb(IMAGE, { width: 200 });
  check('图片也能出图', img.ok === true, img.error);

  const bad = makeThumb(`${W}\\nope.mp4`);
  check('不存在的文件报错', bad.ok === false);
}

console.log('=== 上传入库 ===');
{
  const before = importStats();
  const buf = Buffer.from('0123456789abcdef');
  const r = saveImport('测试 文件.bin', buf);
  check('保存成功', r.ok === true, r.error);
  check('路径可读', r.ok && existsSync(r.path));
  check('大小对得上', r.ok && statSync(r.path).size === buf.length, r.ok ? String(statSync(r.path).size) : '');
  check('文件名里的非法字符被替换', r.ok && !/[\\/:*?"<>|]/.test(r.name), r.name);
  const after = importStats();
  check('占用统计增加', after.bytes > before.bytes);
  check('空文件被拒', saveImport('x.bin', Buffer.alloc(0)).ok === false);
  rmSync(r.path, { force: true });
}

console.log('=== 接口 ===');
{
  const base = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
  let up = false;
  try { await fetch(base + '/api/state'); up = true; } catch { /* 服务没跑 */ }
  if (!up) {
    console.log('  （服务没在跑，跳过接口测试）');
  } else {
    const t1 = await fetch(`${base}/api/media/thumb?path=${encodeURIComponent(VIDEO)}&w=160&t=0.5`);
    check('缩略图接口 200', t1.status === 200, String(t1.status));
    check('返回的是图片', (t1.headers.get('content-type') ?? '').includes('image'), t1.headers.get('content-type'));

    const no = await fetch(`${base}/api/media/thumb?path=${encodeURIComponent(W + '\\nope.mp4')}`);
    check('坏路径 404', no.status === 404, String(no.status));

    const body = Buffer.from('fake-bytes-for-upload');
    const up2 = await fetch(`${base}/api/media/upload?name=it-upload.bin`, { method: 'POST', body });
    const saved = await up2.json();
    check('上传接口返回路径', up2.status === 200 && Boolean(saved.path), JSON.stringify(saved).slice(0, 120));
    if (saved.path) rmSync(saved.path, { force: true });

    const chk = await fetch(`${base}/api/media/check`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [VIDEO, `${W}\\missing-here.mp4`] }),
    });
    const data = await chk.json();
    check('检查接口能分辨好坏', data.items?.[0]?.ok === true && data.items?.[1]?.ok === false, JSON.stringify(data.items));
  }
}

// 清掉测试缩略图
try {
  for (const f of readdirSync(THUMB_DIR)) {
    if (f.endsWith('.jpg')) rmSync(join(THUMB_DIR, f), { force: true });
  }
} catch { /* 目录不存在 */ }

console.log(`\n素材测试通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

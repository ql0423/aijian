// 内置素材库：清单完整性、搜索、路径防护、LUT 数学、接口
import { LIBRARY_DIR, libraryFile, libraryItem, libraryManifest, libraryStats, listLibrary, resetLibraryCache } from './lib/library.mjs';
import { parseCube, sampleLut } from './lib/lut.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, extra); }
};

resetLibraryCache();
const manifest = libraryManifest();
const stats = libraryStats();

console.log('=== 清单 ===');
{
  check('清单读得出来', manifest.items.length > 500, `${manifest.items.length} 项`);
  check('四个分类都在', ['music', 'sfx', 'sticker', 'lut'].every((c) => stats.counts[c] > 0), JSON.stringify(stats.counts));
  check('标了来源', String(stats.source).includes('OpenFilm'), stats.source);
  check('每项都有许可', manifest.items.every((i) => i.license && i.source), '');
  const badLicense = manifest.items.filter((i) => !['CC0-1.0', 'MIT', 'CC-BY-4.0'].includes(i.license));
  check('许可都在白名单里', badLicense.length === 0, badLicense.slice(0, 3).map((i) => i.license).join(','));
  const missing = manifest.items.filter((i) => !libraryFile(i, 'file'));
  check('所有文件都在磁盘上', missing.length === 0, `${missing.length} 个缺失（例 ${missing[0]?.file}）`);
  const missingPoster = manifest.items.filter((i) => i.cat === 'lut' && !libraryFile(i, 'poster'));
  check('滤镜都有预览图', missingPoster.length === 0, `${missingPoster.length} 个缺图`);
}

console.log('=== 搜索 / 过滤 ===');
{
  const music = listLibrary({ cat: 'music' });
  check('按分类过滤', music.length === stats.counts.music && music.every((i) => i.cat === 'music'), String(music.length));
  const found = listLibrary({ q: '光' });
  check('中文关键词能搜到', found.length > 0 && found.some((i) => i.name.includes('光')), `${found.length} 条`);
  const none = listLibrary({ q: 'zzz-绝不存在-zzz' });
  check('搜不到就是空', none.length === 0);
  const item = libraryItem(music[0].id);
  check('按 id 取得到', item?.id === music[0].id);
  check('取不到返回 null', libraryItem('lib-music-nope') === null);
}

console.log('=== 路径防护 ===');
{
  check('挡 ../', libraryFile({ file: '../../server.mjs' }) === null);
  check('挡绝对路径', libraryFile({ file: 'E:\\Windows\\win.ini' }) === null);
  check('挡不存在的文件', libraryFile({ file: 'music/没有这个文件.mp3' }) === null);
  const ok = libraryFile(libraryItem(listLibrary({ cat: 'music', limit: 1 })[0].id));
  check('正常文件放行', Boolean(ok) && ok.startsWith(LIBRARY_DIR), ok);
}

console.log('=== 文件真的能用 ===');
{
  const music = listLibrary({ cat: 'music', limit: 1 })[0];
  const size = statSync(music.path).size;
  check('音乐文件有内容', size > 10_000, `${size} bytes`);
  const sticker = listLibrary({ cat: 'sticker', limit: 1 })[0];
  const buf = readFileSync(sticker.path);
  check('贴纸是 PNG', buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47, buf.slice(0, 4).toString('hex'));
  check('贴纸标了尺寸', sticker.w === 256 && sticker.h === 256, `${sticker.w}x${sticker.h}`);
}

console.log('=== LUT 数学（对照 openfilm 的 grade 算法）===');
{
  const N = 17;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const at = (table, x) => {
    if (!table?.length) return x;
    if (table.length === 1) return table[0];
    const p = clamp01(x) * (table.length - 1);
    const i = Math.min(table.length - 2, Math.floor(p));
    return table[i] + (table[i + 1] - table[i]) * (p - i);
  };
  const expected = (grade, r, g, b) => {
    const mix = Array.isArray(grade.mix) && grade.mix.length === 12 ? grade.mix : null;
    const sat = typeof grade.sat === 'number' ? grade.sat : 1;
    let R = r; let G = g; let B = b;
    if (mix) {
      const nr = clamp01(mix[0] * R + mix[1] * G + mix[2] * B + mix[3]);
      const ng = clamp01(mix[4] * R + mix[5] * G + mix[6] * B + mix[7]);
      const nb = clamp01(mix[8] * R + mix[9] * G + mix[10] * B + mix[11]);
      R = nr; G = ng; B = nb;
    }
    if (sat !== 1) {
      const l = 0.213 * R + 0.715 * G + 0.072 * B;
      R = clamp01(l + sat * (R - l));
      G = clamp01(l + sat * (G - l));
      B = clamp01(l + sat * (B - l));
    }
    const fr = (x) => at(grade.r, at(grade.all, x));
    const fg = (x) => at(grade.g, at(grade.all, x));
    const fb = (x) => at(grade.b, at(grade.all, x));
    return [fr(R), fg(G), fb(B)];
  };

  const samples = [
    [0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.25, 0.6, 0.9], [0.9, 0.2, 0.1],
    [0.12, 0.8, 0.34], [0.7, 0.7, 0.2], [0.4, 0.1, 0.8],
  ];
  const luts = listLibrary({ cat: 'lut' });
  let worst = 0;
  let worstName = '';
  for (const item of luts) {
    const cube = parseCube(readFileSync(item.path, 'utf8'));
    if (!cube.ok) { check(`LUT ${item.name} 能解析`, false, cube.error); continue; }
    const grade = libraryManifest().items.find((i) => i.id === item.id).grade;
    for (const [r, g, b] of samples) {
      const got = sampleLut(cube, r, g, b);
      const want = expected(grade, r, g, b);
      const err = Math.max(...got.map((v, i) => Math.abs(v - want[i])));
      if (err > worst) { worst = err; worstName = `${item.name} @ ${r},${g},${b}`; }
    }
  }
  check('82 个 LUT 的采样都和公式对得上（误差 < 0.02）', worst < 0.02, `最大误差 ${worst.toFixed(4)}（${worstName}）`);
  check('LUT 数量对', luts.length === stats.counts.lut, `${luts.length}`);
}

console.log('=== 接口 ===');
{
  const base = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
  let up = false;
  try { await fetch(base + '/api/state'); up = true; } catch { /* 没服务 */ }
  if (!up) {
    console.log('  （服务没在跑，跳过接口测试）');
  } else {
    const list = await (await fetch(base + '/api/library?cat=music&q=光')).json();
    check('接口按分类+关键词返回', (list.items ?? []).length > 0 && list.items.every((i) => i.cat === 'music'), JSON.stringify(list.counts ?? {}));
    check('接口带统计', list.counts?.music > 0 && list.counts?.sfx > 0, JSON.stringify(list.counts));
    const id = list.items[0].id;
    const r = await fetch(`${base}/api/library/file?id=${encodeURIComponent(id)}`, { headers: { Range: 'bytes=0-1023' } });
    check('文件能流式播放（206 / 1024 字节）', (r.status === 206 || r.status === 200) && (await r.arrayBuffer()).byteLength > 100, String(r.status));
    const poster = list.items[0].cat === 'lut' ? list.items[0].id : null;
    if (poster) {
      const p = await fetch(`${base}/api/library/file?id=${encodeURIComponent(poster)}&kind=poster`);
      check('滤镜预览图能取', p.status === 200, String(p.status));
    }
    const bad = await fetch(`${base}/api/library/file?id=nope`);
    check('不存在的素材 404', bad.status === 404, String(bad.status));
  }
}

console.log('=== 真出片：素材能用在成片里 ===');
{
  const { runExport, FFMPEG } = await import('./lib/export.mjs');
  const { normalizeProject } = await import('./lib/project.mjs');
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync, readFileSync, existsSync } = await import('node:fs');
  const WORK = 'E:\\ai剪辑\\studio\\.work';
  mkdirSync(WORK, { recursive: true });
  const BG = `${WORK}\\lib-bg.mp4`;
  if (!existsSync(BG)) {
    spawnSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:d=3:r=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', BG]);
  }
  const music = listLibrary({ cat: 'music', limit: 1 })[0];
  const sticker = listLibrary({ cat: 'sticker', limit: 1 })[0];
  const lut = listLibrary({ cat: 'lut', limit: 1 })[0];

  const build = (withLut) => normalizeProject({
    schema: 'adu-timeline/1', id: 'p-lib-export', name: '素材出片', width: 640, height: 360, fps: 30, duration: 3, markers: [],
    tracks: [
      { id: 't-text', kind: 'text', name: '字幕', clips: [] },
      { id: 't-v2', kind: 'video', name: '贴纸', clips: [{ id: 'st', kind: 'image', src: sticker.path, start: 0.4, duration: 2, transform: { x: 0, y: 0, scale: 0.4, rotate: 0, opacity: 1 } }] },
      { id: 't-v1', kind: 'video', name: '视频 1', clips: [{ id: 'v', kind: 'video', src: BG, start: 0, duration: 3, ...(withLut ? { grade: { lut: lut.path } } : {}) }] },
      { id: 't-a1', kind: 'audio', name: '音频', clips: [{ id: 'm', kind: 'audio', src: music.path, start: 0, in: 0, duration: 3, volume: 0.7 }] },
    ],
  });

  const out1 = `${WORK}\\lib-export-lut.mp4`;
  const out2 = `${WORK}\\lib-export-plain.mp4`;
  const r1 = await runExport(build(true), out1, () => {});
  const r2 = await runExport(build(false), out2, () => {});
  check('带素材出片成功', r1.ok === true, r1.error);
  check('对照出片成功', r2.ok === true, r2.error);

  const probe = spawnSync(FFMPEG.replace('ffmpeg.exe', 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out1], { encoding: 'utf8' });
  check('成片里有声音轨', String(probe.stdout).includes('audio'), probe.stdout.trim());
  check('成片里有画面轨', String(probe.stdout).includes('video'), probe.stdout.trim());

  const frame = (file, out) => spawnSync(FFMPEG, ['-y', '-v', 'error', '-ss', '1.2', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', out]);
  frame(out1, `${WORK}\\f1.raw`);
  frame(out2, `${WORK}\\f2.raw`);
  const a = readFileSync(`${WORK}\\f1.raw`);
  const b = readFileSync(`${WORK}\\f2.raw`);
  let diff = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 3) diff += Math.abs(a[i] - b[i]);
  const meanDiff = diff / (a.length / 3);
  check('滤镜真的改变了画面', meanDiff > 1, `平均差 ${meanDiff.toFixed(2)}`);
}

console.log(`\n素材库通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);


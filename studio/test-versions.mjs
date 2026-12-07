// 版本历史：快照、列表、回滚、保留上限
import { VERSIONS_DIR, dropVersion, listVersions, readVersion, saveVersion } from './lib/versions.mjs';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓', name); } else { fail += 1; console.log('  ✗', name, extra); }
};

const ID = 'p-versions-test';
const clean = () => {
  const dir = join(VERSIONS_DIR, ID.replace(/[^a-zA-Z0-9_-]/g, '_'));
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
};
clean();

const project = (name, clips) => ({
  schema: 'adu-timeline/1', id: ID, name, width: 640, height: 360, fps: 30, duration: clips * 2,
  tracks: [{ id: 't-v1', kind: 'video', name: 'V', clips: Array.from({ length: clips }, (_, i) => ({ id: `c${i}`, kind: 'video', src: 'a.mp4', start: i * 2, duration: 2 })) }],
});

console.log('=== 保存 / 列表 / 读取 ===');
{
  const a = saveVersion(ID, project('第一版', 2), '自动保存');
  check('保存成功', a.ok === true, a.error);
  check('返回元信息', a.clips === 2 && a.duration === 4, JSON.stringify(a));
  check('文件写出来了', existsSync(join(VERSIONS_DIR, ID.replace(/[^a-zA-Z0-9_-]/g, '_'), `${a.id}.json`)));

  const list = listVersions(ID);
  check('列表里有这一版', list.length === 1 && list[0].id === a.id, JSON.stringify(list));
  check('列表带标签', list[0].label === '自动保存');

  const back = readVersion(ID, a.id);
  check('能读回工程', back?.name === '第一版' && back.tracks[0].clips.length === 2, back?.name);

  check('读不存在的版本返回 null', readVersion(ID, '2000-01-01T00-00-00-000Z') === null);
  check('非法 id 被挡', readVersion(ID, '../../etc/passwd') === null);
}

console.log('=== 排序 / 删除 ===');
{
  const b = saveVersion(ID, project('第二版', 3), '手动快照');
  const list = listVersions(ID);
  check('新版排在前面', list[0].id === b.id, list.map((v) => v.id).join(','));
  check('两版都在', list.length === 2);

  check('删除成功', dropVersion(ID, b.id) === true);
  check('删除后只剩一版', listVersions(ID).length === 1);
  check('删不存在返回 false', dropVersion(ID, 'nope') === false);
}

console.log('=== 保留上限 ===');
{
  clean();
  for (let i = 0; i < 35; i += 1) saveVersion(ID, project(`第 ${i} 版`, 1), '批量');
  const list = listVersions(ID, 100);
  check('最多留 30 版', list.length === 30, String(list.length));
  const dir = join(VERSIONS_DIR, ID.replace(/[^a-zA-Z0-9_-]/g, '_'));
  check('磁盘上也只剩 30 个文件', readdirSync(dir).filter((f) => f.endsWith('.json')).length === 30);
}

console.log('=== 接口 ===');
{
  const base = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
  let up = false;
  try { await fetch(base + '/api/state'); up = true; } catch { /* 没服务 */ }
  if (!up) {
    console.log('  （服务没在跑，跳过接口测试）');
  } else {
    clean();
    const save = await fetch(base + '/api/versions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ID, project: project('接口版', 2), label: '接口测试' }),
    });
    const saved = await save.json();
    check('接口保存成功', save.status === 200 && saved.ok === true, JSON.stringify(saved).slice(0, 100));

    const list = await (await fetch(`${base}/api/versions?id=${ID}`)).json();
    check('接口列表有数据', (list.versions ?? []).length >= 1, JSON.stringify(list).slice(0, 100));

    const restore = await fetch(base + '/api/versions/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ID, versionId: saved.id }),
    });
    const restored = await restore.json();
    check('接口回滚成功', restore.status === 200 && restored.project?.name === '接口版', JSON.stringify(restored).slice(0, 120));

    const bad = await fetch(base + '/api/versions/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ID, versionId: 'nope' }),
    });
    check('回滚不存在的版本 404', bad.status === 404, String(bad.status));
    clean();
  }
}

clean();
console.log(`\n版本历史通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);

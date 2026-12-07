// M2 端到端自检（异步版）：打开 → 素材 → 参数 → 逐步轮询
import { readFileSync } from 'node:fs';

const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
const PKG = process.argv[2];
const STEPS = (process.argv[3] ?? 'new,setup,plan').split(',').filter(Boolean);
const PHOTO = process.argv[4] ?? 'E:\\ai剪辑\\ADu Director\\resources\\home-v2\\covers\\615.jpg';

if (!PKG) {
  console.log('用法: node test-m2.mjs <模板.motion> [步骤,逗号分隔] [照片路径]');
  console.log('（手工端到端自检，需要指定模板包；无参数时跳过）');
  process.exit(0);
}

const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, data: await res.json() };
};
const get = async (path) => (await fetch(`${BASE}${path}`)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const opened = await post('/api/template/open', { path: PKG });
if (opened.status !== 200) { console.log('open failed:', opened.data); process.exit(1); }
const view = opened.data;
const ID = view.id;
console.log(`打开: ${view.name} | ${view.identity?.templateSlug} v${view.identity?.templateVersion}`);

const up = await fetch(`${BASE}/api/template/${ID}/photo?name=photo.jpg`, { method: 'POST', body: readFileSync(PHOTO) });
const saved = await up.json();
console.log('照片:', saved.src ?? saved.error);

const params = structuredClone(view.preset ?? {});
params.content = params.content ?? {};
params.content.photo = { ...(params.content.photo ?? {}), src: saved.src, fx: 0.5, fy: 0.55 };
if ('soundtrackMode' in params) params.soundtrackMode = 'none';
if ('voiceoverMode' in params) params.voiceoverMode = 'none';
if ('voiceover' in params) params.voiceover = '';
if ('music' in params) delete params.music;
await post(`/api/template/${ID}/params`, { params });
console.log('参数已保存');

for (const step of STEPS) {
  const t0 = Date.now();
  const r = await post(`/api/template/${ID}/step`, { step });
  if (r.status !== 202) { console.log(`[${step}] 起不来:`, r.data); break; }

  let snap = r.data.snapshot;
  let last = -1;
  while (snap.status === 'running') {
    if (snap.progress !== last) {
      console.log(`   ${step}: ${snap.progress}% · ${snap.label} · 已用 ${snap.elapsedSec}s · 预估剩 ${snap.etaSec}s`);
      last = snap.progress;
    }
    await sleep(700);
    snap = await get(`/api/template/${ID}/job/${r.data.jobId}`);
  }

  const res = snap.result ?? {};
  console.log(`[${step}] ${res.ok ? 'OK' : 'FAIL'} ${((Date.now() - t0) / 1000).toFixed(1)}s — ${res.message ?? snap.error ?? ''}`);
  if (!res.ok) { console.log('   detail:', String(res.detail ?? snap.error ?? '').slice(-600)); break; }
  if (res.stills?.length) console.log('   stills:', res.stills.join(', '));
  if (res.video) console.log('   video:', res.video);
}

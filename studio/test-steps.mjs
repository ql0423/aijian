// 续跑：不改参数、不重开包，只按 id 跑步骤
const BASE = process.env.AIJIAN_TEST_BASE ?? 'http://127.0.0.1:7717';
const ID = process.argv[2];
const STEPS = (process.argv[3] ?? '').split(',').filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const start = async (step) => {
  const res = await fetch(`${BASE}/api/template/${ID}/step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ step }),
  });
  return { status: res.status, data: await res.json() };
};
const job = async (jobId) => (await fetch(`${BASE}/api/template/${ID}/job/${jobId}`)).json();

// 并发拦截：起一步，立刻再起一步，应被 409 拒绝
if (process.argv[4] === 'concurrency') {
  const a = await start(STEPS[0]);
  const b = await start(STEPS[0]);
  console.log(`first=${a.status} second=${b.status} ${b.status === 409 ? '（已正确拦截：' + b.data.error + '）' : '（没拦住！）'}`);
  let s = a.data.snapshot;
  while (s.status === 'running') { await sleep(500); s = await job(a.data.jobId); }
  console.log(`first finished: ${s.status}`);
  process.exit(0);
}

for (const step of STEPS) {
  const t0 = Date.now();
  const r = await start(step);
  if (r.status !== 202) { console.log(`[${step}] 起不来 ${r.status}:`, r.data); break; }

  let snap = r.data.snapshot;
  let last = -1;
  while (snap.status === 'running') {
    if (snap.progress !== last) {
      console.log(`   ${step}: ${snap.progress}% · 已用 ${snap.elapsedSec}s · 预估剩 ${snap.etaSec}s`);
      last = snap.progress;
    }
    await sleep(1000);
    snap = await job(r.data.jobId);
  }
  const res = snap.result ?? {};
  console.log(`[${step}] ${res.ok ? 'OK' : 'FAIL'} ${((Date.now() - t0) / 1000).toFixed(1)}s — ${res.message ?? snap.error ?? ''}`);
  if (!res.ok) { console.log('   detail:', String(res.detail ?? snap.error ?? '').slice(-600)); break; }
  if (res.stills?.length) console.log('   stills:', res.stills.join(', '));
  if (res.video) console.log('   video:', res.video);
}

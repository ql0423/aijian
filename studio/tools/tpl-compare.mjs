// 对比两个 .motion 模板的参数面：素材槽、文字槽、时长
const base = process.env.AIJIAN_BASE ?? 'http://127.0.0.1:7717';
const files = [
  'E:\\_Downloads\\MotionGit-明暗快切 · 产品宣传--motiongit-promo-velocity-v2.6.6-alpha.4.motion',
  'E:\\_Downloads\\MotionGit-多屏拼贴 · 品牌宣传--motiongit-promo-main-v2.6.6-alpha.2.motion',
];

const post = async (p, body) => {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
};

const brief = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').slice(0, 90) : '');

for (const f of files) {
  const v = await post('/api/template/open', { path: f });
  console.log('\n=====', v.name, '=====');
  console.log('hasParams:', v.hasParams, ' schema required:', (v.schema?.required ?? []).join(', '));
  const props = v.schema?.properties ?? {};
  for (const [k, p] of Object.entries(props)) {
    const t = p.type ?? (p.anyOf ? 'any' : '?');
    let extra = '';
    if (p.maxItems !== undefined) extra += ` maxItems=${p.maxItems}`;
    if (p.minItems !== undefined) extra += ` minItems=${p.minItems}`;
    if (p.enum) extra += ` enum=${p.enum.join('|')}`;
    if (p.default !== undefined) extra += ` default=${JSON.stringify(p.default).slice(0, 40)}`;
    if (p.items?.properties) extra += ` itemFields=${Object.keys(p.items.properties).join('/')}`;
    console.log(`  - ${k}: ${t}${extra}  ${brief(p.description)}`);
  }
  if (v.preset) {
    const s = JSON.stringify(v.preset);
    console.log('  preset keys:', Object.keys(v.preset).join(', '));
    console.log('  preset preview:', s.slice(0, 500));
  }
  if (v.log) console.log('  log:', JSON.stringify(v.log).slice(0, 300));
}

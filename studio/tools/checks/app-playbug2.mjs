export default async function driver(session, { evaluate, sleep }) {
  const info = await evaluate(`(() => {
    const b = document.querySelector('#tlHealth');
    const r = b?.getBoundingClientRect();
    const x = r ? Math.round(r.x + r.width / 2) : 0;
    const y = r ? Math.round(r.y + r.height / 2) : 0;
    const el = document.elementFromPoint(x, y);
    const chain = [];
    let n = el;
    while (n && chain.length < 6) { chain.push(n.tagName + '#' + (n.id || '') + '.' + String(n.className || '').split(' ').slice(0,2).join('.')); n = n.parentElement; }
    const openDialogs = [...document.querySelectorAll('dialog[open]')].map((d) => d.id);
    const active = document.activeElement ? (document.activeElement.tagName + '#' + (document.activeElement.id || '')) : null;
    return { x, y, rect: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null, at: chain, openDialogs, active, bodyOverflow: getComputedStyle(document.body).overflow };
  })()`);
  // 直接 JS 点击看处理函数是否还活着
  const jsClick = await evaluate(`(() => { document.querySelector('#tlHealth')?.click(); return Boolean(document.querySelector('#healthDialog')?.open); })()`);
  return { info, jsClick };
}

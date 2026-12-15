export default async function driver(session, { evaluate, sleep }) {
  const d = await evaluate(`(() => {
    const d = document.querySelector('#hsUpdateDialog');
    if (!d) return null;
    const r = d.getBoundingClientRect();
    const cs = getComputedStyle(d);
    return {
      open: d.open,
      html: d.innerHTML.slice(0, 500),
      text: d.innerText.replace(/\\s+/g, ' ').slice(0, 200),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      style: { display: cs.display, position: cs.position, zIndex: cs.zIndex, background: cs.backgroundColor, opacity: cs.opacity, visibility: cs.visibility },
    };
  })()`);
  return d;
}

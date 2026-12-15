export default async function driver(session, { evaluate, sleep }) {
  const errors = [];
  session.on?.('Runtime.exceptionThrown', (p) => errors.push(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '').slice(0, 200)));
  session.on?.('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push((p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200)); });
  await session.send('Runtime.enable');
  await session.send('Page.navigate', { url: `http://127.0.0.1:7717/?bench=1&t=${Date.now()}#timeline/p-aijian-promo` });
  for (let i = 0; i < 60; i += 1) { await sleep(300); if (await evaluate(`Boolean(window.__aiJian)`).catch(() => false)) break; }
  await sleep(2000);
  const before = await evaluate(`(() => ({ time: window.__aiJian.state.time, playing: window.__aiJian.state.playing }))()`);
  // 按空格播放
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await sleep(2500);
  const playing = await evaluate(`(() => ({ time: window.__aiJian.state.time, playing: window.__aiJian.state.playing }))()`);
  // 再按空格暂停
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await sleep(800);
  const paused = await evaluate(`(() => ({ time: window.__aiJian.state.time, playing: window.__aiJian.state.playing }))()`);
  // 看能不能点击体检按钮
  const pos = await evaluate(`(() => { const b = document.querySelector('#tlHealth'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  await sleep(700);
  const after = await evaluate(`(() => ({ healthOpen: Boolean(document.querySelector('#healthDialog')?.open), top: document.elementFromPoint(${JSON.stringify(pos.x)}, ${JSON.stringify(pos.y)})?.id || null }))()`);
  return { before, playing, paused, after, errors: errors.slice(0, 8), timeNow: await evaluate('window.__aiJian.state.time') };
}

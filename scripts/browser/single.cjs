// The single-file build (scripts/inline.mjs, the one `npm run build:single` makes) from file:// on a phone: found a
// city, build a road, save, reload and Continue; Copy as text, play on, then Paste text brings the older copy back.
const { execSync } = require('child_process');

module.exports = async function single({ L, browser, dist, out, check, singleFile }) {
  const file = singleFile || L.path.join(out, 'single', 'index.html');
  if (!singleFile) execSync(`node scripts/inline.mjs ${dist} ${file}`, { cwd: L.ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  const html = L.fs.readFileSync(file, 'utf8');
  check(`the single file has no local script or stylesheet references (${Math.round(html.length / 1024)} KB)`, !/<script[^>]+src="\.?\/?assets/.test(html) && !/<link[^>]+href="\.?\/?assets/.test(html), html.length);
  const ctx = await L.newContext(browser, 'phone');
  const s = await L.openGame(ctx, 'file://' + file, { [L.SETTINGS_KEY]: L.SETTINGS() }, () => {
    window.__clip = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => void window.__clip.push(t) }, configurable: true });
  });
  const page = s.page;
  await L.foundCity(s);
  await L.calm(s, 2500);
  await page.evaluate(() => window.cc.game.setSpeed(0));
  const land = await L.findLand(page, 6, 1);
  const laid = land ? await L.dragRoad(s, land, { x: land.x + 5, y: land.y }) : 0;
  await page.evaluate(() => window.cc.game.setTool('inspect'));
  const saved = await page.evaluate(() => window.cc.game.save(true));
  const b = await L.state(page);
  check('file://: New City founds a city and a finger drag lays a road; it saves', b.region === 3 && laid === 6 && saved === true, { b, laid, saved });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
  await L.sleep(800);
  const r = await L.state(page);
  await L.continueCity(s);
  check('file://: after a reload Continue brings the same city back', r.name === b.name && r.tick === b.tick, { b, r });
  // Copy as text, play on, then Paste text: the older copy replaces the city.
  await page.evaluate(() => window.cc.ui.menu.open('main'));
  await L.sleep(500);
  await L.tap(s, '[data-act="export"]');
  await page.waitForSelector('#cc-export [data-act="copy"]', { timeout: 15000 });
  await L.tap(s, '#cc-export [data-act="copy"]');
  await L.sleep(500);
  const text = await page.evaluate(() => window.__clip[0] || null);
  const exported = await L.state(page);
  await page.evaluate(() => window.cc.ui.ctx.modals.closeAll());
  await L.play(s, 1500);
  await page.evaluate(() => window.cc.ui.menu.open('main'));
  await L.sleep(500);
  await L.tap(s, '[data-act="import"]');
  await L.tap(s, '#cc-import [data-act="paste"]');
  await page.fill('#cc-import .cc-xfer-paste textarea', String(text));
  await L.tap(s, '#cc-import [data-act="open-text"]');
  await page.waitForSelector('#cc-import .cc-xfer-preview:not([hidden])', { timeout: 20000 });
  const lines = await L.texts(page, '#cc-import .cc-xfer-line');
  await L.tap(s, '#cc-import [data-act="replace"]');
  await L.sleep(400);
  await L.tap(s, '#cc-confirm [data-act="ok"]');
  await L.sleep(1500);
  const back = await L.state(page);
  await page.screenshot({ path: L.path.join(out, 'single-imported.png') });
  check('file://: Copy as text → Paste text brings the older copy back', !!text && text.startsWith('CYBERCITY 1') && back.name === exported.name && back.tick <= exported.tick + 2 && lines.length > 0, { exported, back, lines });
  check('file://: no page errors', s.errors.length === 0, s.errors);
  await ctx.close();
};

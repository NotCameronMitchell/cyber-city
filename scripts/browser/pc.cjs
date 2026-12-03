// The desktop smoke at 1440×900 with a mouse and keyboard: a first launch founds a 5×5 city (a PC's default, §3.11),
// a road and a zone are built with the keys and mouse drags, the city runs at speed 3 (frames counted for the
// record), and it is the same after a save and a reload.
module.exports = async function pc({ L, browser, url, check, out }) {
  const ctx = await L.newContext(browser, 'pc');
  const s = await L.openGame(ctx, url, { [L.SETTINGS_KEY]: L.SETTINGS() });
  const page = s.page;
  await page.screenshot({ path: L.path.join(out, 'pc-title.png') });
  await L.foundCity(s);
  await L.calm(s, 2500);
  await page.evaluate(() => window.cc.game.setSpeed(0));
  const st = await L.state(page);
  check('1440×900: New City founds a 5×5 city in full detail', st.region === 5 && st.N === 320 && !st.lowerDetail, st);
  const land = await L.findLand(page, 8, 4);
  let built = null;
  if (land) {
    await page.evaluate(([x, y]) => window.cc.camera.centerOnTile(x, y), [land.x + 4, land.y + 2]);
    await L.sleep(400);
    const at = (x, y) => L.tileScreen(page, x, y);
    await page.keyboard.press('KeyR');
    await L.mouseDrag(page, await at(land.x, land.y), await at(land.x + 7, land.y), 8);
    await L.sleep(300);
    if (await page.evaluate(() => !!window.cc.game.pendingConfirm)) await page.keyboard.press('Enter');
    await page.keyboard.press('KeyZ');
    await L.sleep(200);
    await L.mouseDrag(page, await at(land.x, land.y + 1), await at(land.x + 7, land.y + 3), 8);
    await L.sleep(300);
    if (await page.evaluate(() => !!window.cc.game.pendingConfirm)) await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    built = await page.evaluate(([x, y]) => {
      const w = window.cc.game.world;
      let road = 0, zone = 0;
      for (let k = 0; k < 8; k++) {
        if (w.tileAt(x + k, y).road) road++;
        for (let d = 1; d <= 3; d++) if (w.tileAt(x + k, y + d).zone) zone++;
      }
      return { road, zone };
    }, [land.x, land.y]);
  }
  check('1440×900: R and Z with mouse drags build a road and a zone', !!built && built.road === 8 && built.zone === 24, { land, built });
  // Speed 3 for a few seconds; frames counted (software rendering here: a record, not a budget).
  const run = await page.evaluate(async () => {
    const g = window.cc.game;
    const t0 = g.world.tick;
    g.setSpeed(3);
    let frames = 0;
    const start = performance.now();
    await new Promise((res) => {
      const f = () => (performance.now() - start < 4000 ? (frames++, requestAnimationFrame(f)) : res());
      requestAnimationFrame(f);
    });
    g.setSpeed(0);
    return { days: g.world.tick - t0, fps: Math.round((frames * 1000) / (performance.now() - start)) };
  });
  check(`1440×900: the city runs at speed 3 (${run.days} days in 4 s, ${run.fps} fps here)`, run.days > 0, run);
  await page.screenshot({ path: L.path.join(out, 'pc-city.png') });
  const saved = await page.evaluate(() => window.cc.game.save(true));
  const b = await L.state(page);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
  await L.sleep(800);
  const r = await L.state(page);
  check('1440×900: after a save and a reload the same city is back', saved === true && r.name === b.name && r.tick === b.tick && r.region === 5 && r.pop === b.pop, { b, r });
  check('1440×900: no page errors', s.errors.length === 0, s.errors);
  await ctx.close();
};

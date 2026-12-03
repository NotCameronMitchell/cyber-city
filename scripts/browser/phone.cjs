// The phone smoke (§14.5 item 5's sizes, with touch): 390×844, 360×640 and 844×390. A first launch founds a city
// from the title (3×3 by default on a phone, §3.11), the HUD and dock fit the screen with no sideways scroll, no
// desktop layout or keycaps, a road is laid by a finger drag, the City report opens as a sheet (not a side panel),
// the menu opens, and the city is the same after a save and a reload.
module.exports = async function phone({ L, browser, url, check, out }) {
  for (const kind of ['phone', 'small', 'land']) {
    const { width: W, height: H } = L.PROFILES[kind].viewport;
    const tag = `${W}×${H}`;
    const ctx = await L.newContext(browser, kind);
    const s = await L.openGame(ctx, url, { [L.SETTINGS_KEY]: L.SETTINGS() });
    const page = s.page;
    const fits = () => page.evaluate(() => ({ sx: document.documentElement.scrollWidth, sy: document.documentElement.scrollHeight, w: innerWidth, h: innerHeight }));
    const t = await fits();
    const newBtn = await L.rect(page, '[data-act="new"]');
    await page.screenshot({ path: L.path.join(out, `phone-title-${W}x${H}.png`) });
    check(`${tag}: the title fits with New City on screen`, t.sx <= t.w && !!newBtn && newBtn.b <= H && newBtn.h >= 40, { t, newBtn });
    await L.foundCity(s);
    await L.calm(s, 2500);
    await page.evaluate(() => window.cc.game.setSpeed(0));
    const st = await L.state(page);
    check(`${tag}: New City founds a 3×3 city`, st.region === 3 && st.N === 192 && st.owned === 1, st);
    const ui = await page.evaluate(() => {
      const vis = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return r.width > 0 ? { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), h: Math.round(r.height) } : null; };
      const tbs = [...document.querySelectorAll('.cc-tb')].filter((b) => !b.hidden && b.getBoundingClientRect().width > 0);
      return {
        desk: document.querySelector('.cc-ui').classList.contains('cc-desk'),
        keycaps: tbs.filter((b) => { const k = b.querySelector('.cc-tb-key'); return k && getComputedStyle(k).display !== 'none'; }).length,
        pop: vis('.cc-hud-pop'), funds: vis('.cc-hud-funds'), bar: vis('.cc-bar'),
        minTarget: Math.min(...tbs.map((b) => Math.min(b.getBoundingClientRect().width, b.getBoundingClientRect().height))),
        tbs: tbs.length,
      };
    });
    const f = await fits();
    const inView = (r) => !!r && r.l >= 0 && r.t >= 0 && r.r <= W && r.b <= H;
    check(`${tag}: HUD and dock on screen, no sideways scroll, no desktop layout or keycaps, toolbar targets ≥ 40 px`, !ui.desk && ui.keycaps === 0 && inView(ui.pop) && inView(ui.funds) && inView(ui.bar) && f.sx <= W && ui.tbs >= 5 && ui.minTarget >= 40, { ui, f });
    // A road by a finger drag.
    const land = await L.findLand(page, 6, 1);
    const laid = land ? await L.dragRoad(s, land, { x: land.x + 5, y: land.y }) : 0;
    check(`${tag}: a finger drag lays a road`, laid === 6, { land, laid });
    await page.evaluate(() => window.cc.game.setTool('inspect'));
    // The City report as a sheet.
    await L.tap(s, '.cc-hud-pop');
    await L.sleep(600);
    const rep = await L.rect(page, '#cc-report');
    const side = await page.evaluate(() => ({ panel: window.cc.ui.panels.current, inset: window.cc.camera.insets.right }));
    await page.screenshot({ path: L.path.join(out, `phone-report-${W}x${H}.png`) });
    check(`${tag}: the City report opens as a sheet, not a side panel`, !!rep && side.panel === null && side.inset === 0, { rep, side });
    await page.evaluate(() => window.cc.ui.ctx.modals.closeAll());
    await L.sleep(300);
    await page.evaluate(() => window.cc.ui.menu.open('main'));
    await L.sleep(500);
    const rows = await L.texts(page, '[data-act="export"], [data-act="import"], [data-act="mainmenu"]');
    check(`${tag}: the menu opens with Export, Import and Main menu`, rows.length >= 3, rows);
    await page.evaluate(() => window.cc.ui.ctx.modals.closeAll());
    // Save, reload, Continue.
    const saved = await page.evaluate(() => window.cc.game.save(true));
    const b = await L.state(page);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
    await L.sleep(800);
    const r = await L.state(page);
    await L.continueCity(s);
    const roads = land ? await page.evaluate(([x, y]) => { let n = 0; for (let k = 0; k < 6; k++) if (window.cc.game.world.tileAt(x + k, y).road) n++; return n; }, [land.x, land.y]) : 0;
    await page.screenshot({ path: L.path.join(out, `phone-city-${W}x${H}.png`) });
    check(`${tag}: after a save and a reload the same city is back with its road`, saved === true && r.name === b.name && r.tick === b.tick && roads === 6, { b, r, roads });
    check(`${tag}: no page errors`, s.errors.length === 0, s.errors);
    await ctx.close();
  }
};

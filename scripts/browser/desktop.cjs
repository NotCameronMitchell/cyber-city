// §14.5's key checks with a mouse and keyboard at 1280×800, 1440×900 and 1920×1080 (and 1024×768 for the compact
// dock), and an iPad in landscape (coarse pointer): the desktop layout, side panels docked right at their width with
// the dock and rail clear of them, the map live under a panel, Esc, tooltips at 450 ms (150 warm), keycaps on the
// 9 toolbar buttons, the ? sheet, building and Ctrl+Z with a panel open.
module.exports = async function desktop({ L, browser, url, fixture, check, out }) {
  const sizes = [
    [1280, 800],
    [1440, 900],
    [1920, 1080],
    [1024, 768],
  ];
  for (const [W, H] of sizes) {
    const tag = `${W}×${H}`;
    const ctx = await L.newContext(browser, { viewport: { width: W, height: H } });
    const s = await L.openGame(ctx, url, { [L.SAVE_KEY]: fixture('partial3.json'), [L.SETTINGS_KEY]: L.SETTINGS() });
    await L.continueCity(s);
    const page = s.page;
    await page.evaluate(() => (window.cc.game.world.funds = 1e7));
    const ui = await page.evaluate(() => {
      const root = document.querySelector('.cc-ui');
      const caps = [...document.querySelectorAll('.cc-tb')].filter((b) => !b.hidden && b.getBoundingClientRect().width > 0).map((b) => b.querySelector('.cc-tb-key')).filter((k) => k && getComputedStyle(k).display !== 'none' && k.textContent.trim());
      return { desk: root.classList.contains('cc-desk'), keycaps: caps.length, titles: document.querySelectorAll('.cc-ui [title]').length };
    });
    check(`${tag}: desktop layout with keycaps on the 9 toolbar buttons and no native title tooltips`, ui.desk && ui.keycaps === 9 && ui.titles === 0, ui);

    // A side panel: the City report, docked right at clamp(360px, 28vw, 440px), the dock and rail in the map area.
    await page.click('.cc-hud-pop');
    await L.sleep(450);
    const want = Math.round(Math.min(440, Math.max(360, W * 0.28)));
    const p = await L.rect(page, '#cc-report');
    const bar = await L.rect(page, '.cc-bar');
    const rail = await L.rect(page, '.cc-storyrail');
    const st = await page.evaluate(() => ({ panel: window.cc.ui.panels.current, inset: window.cc.camera.insets.right, compact: document.querySelector('.cc-dock').classList.contains('is-compact') }));
    // The panel floats with a small margin; the camera's right inset covers it and its margins.
    const docked = !!p && Math.abs(p.w - want) <= 1 && W - p.r <= 16 && st.panel === 'report' && st.inset >= p.w && st.inset <= p.w + 2 * (W - p.r) + 2;
    check(`${tag}: the City report docks right at ${want} px and the camera insets match`, docked, { p, st });
    check(`${tag}: the dock and rail sit in the map area, clear of the panel`, !!bar && bar.r < p.l && (!rail || rail.r < p.l), { bar, rail, panelLeft: p && p.l });
    check(`${tag}: the dock is compact only where it must be`, st.compact === W < 1280, st);
    await page.screenshot({ path: L.path.join(out, `desktop-panel-${W}x${H}.png`) });

    // The map pans, zooms and builds while the panel is open.
    const cam = () => page.evaluate(() => ({ x: window.cc.camera.x, y: window.cc.camera.y, z: window.cc.camera.zoom }));
    const c0 = await cam();
    await page.mouse.move(W * 0.3, H * 0.5);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(W * 0.3 + 120, H * 0.5 + 40, { steps: 6 });
    await page.mouse.up({ button: 'right' });
    await L.sleep(250);
    const c1 = await cam();
    await page.mouse.wheel(0, -240);
    await L.sleep(600);
    const c2 = await cam();
    const land = await L.findLand(page, 6, 1);
    let laid = 0;
    if (land) {
      await page.keyboard.press('KeyR');
      await page.evaluate(([x, y]) => window.cc.camera.centerOnTile(x, y), [land.x + 3, land.y]);
      await L.sleep(400);
      const a = await L.tileScreen(page, land.x, land.y);
      const b = await L.tileScreen(page, land.x + 5, land.y);
      await L.mouseDrag(page, a, b, 8);
      await L.sleep(300);
      if (await page.evaluate(() => !!window.cc.game.pendingConfirm)) await page.keyboard.press('Enter');
      await L.sleep(200);
      laid = await page.evaluate(([x, y]) => { let n = 0; for (let k = 0; k < 6; k++) if (window.cc.game.world.tileAt(x + k, y).road) n++; return n; }, [land.x, land.y]);
    }
    const panelStill = await page.evaluate(() => window.cc.ui.panels.current);
    check(`${tag}: with the panel open the map pans, zooms and builds a road`, (c1.x !== c0.x || c1.y !== c0.y) && c2.z !== c1.z && laid === 6 && panelStill === 'report', { c0, c1, c2, land, laid, panelStill });
    // Ctrl+Z undoes it (the Undo toast is up after a build).
    await page.keyboard.press('Control+KeyZ');
    await L.sleep(400);
    const left = await page.evaluate(([x, y]) => { let n = 0; for (let k = 0; k < 6; k++) if (window.cc.game.world.tileAt(x + k, y).road) n++; return n; }, [land.x, land.y]);
    check(`${tag}: Ctrl+Z undoes the road`, laid === 6 && left === 0, { laid, left });
    // Esc: the tool first or the panel (§14.1 order), until both are gone.
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape'), await L.sleep(150);
    const after = await page.evaluate(() => ({ panel: window.cc.ui.panels.current, tool: window.cc.game.tool, inset: window.cc.camera.insets.right }));
    check(`${tag}: Esc closes the panel and puts the tool down`, after.panel === null && after.tool === 'inspect' && after.inset === 0, after);

    // Tooltips: 450 ms on a toolbar button, 150 ms warm on the next one. Timed in the page (the last pointermove to
    // the tooltip showing), with the map's drawing paused: headless Chromium paints the canvas in software, and its
    // 100+ ms frames would be timed instead of the tooltip clock.
    await page.evaluate(() => {
      const r = window.cc.renderer;
      r.__render = r.render;
      r.render = () => {};
      const t = document.querySelector('#cc-tooltip');
      window.__tipT = [];
      new MutationObserver(() => !t.hidden && window.__tipT.push(performance.now())).observe(t, { attributes: true, attributeFilter: ['hidden'] });
      window.addEventListener('pointermove', () => (window.__moveT = performance.now()), true);
    });
    const tipAfter = async (nth) => {
      const r = await L.rect(page, '.cc-tb', nth);
      const n = await page.evaluate(() => window.__tipT.length);
      await page.mouse.move(r.x, r.y, { steps: 2 });
      await page.waitForFunction((n) => window.__tipT.length > n, n, { timeout: 3000 });
      return page.evaluate(() => Math.round(window.__tipT[window.__tipT.length - 1] - window.__moveT));
    };
    await page.mouse.move(W / 2, H / 3);
    await L.sleep(1300);
    const cold = await tipAfter(1).catch(() => -1);
    const warm = await tipAfter(2).catch(() => -1);
    const tipText = (await L.texts(page, '#cc-tooltip')).join(' ');
    await page.evaluate(() => (window.cc.renderer.render = window.cc.renderer.__render));
    check(`${tag}: a toolbar tooltip shows after 450 ± 50 ms, the next one after about 150 ms (warm)`, cold >= 400 && cold <= 520 && warm >= 100 && warm <= 220 && tipText.length > 0, { cold, warm, tipText: tipText.slice(0, 80) });
    await page.mouse.move(W / 2, H / 3);

    // The ? sheet lists the bound keys; Esc closes it.
    await page.keyboard.press('Shift+Slash');
    await L.sleep(400);
    const sheet = await page.evaluate(() => {
      const el = document.querySelector('#cc-shortcuts');
      return el && !el.closest('[hidden]') && el.getBoundingClientRect().width > 0 ? el.querySelectorAll('kbd, .cc-key, .cc-sc-key').length : -1;
    });
    const zoom0 = await page.evaluate(() => window.cc.camera.zoom);
    await page.keyboard.press('Escape');
    await L.sleep(300);
    const shut = await page.evaluate(() => window.cc.ui.panels.current);
    check(`${tag}: ? opens the shortcut sheet with its keys and does not zoom; Esc closes it`, sheet > 10 && shut === null && zoom0 === (await page.evaluate(() => window.cc.camera.zoom)), { sheet, shut });
    check(`${tag}: no page errors`, s.errors.length === 0, s.errors);
    await ctx.close();
  }

  // An iPad in landscape: a coarse pointer, so no desktop layout, panel or tooltip; a key press shows keycaps.
  {
    const ctx = await L.newContext(browser, { viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
    const s = await L.openGame(ctx, url, { [L.SAVE_KEY]: fixture('ring3.json'), [L.SETTINGS_KEY]: L.SETTINGS() });
    await L.continueCity(s);
    const before = await s.page.evaluate(() => ({ desk: document.querySelector('.cc-ui').classList.contains('cc-desk'), keys: document.querySelector('.cc-ui').classList.contains('has-keys') }));
    await L.tap(s, '.cc-hud-pop');
    await L.sleep(500);
    const panel = await s.page.evaluate(() => ({ side: window.cc.ui.panels.current, inset: window.cc.camera.insets.right, tip: !!document.querySelector('#cc-tooltip:not([hidden])') }));
    await s.page.evaluate(() => window.cc.ui.ctx.modals.closeAll());
    await s.page.keyboard.press('KeyR');
    await L.sleep(300);
    const keys = await s.page.evaluate(() => document.querySelector('.cc-ui').classList.contains('has-keys'));
    await s.page.screenshot({ path: L.path.join(out, 'desktop-ipad-landscape.png') });
    check('iPad landscape: no desktop layout, side panel or tooltip; a key press shows keycaps', !before.desk && !before.keys && panel.side === null && panel.inset === 0 && !panel.tip && keys, { before, panel, keys });
    await ctx.close();
  }
};

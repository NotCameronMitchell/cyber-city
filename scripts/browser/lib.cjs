// Shared helpers for the browser suite (scripts/browser/run.cjs). Playwright + Chromium, CommonJS, no build step.
const { chromium } = require('playwright');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SAVE_KEY = 'cybercity.save.v1';
const SETTINGS_KEY = 'cybercity.settings.v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Quiet settings for checks: no sound, rain, day/night, events or City life; Relaxed pace. */
const SETTINGS = (o = {}) => JSON.stringify({ sound: false, music: false, rain: false, dayNight: false, quality: 'high', showFps: false, events: false, storyPace: 'relaxed', cityLife: false, ...o });
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

/** Device profiles: phones get touch and a mobile viewport, PCs a mouse. deviceScaleFactor 1 for checks. */
const PROFILES = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: ANDROID_UA },
  small: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, userAgent: ANDROID_UA },
  land: { viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, userAgent: ANDROID_UA },
  pc: { viewport: { width: 1440, height: 900 } },
};

// ── The preview server ──────────────────────────────────────────────────────
let server = null;
let servedDist = null;
/** Serve a build on the port (stopping the one before): the same origin, so storage carries over. */
function serve(dist, port) {
  stopServer();
  servedDist = dist;
  const url = `http://localhost:${port}/`;
  server = spawn('npx', ['vite', 'preview', '--outDir', dist, '--port', String(port), '--strictPort'], { cwd: ROOT, stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) {
    try {
      execSync(`curl -sf -o /dev/null ${url}`);
      return url;
    } catch {
      execSync('sleep 0.25');
    }
  }
  throw new Error(`no preview server on ${url}`);
}
const serverDist = () => servedDist;
function stopServer() {
  servedDist = null;
  if (!server) return;
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {}
  server = null;
  execSync('sleep 0.5');
}

// ── Pages ───────────────────────────────────────────────────────────────────
async function newContext(browser, kind = 'phone', extra = {}) {
  const p = typeof kind === 'string' ? PROFILES[kind] : kind;
  const ctx = await browser.newContext({ deviceScaleFactor: 1, serviceWorkers: 'block', acceptDownloads: true, ...p, ...extra });
  ctx.ccTouch = !!(extra.hasTouch ?? p.hasTouch);
  return ctx;
}

/**
 * Open the game in a new page. `seed`: localStorage entries written before the first load of this tab (null: leave
 * storage as it is). `init`: an extra init script (stubs). Resolves when window.cc is up.
 */
async function openGame(ctx, url, seed = null, init = null) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => m.type() === 'error' && !/favicon|fonts\.g/.test(m.text()) && errors.push('console: ' + m.text()));
  if (init) await page.addInitScript(init);
  if (seed)
    await page.addInitScript(
      ([seed]) => {
        if (sessionStorage.getItem('cc-seeded')) return;
        localStorage.clear();
        for (const k of Object.keys(seed)) localStorage.setItem(k, seed[k]);
        sessionStorage.setItem('cc-seeded', '1');
      },
      [seed],
    );
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
  await sleep(800);
  const touch = !!ctx.ccTouch;
  return { page, errors, touch };
}

/** The visible element's box (none hidden up its tree), or null. */
const rect = (page, sel, nth = 0) =>
  page.evaluate(
    ([sel, nth]) => {
      const els = [...document.querySelectorAll(sel)].filter((e) => {
        for (let p = e; p; p = p.parentElement) if (p.hidden) return false;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
      });
      const e = els[nth];
      if (!e) return null;
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), text: (e.innerText || e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200), disabled: !!e.disabled };
    },
    [sel, nth],
  );
const texts = (page, sel) =>
  page.evaluate(
    (sel) =>
      [...document.querySelectorAll(sel)]
        .filter((e) => {
          for (let p = e; p; p = p.parentElement) if (p.hidden) return false;
          return e.getBoundingClientRect().width > 0;
        })
        .map((e) => (e.innerText || e.textContent || '').trim().replace(/\s+/g, ' ')),
    sel,
  );

/** Tap (touch) or click (mouse) the centre of a visible element, scrolling it into view first. */
async function tap(s, sel, nth = 0) {
  await s.page.evaluate(
    ([sel, nth]) => {
      const e = [...document.querySelectorAll(sel)].filter((e) => e.getBoundingClientRect().width > 0)[nth];
      if (!e) return;
      const r = e.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) e.scrollIntoView({ block: 'center' });
    },
    [sel, nth],
  );
  await sleep(120);
  const r = await rect(s.page, sel, nth);
  if (!r) throw new Error('not visible: ' + sel);
  if (s.touch) await s.page.touchscreen.tap(r.x, r.y);
  else await s.page.mouse.click(r.x, r.y);
  return r;
}

/** Answer any story card with its first choice (so it does not cover what is under test), for up to `waitMs`. */
async function calm(s, waitMs = 1500) {
  const until = Date.now() + waitMs;
  for (;;) {
    const c = await rect(s.page, '.cc-choice');
    if (c) {
      if (s.touch) await s.page.touchscreen.tap(c.x, c.y);
      else await s.page.mouse.click(c.x, c.y);
      await sleep(600);
      continue;
    }
    if (Date.now() > until) return;
    await sleep(250);
  }
}

/** Title → Continue; the game paused once the title is gone. */
async function continueCity(s) {
  await tap(s, '[data-act="continue"]');
  await s.page.waitForFunction(() => !document.querySelector('.cc-start') || document.querySelector('.cc-start').hidden || !document.querySelector('.cc-start').isConnected, null, { timeout: 15000 }).catch(() => undefined);
  await sleep(1200);
  await s.page.evaluate(() => window.cc.game.setSpeed(0));
  await calm(s);
}

/** Title → New City → (region) → Found. */
async function foundCity(s, region = null) {
  await tap(s, '[data-act="new"]');
  await sleep(500);
  if (region) await tap(s, `.cc-region-btn[data-region="${region}"]`).catch(() => undefined);
  await tap(s, '[data-act="found"]');
  await sleep(500);
  if (await rect(s.page, '#cc-confirm [data-act="ok"]')) await tap(s, '#cc-confirm [data-act="ok"]');
  await s.page.waitForFunction(() => !document.querySelector('.cc-start') || document.querySelector('.cc-start').hidden || !document.querySelector('.cc-start').isConnected, null, { timeout: 20000 });
  await sleep(1500);
}

/** Run the game at a speed for `ms` of wall time, then pause; returns the ticks run. */
async function play(s, ms, speed = 3) {
  const t0 = await s.page.evaluate((sp) => (window.cc.game.setSpeed(sp), window.cc.game.world.tick), speed);
  await sleep(ms);
  return s.page.evaluate((t0) => (window.cc.game.setSpeed(0), window.cc.game.world.tick - t0), t0);
}

/** A one-finger drag with real touch events. */
async function touchDrag(page, a, b, steps = 10) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: a.x, y: a.y, id: 1 }] });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, id: 1 }] });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}
async function mouseDrag(page, a, b, steps = 10) {
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up();
}

/** Open land nearest the camera centre: the top-left tile of a free w×h block in an owned district, or null. */
const findLand = (page, w, h) =>
  page.evaluate(
    ([w, h]) => {
      const W = window.cc.game.world;
      const cam = window.cc.camera;
      const c = cam.screenToTile(cam.width / 2, cam.height / 2);
      const ok = (x, y) => {
        if (!W.isOwned(x, y)) return false;
        const t = W.tileAt(x, y);
        return !!t && t.terrain === 0 && !t.zone && t.buildingId < 0 && !t.road && !t.ground && !t.elev;
      };
      for (let r = 0; r < W.N; r++)
        for (let dy = -r; dy <= r; dy++)
          for (let dx = -r; dx <= r; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const x0 = Math.round(c.x) + dx, y0 = Math.round(c.y) + dy;
            let good = true;
            for (let y = y0; y < y0 + h && good; y++) for (let x = x0; x < x0 + w && good; x++) if (!ok(x, y)) good = false;
            if (good) return { x: x0, y: y0 };
          }
      return null;
    },
    [w, h],
  );
const tileScreen = (page, x, y) => page.evaluate(([x, y]) => window.cc.camera.tileToScreen(x, y), [x, y]);

/** Lay a road with the Road tool by dragging on the map (touch or mouse); returns the road tiles laid. */
async function dragRoad(s, a, b) {
  await s.page.evaluate(() => window.cc.game.setTool('road'));
  await s.page.evaluate(([a]) => window.cc.camera.centerOnTile(a.x, a.y), [a]);
  await sleep(300);
  const pa = await tileScreen(s.page, a.x, a.y);
  const pb = await tileScreen(s.page, b.x, b.y);
  if (s.touch) await touchDrag(s.page, pa, pb);
  else await mouseDrag(s.page, pa, pb);
  await sleep(300);
  // A costly plan waits for ✓ (EXPANSION §7.7): accept it the way the pill's ✓ does.
  if (await s.page.evaluate(() => !!window.cc.game.pendingConfirm)) await s.page.evaluate(() => window.cc.game.confirmPending());
  await sleep(200);
  return s.page.evaluate(([a, b]) => {
    const w = window.cc.game.world;
    let n = 0;
    for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++) if (w.tileAt(x, y) && w.tileAt(x, y).road) n++;
    return n;
  }, [a, b]);
}

/** The game's state in one read. */
const state = (page) =>
  page.evaluate(() => {
    const g = window.cc.game, w = g.world;
    return { name: w.cityName, region: w.region, N: w.N, owned: w.districts.owned.length, tick: w.tick, pop: Math.round(w.stats.population), loadedVersion: w.loadedVersion, saveBlocked: g.saveBlocked, lowerDetail: g.lowerDetail };
  });
const storage = (page) => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])));

module.exports = { chromium, fs, path, ROOT, SAVE_KEY, SETTINGS_KEY, SETTINGS, PROFILES, sleep, serve, stopServer, serverDist, newContext, openGame, rect, texts, tap, calm, continueCity, foundCity, play, touchDrag, mouseDrag, findLand, tileScreen, dragRoad, state, storage };

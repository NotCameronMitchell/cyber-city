// The PWA (public/sw.js, public/manifest.webmanifest): the service worker installs and controls the page; a release
// with a new VERSION takes over on the next visit and drops the old cache (keeping the font cache); the game then
// reloads offline from the cache. The "previous release" is this build with its sw.js VERSION changed.
const { execSync } = require('child_process');

module.exports = async function pwa({ L, browser, url, port, dist, out, check }) {
  const version = (dir) => /const VERSION = '([^']+)'/.exec(L.fs.readFileSync(L.path.join(dir, 'sw.js'), 'utf8'))[1];
  const now = version(dist);
  const prevDir = L.path.join(out, 'dist-prev-sw');
  execSync(`rm -rf ${prevDir} && cp -r ${dist} ${prevDir}`);
  const swPath = L.path.join(prevDir, 'sw.js');
  L.fs.writeFileSync(swPath, L.fs.readFileSync(swPath, 'utf8').replace(/const VERSION = '[^']+'/, "const VERSION = 'previous'"));

  const ctx = await L.newContext(browser, 'pc', { serviceWorkers: 'allow' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const caches = () => page.evaluate(() => caches.keys());
  const waitCaches = async (pred) => {
    for (let i = 0; i < 80; i++) {
      const k = await caches().catch(() => []);
      if (pred(k)) return k;
      await L.sleep(250);
    }
    return caches();
  };
  // The previous release: installs, controls the page, caches the shell.
  L.serve(prevDir, port);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => undefined);
  const k1 = await waitCaches((k) => k.includes('cyber-city-previous'));
  const ctl1 = await page.evaluate(() => !!navigator.serviceWorker.controller);
  check('the service worker installs and controls the page', ctl1 && k1.includes('cyber-city-previous'), { ctl1, k1 });
  const manifest = await page.evaluate(async () => (await fetch('./manifest.webmanifest')).json());
  const icons = await page.evaluate(async (m) => Promise.all(m.icons.map(async (i) => (await fetch(i.src)).status)), manifest);
  check('the manifest installs: name, start_url, display, and every icon served', !!manifest.name && !!manifest.start_url && /fullscreen|standalone/.test(manifest.display) && icons.every((s) => s === 200), { name: manifest.name, display: manifest.display, icons });
  await page.evaluate(async () => (await caches.open('cyber-city-fonts')).put('https://fonts.gstatic.com/test.woff2', new Response('font')));
  // The new release on the same origin: the next visit installs it; it takes over and drops the old cache.
  L.serve(dist, port);
  await page.reload({ waitUntil: 'load' });
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r && r.update())).catch(() => undefined);
  const k2 = await waitCaches((k) => k.includes(`cyber-city-${now}`) && !k.includes('cyber-city-previous'));
  const sw = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    const res = await fetch(r.active.scriptURL, { cache: 'no-store' });
    return { state: r.active && r.active.state, waiting: !!r.waiting, src: /const VERSION = '([^']+)'/.exec(await res.text())[1] };
  });
  check(`release ${now} takes over: its cache is in, the previous one is gone, the font cache is kept`, k2.includes(`cyber-city-${now}`) && !k2.includes('cyber-city-previous') && k2.includes('cyber-city-fonts') && sw.state === 'activated' && !sw.waiting, { k2, sw });
  // Offline: the page reloads from the cache and the game starts.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
  await ctx.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  const offline = await page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 }).then(() => true, () => false);
  await ctx.setOffline(false);
  check('offline, the game reloads from the cache', offline, { offline });
  check('no page errors', errors.length === 0, errors);
  await ctx.close();
};

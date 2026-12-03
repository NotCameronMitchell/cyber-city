// The browser suite (docs/MEGACITY.md §13.8 "Acceptance, automated", §14.5, §3.10, §12 Step 9): Playwright with
// Chromium against a production build. Not part of `vitest run`.
//
//   npm run check:browser -- [--port 4173] [--out dir] [--dist dir] [--only a,b] [--stale-ref ref | --stale-dist dir]
//                            [--single-file dist-single/index.html] [--browser chromium|webkit|firefox]
//
// Builds the game with `vite build` into <out>/dist (or uses --dist), writes the saves it needs (fixtures.ts),
// serves the build with `vite preview` and runs the suites in order:
//   saves     v1, v2, v3 and v4 saves (3×3 and 5×5, and an envelope in SAVE_KEY) load, play, save and reload
//   transfer  §13.8: Download → Choose file (phone → PC), Copy as text → Paste text (clipboard stubbed and
//             refused), Share first on a handheld, a sandboxed frame, a 5×5 file on a handheld in lower detail
//   desktop   §14.5 at 1280×800, 1440×900, 1920×1080 and 1024×768 with a mouse; an iPad in landscape
//   phone     the phone smoke at 390×844, 360×640 and 844×390 with touch
//   pc        the desktop smoke at 1440×900: found a city, build, play, save, reload
//   terrain   the terrain golden hashes in the browser (tests/bench page, §11.2 item 17)
//   single    the single-file build (scripts/inline.mjs, or --single-file: the one `npm run build:single` wrote) from
//             file://: found, build, save, reload, Copy as text → Paste text
//   pwa       the service worker installs, a new VERSION takes over and drops the old cache, offline reload
//   stale     (only with --stale-ref or --stale-dist: a v3 build such as ca8c72e) a stale v3 build on a v4 save,
//             on an envelope mirror, and a stale New City, leave the v4 city intact and offered back
// Screenshots and results.json go to <out>. Exit code 1 if any check fails.
const { execSync } = require('child_process');
const L = require('./lib.cjs');
const { fs, path, ROOT } = L;

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const PORT = +opt('--port', 4173);
const OUT = path.resolve(opt('--out', '/tmp/cyber-city-browser'));
const ALL = ['saves', 'transfer', 'desktop', 'phone', 'pc', 'terrain', 'single', 'pwa', 'stale'];
const only = opt('--only', '') ? opt('--only').split(',') : null;
const staleRef = opt('--stale-ref', null);
let staleDist = opt('--stale-dist', null);
const engine = opt('--browser', 'chromium');
const singleFile = opt('--single-file', null);
fs.mkdirSync(OUT, { recursive: true });
const sh = (cmd) => execSync(cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] }).toString();

const results = [];
let current = '';
/** Record one check: name, pass, and what was seen. */
function check(name, ok, seen) {
  results.push({ suite: current, name, ok: !!ok, seen });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${current} · ${name}${ok ? '' : '  ' + JSON.stringify(seen).slice(0, 400)}`);
}

(async () => {
  let dist = opt('--dist', null);
  if (!dist) {
    dist = path.join(OUT, 'dist');
    console.log(`building into ${dist} …`);
    sh(`npx vite build --outDir ${dist} --emptyOutDir --logLevel warn`);
  }
  dist = path.resolve(dist);
  const fx = path.join(OUT, 'fx');
  sh(`npx esbuild scripts/browser/fixtures.ts --bundle --platform=node --format=esm --target=es2022 --log-level=warning --define:import.meta.env.DEV=false --outfile=${path.join(OUT, 'fixtures.mjs')}`);
  sh(`node ${path.join(OUT, 'fixtures.mjs')} ${fx} ${ROOT}`);
  const fixture = (name) => fs.readFileSync(path.join(fx, name), 'utf8');

  const suites = (only || ALL).filter((s) => s !== 'stale' || staleRef || staleDist || (only && only.includes('stale')));
  if (suites.includes('stale') && !staleDist) {
    if (!staleRef) throw new Error('the stale suite needs --stale-ref <git ref> or --stale-dist <dir>');
    // A worktree of the old build beside this one (sharing node_modules), built with its own vite config. Only its dist
    // is needed: the worktree is removed again (the symlink first), so no stale entry stays in the repo's worktree list.
    const wt = path.join(OUT, `wt-${staleRef}`);
    if (!fs.existsSync(wt)) sh(`git worktree add --detach ${wt} ${staleRef}`);
    const nm = path.join(wt, 'node_modules');
    try {
      if (!fs.existsSync(nm)) fs.symlinkSync(path.join(ROOT, 'node_modules'), nm);
      staleDist = path.join(OUT, `dist-${staleRef}`);
      execSync(`npx vite build --outDir ${staleDist} --emptyOutDir --logLevel warn`, { cwd: wt, stdio: 'inherit' });
    } finally {
      try {
        if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm);
      } catch {}
      try {
        sh(`git worktree remove --force ${wt}`);
      } catch (e) {
        console.warn(`could not remove the worktree ${wt}: ${e.message}`);
      }
    }
  }

  const pw = require('playwright');
  const browser = await pw[engine].launch();
  const url = L.serve(dist, PORT);
  const env = { L, browser, url, port: PORT, out: OUT, dist, staleDist, fixture, check, engine, singleFile: singleFile && path.resolve(singleFile) };
  try {
    for (const s of suites) {
      current = s;
      const t0 = Date.now();
      try {
        await require(`./${s}.cjs`)(env);
      } catch (e) {
        check('ran to the end', false, String((e && e.stack) || e).slice(0, 600));
      }
      // Suites that swap the server put the current build back.
      if (L.serverDist() !== dist) env.url = L.serve(dist, PORT);
      for (const c of browser.contexts()) await c.close().catch(() => undefined);
      console.log(`      ${s}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }
  } finally {
    await browser.close();
    L.stopServer();
  }
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ engine, dist, suites, passed: results.length - failed.length, failed: failed.length, results }, null, 1));
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed (${engine}); results and screenshots in ${OUT}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  L.stopServer();
  process.exit(1);
});

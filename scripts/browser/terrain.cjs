// §11.2 item 17 in the browser: the terrain golden hashes (tests/terrain-hash.ts: five seeds, 3×3 and 5×5) computed
// by this engine equal the ones pinned in Node. Uses the device-check page (tests/bench), opened from file:// with
// every scenario filtered out (?only=none), so only the hashes run.
const { execSync } = require('child_process');

module.exports = async function terrain({ L, browser, out, check }) {
  const dir = L.path.join(out, 'bench');
  execSync(`node tests/bench/build.mjs --out ${dir} --single`, { cwd: L.ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  const ctx = await L.newContext(browser, { viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('file://' + L.path.join(dir, 'bench.html') + '?auto=1&only=none');
  await page.waitForFunction(() => window.benchReport && window.benchReport.terrain, null, { timeout: 180000 });
  const t = await page.evaluate(() => window.benchReport.terrain);
  check(`the terrain hashes in this browser equal the pinned ones (${t.hashes.map((h) => h.join('/')).join(', ')})`, t.match === true, t);
  check('no page errors on the bench page', errors.length === 0, errors);
  await ctx.close();
};

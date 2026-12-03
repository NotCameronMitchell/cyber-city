// §3.10 in the browser: a save of every version, put where a player's browser holds it, loads from the title's
// Continue, plays, saves as v4 and loads again after a reload. v1 and v2 are real saves of the last v1 and v2 builds
// (tests/fixtures), v3 a pinned v3 save, v4 the megacity fixture on both regions, and a 5×5 save stored as a
// compressed envelope in SAVE_KEY (as a stale build's mirror restore leaves it).
module.exports = async function saves({ L, browser, url, fixture, check, out }) {
  const cases = [
    { file: 'v1-city.json', version: 1, region: 3, backup: 'cybercity.save.v1.v2' },
    { file: 'v2-city.json', version: 2, region: 3, backup: 'cybercity.save.v1.v2' },
    { file: 'v3-city.json', version: 3, region: 3, backup: 'cybercity.save.v1.v3' },
    { file: 'mega9.json', version: 4, region: 3 },
    { file: 'mega25.json', version: 4, region: 5 },
    { file: 'mega25-env.txt', version: 4, region: 5, envelope: true },
  ];
  for (const c of cases) {
    const raw = fixture(c.file);
    const name = c.envelope ? JSON.parse(raw).cityName : JSON.parse(raw).cityName;
    const ctx = await L.newContext(browser, c.region === 5 ? 'pc' : 'phone');
    const s = await L.openGame(ctx, url, { [L.SAVE_KEY]: raw, [L.SETTINGS_KEY]: L.SETTINGS() });
    const title = (await L.texts(s.page, '.cc-start-slot')).join(' ');
    await L.continueCity(s);
    const a = await L.state(s.page);
    const label = `${c.file}`;
    check(`${label}: Continue loads "${name}" as a ${c.region}×${c.region} city (title: ${title.slice(0, 60)})`, a.name === name && a.region === c.region && !a.saveBlocked && a.loadedVersion === c.version && title.includes(name), a);
    const ticks = await L.play(s, 2500);
    const saved = await s.page.evaluate(() => window.cc.game.save(true));
    const st = await L.storage(s.page);
    const main = st[L.SAVE_KEY];
    let v4 = null;
    try {
      v4 = JSON.parse(main);
    } catch {}
    check(`${label}: plays (${ticks} days) and saves as a plain v4 save`, ticks > 0 && saved === true && !!v4 && v4.version === 4 && v4.region === c.region && !v4.z, { ticks, saved, head: String(main).slice(0, 80) });
    if (c.backup) check(`${label}: the old save is kept once under ${c.backup}`, st[c.backup] === raw, Object.keys(st));
    const b = await L.state(s.page);
    await s.page.reload({ waitUntil: 'load' });
    await s.page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
    await L.sleep(800);
    // Read on the title, before Continue runs the clock again.
    const r = await L.state(s.page);
    await L.continueCity(s);
    check(`${label}: after a reload the same city is back as v4`, r.name === name && r.region === c.region && r.tick === b.tick && r.loadedVersion === 4 && r.pop === b.pop, { before: b, after: r });
    await s.page.screenshot({ path: L.path.join(out, `saves-${c.file.replace(/\W+/g, '-')}.png`) });
    check(`${label}: no page errors`, s.errors.length === 0, s.errors);
    await ctx.close();
  }
};

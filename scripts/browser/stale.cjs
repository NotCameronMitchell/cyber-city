// §3.10 against a stale build: a v3 build (such as ca8c72e, the last v3 build) served on the same origin as this one,
// so it opens the very storage a player's v4 city lives in (an old tab, an old cached service worker).
//   A  v3 on a v4 3×3 save: it blocks saving and keeps a raw copy in .future; SAVE_KEY is untouched; v4 loads it
//   B  v3 on a v4 5×5 save with an envelope mirror: the same, and the mirror is untouched
//   C  v3 on an older main save beside a v4 envelope mirror: v3 restores the mirror into SAVE_KEY and blocks; v4
//      boots the envelope in SAVE_KEY and the 5×5 city is back
//   D  a New City founded in the stale v3 build: v4's title offers the kept v4 city back, and Restore brings it back
module.exports = async function stale({ L, browser, url, port, dist, staleDist, fixture, check, out }) {
  const KEY = L.SAVE_KEY;
  const mega9 = fixture('mega9.json');
  const mega25 = fixture('mega25.json');
  const env25 = fixture('mega25-env.txt');
  const v2 = fixture('v2-city.json');
  const shot = (s, name) => s.page.screenshot({ path: L.path.join(out, `stale-${name}.png`) });
  const reload = async (s) => {
    await s.page.reload({ waitUntil: 'load' });
    await s.page.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
    await L.sleep(1200);
  };
  /** Open the stale build on this storage, look, try to save; returns the storage it leaves. */
  async function underStale(seed, kind = 'phone') {
    L.serve(staleDist, port);
    const ctx = await L.newContext(browser, kind);
    const s = await L.openGame(ctx, url, seed);
    await L.sleep(800);
    const seen = await s.page.evaluate(() => ({ blocked: !!window.cc.game.saveBlocked, name: window.cc.game.world.cityName, saved: (() => { try { return window.cc.game.save(); } catch (e) { return 'threw ' + e.message; } })() }));
    return { ctx, s, seen, st: await L.storage(s.page) };
  }
  /** Swap the server back to this build and reload the same tab. */
  async function underV4(s) {
    L.serve(dist, port);
    await reload(s);
    return { st: await L.storage(s.page), state: await L.state(s.page) };
  }

  // A
  {
    const { ctx, s, seen, st } = await underStale({ [KEY]: mega9, [L.SETTINGS_KEY]: L.SETTINGS() });
    await shot(s, 'A-v3');
    check('A: the v3 build blocks saving over a v4 3×3 save', seen.blocked && seen.saved !== true, seen);
    check('A: SAVE_KEY is untouched and .future holds a raw copy', st[KEY] === mega9 && st[KEY + '.future'] === mega9, Object.keys(st));
    const n0 = s.errors.length;
    const v = await underV4(s);
    check('A: this build loads the 3×3 city again', v.state.name === 'Megacity' && v.state.region === 3 && v.state.owned === 9 && !v.state.saveBlocked && v.st[KEY] === mega9, v.state);
    await L.continueCity(s);
    await shot(s, 'A-v4');
    check('A: no page errors in this build', s.errors.length === n0, s.errors.slice(n0));
    await ctx.close();
  }
  // B
  {
    const { ctx, s, seen, st } = await underStale({ [KEY]: mega25, [KEY + '.mirror']: env25, [L.SETTINGS_KEY]: L.SETTINGS() }, 'pc');
    await shot(s, 'B-v3');
    check('B: the v3 build blocks saving over a v4 5×5 save with an envelope mirror', seen.blocked && seen.saved !== true, seen);
    check('B: SAVE_KEY and the envelope mirror are untouched', st[KEY] === mega25 && st[KEY + '.mirror'] === env25, Object.keys(st));
    const v = await underV4(s);
    check('B: this build loads the 5×5 city again', v.state.name === 'Megacity' && v.state.region === 5 && v.state.owned === 25 && !v.state.saveBlocked, v.state);
    await ctx.close();
  }
  // C
  {
    const { ctx, s, seen, st } = await underStale({ [KEY]: v2, [KEY + '.mirror']: env25, [L.SETTINGS_KEY]: L.SETTINGS() }, 'pc');
    await shot(s, 'C-v3');
    const mainIsEnv = String(st[KEY]).includes('"z":');
    check('C: the v3 build blocks saving (it put the envelope mirror back as the newer city)', seen.blocked && seen.saved !== true, { seen, mainIsEnv, keys: Object.keys(st) });
    check('C: no city is lost: the envelope is in SAVE_KEY or the mirror, the old main save is kept', (st[KEY] === env25 || st[KEY + '.mirror'] === env25) && Object.values(st).includes(v2), { keys: Object.keys(st), mainHead: String(st[KEY]).slice(0, 60) });
    const v = await underV4(s);
    check('C: this build boots the 5×5 city from it', v.state.name === 'Megacity' && v.state.region === 5 && v.state.owned === 25 && !v.state.saveBlocked, v.state);
    await L.continueCity(s);
    await L.play(s, 1500);
    const saved = await s.page.evaluate(() => window.cc.game.save(true));
    const after = await L.storage(s.page);
    check('C: it saves as a plain v4 save again', saved === true && JSON.parse(after[KEY]).version === 4 && !JSON.parse(after[KEY]).z, { saved, head: String(after[KEY]).slice(0, 60) });
    await ctx.close();
  }
  // D
  {
    const { ctx, s, seen } = await underStale({ [KEY]: mega9, [L.SETTINGS_KEY]: L.SETTINGS() });
    // The player starts over in the stale build: New City (the game's own call, as its title's Found does).
    const founded = await s.page.evaluate(() => {
      const g = window.cc.game;
      g.newCity('Stale Town', 4242);
      // Some progress (a road and a month), so it counts as a city worth keeping when the v4 city comes back.
      const w = g.world;
      for (let y = 20; y < 44; y++) {
        let land = 0;
        for (let x = 16; x < 48; x++) if (w.tileAt(x, y).terrain === 0) land++;
        if (land === 32) {
          g.setTool('road');
          g.apply({ x: 16, y }, { x: 47, y });
          break;
        }
      }
      for (let i = 0; i < 30; i++) g.sim.step();
      return { name: g.world.cityName, blocked: !!g.saveBlocked, saved: g.save() };
    });
    const st = await L.storage(s.page);
    check('D: a New City in the stale build saves, and the v4 city stays in .future', seen.blocked && founded.name === 'Stale Town' && st[KEY + '.future'] === mega9 && JSON.parse(st[KEY]).cityName === 'Stale Town', { seen, founded, keys: Object.keys(st) });
    await shot(s, 'D-v3');
    await underV4(s);
    const kept = await L.rect(s.page, '.cc-start-kept');
    const keptText = (await L.texts(s.page, '.cc-start-kept')).join(' ');
    await shot(s, 'D-v4-title');
    check('D: this build\'s title offers the v4 city back', !!kept && /Megacity/.test(keptText), { kept, keptText });
    await L.tap(s, '.cc-start-kept [data-act="kept"]');
    await L.sleep(400);
    await L.tap(s, '#cc-confirm [data-act="ok"]');
    await L.sleep(2000);
    const back = await L.state(s.page);
    const st2 = await L.storage(s.page);
    check('D: Restore brings the v4 city back; the stale city is the previous city; .future is cleared', back.name === 'Megacity' && back.region === 3 && back.owned === 9 && st2[KEY + '.future'] === undefined && JSON.parse(st2[KEY + '.prev']).cityName === 'Stale Town', { back, keys: Object.keys(st2) });
    await shot(s, 'D-v4-restored');
    await ctx.close();
  }
};

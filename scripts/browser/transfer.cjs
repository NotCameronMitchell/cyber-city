// §13.8 "Acceptance, automated": the city transfer as players use it.
//   1 Export → Download on a phone produces a file that Import → Choose file… opens on a PC, and Replace takes it
//   2 Copy as text → Paste text round-trips with the clipboard stubbed; refused, the text box shows the text selected
//   3 navigator.canShare stubbed true puts Share first on a handheld and calls navigator.share with a text/plain File
//   4 a page framed in a sandboxed iframe without allow-downloads shows Copy as text
//   5 a 5×5 file imported on a handheld opens in lower detail with the notice
module.exports = async function transfer({ L, browser, url, fixture, check, out }) {
  const shot = (s, name) => s.page.screenshot({ path: L.path.join(out, `transfer-${name}.png`) });
  const seed = (file, o) => ({ [L.SAVE_KEY]: fixture(file), [L.SETTINGS_KEY]: L.SETTINGS(o) });
  const menu = async (s) => {
    await L.calm(s, 300);
    await s.page.evaluate(() => window.cc.ui.menu.open('main'));
    await L.sleep(600);
  };
  const openExport = async (s) => {
    await menu(s);
    await L.tap(s, '[data-act="export"]');
    await s.page.waitForSelector('#cc-export [data-act="copy"]', { timeout: 15000 });
    await L.sleep(300);
  };
  const preview = (s) => s.page.waitForSelector('#cc-import .cc-xfer-preview:not([hidden])', { timeout: 20000 });
  const replace = async (s, name) => {
    await L.tap(s, '#cc-import [data-act="replace"]');
    await L.sleep(400);
    await L.tap(s, '#cc-confirm [data-act="ok"]');
    await s.page.waitForFunction((n) => window.cc.game.world.cityName === n, name, { timeout: 30000 });
    await L.sleep(1200);
  };

  // 1 ─ Download on a phone, Choose file on a PC.
  let file = null;
  {
    const ctx = await L.newContext(browser, 'phone');
    const s = await L.openGame(ctx, url, seed('ring3.json'));
    await L.continueCity(s);
    await openExport(s);
    const buttons = await L.texts(s.page, '#cc-export .cc-dlg-foot .cc-btn');
    await shot(s, '1-phone-export');
    const [dl] = await Promise.all([s.page.waitForEvent('download', { timeout: 20000 }), L.tap(s, '#cc-export [data-act="download"]')]);
    file = L.path.join(out, dl.suggestedFilename());
    await dl.saveAs(file);
    const head = L.fs.readFileSync(file, 'utf8').split(/\r?\n/)[0];
    check('1: Export → Download on a phone writes a city file', /^lantern-reach-.*\.txt$/.test(dl.suggestedFilename()) && head.startsWith('CYBERCITY 1'), { name: dl.suggestedFilename(), head, buttons });
    check('1: no page errors (phone)', s.errors.length === 0, s.errors);
    await ctx.close();
  }
  {
    const ctx = await L.newContext(browser, 'pc');
    const s = await L.openGame(ctx, url, seed('mega9.json'));
    await L.tap(s, '[data-act="import"]');
    await L.sleep(500);
    const [chooser] = await Promise.all([s.page.waitForEvent('filechooser', { timeout: 10000 }), L.tap(s, '#cc-import [data-act="choose"]')]);
    await chooser.setFiles(file);
    await preview(s);
    const name = await L.texts(s.page, '#cc-import .cc-xfer-name');
    await shot(s, '1-pc-preview');
    await replace(s, 'Lantern Reach');
    const st = await L.state(s.page);
    const prev = await s.page.evaluate(() => window.cc.game.previousSaveInfo());
    check('1: Import → Choose file… on a PC opens it from the title, and Replace takes it', name.join('') === 'Lantern Reach' && st.region === 3 && st.owned === 3 && prev && prev.cityName === 'Megacity', { name, st, prev });
    check('1: no page errors (PC)', s.errors.length === 0, s.errors);
    await shot(s, '1-pc-imported');
    await ctx.close();
  }

  // 2 ─ Copy as text → Paste text (clipboard stubbed); refused: the text box.
  let text = null;
  {
    const ctx = await L.newContext(browser, 'phone');
    const s = await L.openGame(ctx, url, seed('partial3.json'), () => {
      window.__clip = [];
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => void window.__clip.push(t) }, configurable: true });
    });
    await L.continueCity(s);
    await openExport(s);
    await L.tap(s, '#cc-export [data-act="copy"]');
    await L.sleep(500);
    text = await s.page.evaluate(() => window.__clip[0] || null);
    check('2: Copy as text puts the city file on the clipboard', !!text && text.startsWith('CYBERCITY 1'), { len: text && text.length, toasts: await L.texts(s.page, '.cc-toast') });
    await ctx.close();
  }
  {
    const ctx = await L.newContext(browser, 'pc');
    const s = await L.openGame(ctx, url, seed('ring3.json'));
    await L.continueCity(s);
    await menu(s);
    await L.tap(s, '[data-act="import"]');
    await L.tap(s, '#cc-import [data-act="paste"]');
    await s.page.fill('#cc-import .cc-xfer-paste textarea', String(text));
    await L.tap(s, '#cc-import [data-act="open-text"]');
    await preview(s);
    await replace(s, 'Partial Bay');
    const st = await L.state(s.page);
    check('2: Paste text opens it and Replace takes it', st.name === 'Partial Bay' && st.owned === 3, st);
    // One changed character: the alert line, nothing changes.
    await menu(s);
    await L.tap(s, '[data-act="import"]');
    await L.tap(s, '#cc-import [data-act="paste"]');
    const i = text.indexOf('\n', text.indexOf('\n') + 1) + 40;
    const bad = text.slice(0, i) + (text[i] === 'A' ? 'B' : 'A') + text.slice(i + 1);
    await s.page.fill('#cc-import .cc-xfer-paste textarea', bad);
    await L.tap(s, '#cc-import [data-act="open-text"]');
    await s.page.waitForSelector('#cc-import .cc-xfer-error:not([hidden])', { timeout: 10000 });
    const err = await L.texts(s.page, '#cc-import .cc-xfer-error');
    check('2: a damaged paste shows the alert line and changes nothing', err.join('').length > 0 && (await L.state(s.page)).name === 'Partial Bay', err);
    await ctx.close();
  }
  {
    const ctx = await L.newContext(browser, 'phone');
    const s = await L.openGame(ctx, url, seed('ring3.json'), () => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new DOMException('no', 'NotAllowedError')) }, configurable: true });
    });
    await L.continueCity(s);
    await openExport(s);
    await L.tap(s, '#cc-export [data-act="copy"]');
    await L.sleep(600);
    const box = await L.rect(s.page, '#cc-export .cc-xfer-box textarea');
    const sel = await s.page.evaluate(() => {
      const t = document.querySelector('#cc-export .cc-xfer-box textarea');
      return t ? { len: t.value.length, selected: t.selectionEnd - t.selectionStart, head: t.value.slice(0, 11) } : null;
    });
    await shot(s, '2-refused-box');
    check('2: the clipboard refused shows the text box with the file selected', !!box && sel && sel.head === 'CYBERCITY 1' && sel.selected === sel.len, { box, sel });
    await ctx.close();
  }

  // 3 ─ Share first on a handheld.
  {
    const ctx = await L.newContext(browser, 'phone');
    const s = await L.openGame(ctx, url, seed('ring3.json'), () => {
      window.__shared = [];
      navigator.canShare = (d) => !!(d && d.files && d.files.length);
      navigator.share = async (d) => void window.__shared.push({ n: d.files.length, type: d.files[0].type, name: d.files[0].name, size: d.files[0].size });
    });
    await L.continueCity(s);
    await openExport(s);
    const first = await s.page.evaluate(() => {
      const b = document.querySelector('#cc-export .cc-dlg-foot .cc-btn');
      return b && b.getAttribute('data-act');
    });
    await L.tap(s, '#cc-export [data-act="share"]');
    await L.sleep(600);
    const calls = await s.page.evaluate(() => window.__shared);
    await shot(s, '3-share-first');
    check('3: Share is first on a handheld and shares one text/plain File', first === 'share' && calls.length === 1 && calls[0].type.startsWith('text/plain') && /^lantern-reach-/.test(calls[0].name), { first, calls });
    await ctx.close();
  }

  // 4 ─ A sandboxed frame without allow-downloads.
  {
    const ctx = await L.newContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(url + 'manifest.webmanifest');
    await page.setContent(`<iframe id="f" sandbox="allow-scripts allow-same-origin" src="${url}" style="width:1260px;height:780px;border:0"></iframe>`);
    const frame = await (await page.waitForSelector('#f')).contentFrame();
    await frame.waitForFunction(() => !!window.cc && !!window.cc.game, null, { timeout: 60000 });
    await frame.evaluate(() => window.cc.ui.transfer.openExport());
    await frame.waitForSelector('#cc-export [data-act="copy"]', { timeout: 15000 });
    const seen = await frame.evaluate(() => ({
      buttons: [...document.querySelectorAll('#cc-export .cc-dlg-foot .cc-btn')].filter((b) => !b.hidden && b.getBoundingClientRect().width > 0).map((b) => b.getAttribute('data-act')),
      note: [...document.querySelectorAll('#cc-export .cc-xfer-note')].filter((e) => !e.closest('[hidden]')).map((e) => e.textContent.trim()),
    }));
    await page.screenshot({ path: L.path.join(out, 'transfer-4-framed.png') });
    check('4: a sandboxed frame shows Copy as text', seen.buttons.includes('copy'), seen);
    await ctx.close();
  }

  // 5 ─ A 5×5 file on a handheld: lower detail and its notice.
  {
    const ctx = await L.newContext(browser, 'pc');
    const s = await L.openGame(ctx, url, seed('mega25.json', { lowerDetail: false }));
    await L.continueCity(s);
    await s.page.evaluate(() => window.cc.ui.transfer.openExport());
    await s.page.waitForSelector('#cc-export [data-act="copy"]', { timeout: 15000 });
    const five = await s.page.evaluate(() => window.cc.ui.transfer.exFile_.text);
    L.fs.writeFileSync(L.path.join(out, 'five.cybercity.txt'), five);
    await ctx.close();
  }
  {
    const ctx = await L.newContext(browser, 'phone');
    const s = await L.openGame(ctx, url, seed('mega9.json'));
    await L.continueCity(s);
    await menu(s);
    await L.tap(s, '[data-act="import"]');
    const [chooser] = await Promise.all([s.page.waitForEvent('filechooser'), L.tap(s, '#cc-import [data-act="choose"]')]);
    await chooser.setFiles(L.path.join(out, 'five.cybercity.txt'));
    await preview(s);
    const lines = await L.texts(s.page, '#cc-import .cc-xfer-line');
    await L.tap(s, '#cc-import [data-act="replace"]');
    await L.sleep(400);
    await L.tap(s, '#cc-confirm [data-act="ok"]');
    await s.page.waitForFunction(() => window.cc.game.world.region === 5, null, { timeout: 40000 });
    await L.sleep(1500);
    // The notice is a plain toast: under the milestone banners this fixture's city crosses on load it waits up to
    // QUIET_MAX_MS (5 s, feedback.ts) and then shows.
    await s.page
      .waitForFunction(() => [...document.querySelectorAll('.cc-toast')].some((e) => /lower detail/i.test(e.textContent || '')), null, { timeout: 12000 })
      .catch(() => undefined);
    const st = await L.state(s.page);
    const toasts = await L.texts(s.page, '.cc-toast');
    await shot(s, '5-five-handheld');
    check('5: a 5×5 file on a handheld says lower detail in the preview and opens in lower detail with the notice', st.region === 5 && st.lowerDetail === true && lines.some((l) => /lower detail/.test(l)) && toasts.some((t) => /lower detail/i.test(t)), { st, lines, toasts });
    check('5: no page errors', s.errors.length === 0, s.errors);
    await ctx.close();
  }
};

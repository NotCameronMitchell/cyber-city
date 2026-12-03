// Step 9 review fixes (S9fix): a story message banner waits while the City map is open (it covered the district sheet);
// plain toasts wait while a milestone or moment banner shows (they printed over it); the Tarmac repeats list only the
// perks and hazards they get (no apron lease, no apron families); tips say "Click" with a mouse and the frame tip names
// the district that has the frames. The month-parts gap (settleMonth) is in month-parts.test.ts.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DISTRICTS, districtLines } from '../src/game/config';
import { slotRect } from '../src/game/districts/slots';
import { Game } from '../src/game/game';
import type { Region } from '../src/game/types';
import { World } from '../src/game/world';
import { QUIET_MAX_MS, Toasts } from '../src/ui/feedback';
import { StoryUI } from '../src/ui/story/storyUI';
import { TIPS, Tips, tipText } from '../src/ui/tips';

const SRC = import.meta.glob(['../src/ui/ui.ts', '../src/ui/story/storyUI.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

// ── A tiny fake DOM (as review-ui.test.ts): enough for h(), classes, hidden, append/remove ──

interface FakeEl {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  offsetWidth: number;
  parent: FakeEl | null;
  children: FakeEl[];
  attrs: Record<string, string>;
  dataset: Record<string, string>;
  classList: { add(c: string): void; remove(c: string): void; contains(c: string): boolean; toggle(c: string, on?: boolean): void };
  style: { setProperty(k: string, v: string): void };
  setAttribute(k: string, v: string): void;
  append(...c: (FakeEl | string)[]): void;
  prepend(...c: (FakeEl | string)[]): void;
  remove(): void;
  addEventListener(): void;
}

function fakeEl(tag: string): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    offsetWidth: 0,
    parent: null,
    children: [],
    attrs: {},
    dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
    },
    style: { setProperty: () => undefined },
    setAttribute(k, v) {
      if (k === 'hidden') el.hidden = true;
      el.attrs[k] = v;
    },
    append(...c) {
      for (const x of c)
        if (typeof x !== 'string') {
          x.parent = el;
          el.children.push(x);
        }
    },
    prepend(...c) {
      for (const x of c)
        if (typeof x !== 'string') {
          x.parent = el;
          el.children.unshift(x);
        }
    },
    remove() {
      if (!el.parent) return;
      const i = el.parent.children.indexOf(el);
      if (i >= 0) el.parent.children.splice(i, 1);
      el.parent = null;
    },
    addEventListener: () => undefined,
  };
  return el;
}

/** Every text and markup under a fake element, depth first (the fake tree has parent links: no JSON). */
function textOf(el: FakeEl): string {
  return [el.textContent, el.innerHTML, ...el.children.map(textOf)].join(' ');
}

const g0 = globalThis as Record<string, unknown>;
const saved = { document: g0.document, window: g0.window };
beforeAll(() => {
  g0.document = { createElement: (tag: string) => fakeEl(tag) };
  g0.window = globalThis;
});
afterAll(() => {
  g0.document = saved.document;
  g0.window = saved.window;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Issue 1: the story banner and the City map ──

/** The parts of StoryUI that queueBanner, parkBanner and the deferred banner read, on a bare prototype instance. */
interface BannerProbe {
  held: boolean;
  card: { isOpen: boolean };
  title: { isOpen: boolean };
  sheet: string | null;
  charter: { isOpen: boolean };
  ending: { isOpen: boolean };
  banner: { isOpen: boolean; id: string | null; hide(instant: boolean): void };
  bannerWaiting: string | null;
  mapOpen: () => boolean;
  showBanner(id: string): void;
  queueBanner(id: string): void;
  parkBanner(): void;
}

function bannerProbe(map: { open: boolean }): { ui: BannerProbe; shown: string[] } {
  const shown: string[] = [];
  const ui = Object.create(StoryUI.prototype) as BannerProbe;
  const banner = { id: null as string | null, get isOpen() { return this.id !== null; }, hide(_instant: boolean) { this.id = null; } };
  Object.assign(ui, {
    held: false,
    card: { isOpen: false },
    title: { isOpen: false },
    sheet: null,
    charter: { isOpen: false },
    ending: { isOpen: false },
    banner,
    bannerWaiting: null,
    mapOpen: () => map.open,
    showBanner: (id: string) => {
      shown.push(id);
      banner.id = id;
    },
  });
  return { ui, shown };
}

describe('S9fix 1: a story message banner never covers the City map', () => {
  it('a message arriving while the map is open waits (bannerWaiting), and shows as before with the map closed', () => {
    const map = { open: true };
    const { ui, shown } = bannerProbe(map);
    ui.queueBanner('m1');
    expect(shown).toEqual([]);
    expect(ui.bannerWaiting).toBe('m1');
    map.open = false;
    ui.bannerWaiting = null;
    ui.queueBanner('m2');
    expect(shown).toEqual(['m2']);
  });

  it('opening the map parks a banner on screen: it hides and waits to show again', () => {
    const map = { open: false };
    const { ui, shown } = bannerProbe(map);
    ui.queueBanner('m1');
    expect(shown).toEqual(['m1']);
    map.open = true;
    ui.parkBanner();
    expect(ui.banner.isOpen).toBe(false);
    expect(ui.bannerWaiting).toBe('m1');
    // Nothing on screen: parking again is a no-op and keeps the waiting id.
    ui.parkBanner();
    expect(ui.bannerWaiting).toBe('m1');
  });

  it('the deferred banner and the re-cue both check the map (source: update() reads mapOpen in both branches)', () => {
    const src = SRC['../src/ui/story/storyUI.ts'];
    const update = src.slice(src.indexOf('  update(dt: number): void {'));
    expect(update).toMatch(/this\.bannerWaiting && [^\n]*!this\.mapOpen\(\)/);
    expect(update).toMatch(/this\.ctx\.modals\.depth > 0 \|\| this\.mapOpen\(\)/);
    const ui = SRC['../src/ui/ui.ts'];
    expect(ui).toContain('this.story.mapOpen = () => this.cityMap.isOpen;');
    expect(ui).toMatch(/if \(open\) \{[\s\S]{0,200}this\.story\.parkBanner\(\);/);
  });
});

// ── Issue 2: toasts under a milestone or moment banner ──

describe('S9fix 2: plain toasts wait while a milestone banner shows', () => {
  const live = (t: Toasts) => (t.el as unknown as FakeEl).children;
  const isQuiet = (t: Toasts) => (t.el as unknown as FakeEl).classList.contains('is-quiet');

  it('a plain toast waits for the banner and comes out after it, in order; duplicates fold as before', () => {
    vi.useFakeTimers();
    const toasts = new Toasts();
    let banner = true;
    toasts.quiet = () => banner;
    toasts.push('Power out in Old Tower', 'good');
    toasts.push('Street ×4', 'info');
    toasts.push('Street ×4', 'info');
    expect(live(toasts)).toHaveLength(0);
    toasts.flush();
    expect(live(toasts)).toHaveLength(0);
    expect(isQuiet(toasts)).toBe(true);
    banner = false;
    toasts.flush();
    expect(isQuiet(toasts)).toBe(false);
    const texts = live(toasts).map(textOf);
    expect(texts).toHaveLength(2);
    expect(texts.join('|')).toMatch(/Power out in Old Tower[\s\S]*\|[\s\S]*Street ×4/);
  });

  it('errors and toasts with a button (Undo, Watch) still show under the banner; the plain ones step back into the queue', () => {
    vi.useFakeTimers();
    const toasts = new Toasts();
    toasts.hooks = { run: () => undefined, alive: () => true, left: () => 10 };
    toasts.push('Plain before the banner', 'info');
    expect(live(toasts)).toHaveLength(1);
    let banner = true;
    toasts.quiet = () => banner;
    toasts.push('Not enough credits', 'error');
    toasts.push('Street ×12', 'info', { id: 'undo', label: 'Undo', sec: 10 });
    toasts.push('Plain under the banner', 'info');
    expect(live(toasts)).toHaveLength(3);
    toasts.flush();
    // The plain toast already on screen leaves the stack (it waits, it does not time out unseen); Undo and the error stay.
    expect(isQuiet(toasts)).toBe(true);
    const under = live(toasts).map(textOf).join('|');
    expect(under).not.toContain('Plain');
    expect(under).toContain('Street ×12');
    expect(under).toContain('Not enough credits');
    // Ten seconds of banner time would have timed the plain toast out had it stayed on screen hidden.
    vi.advanceTimersByTime(3000);
    banner = false;
    toasts.flush();
    // Both plain toasts come out after the banner, oldest first; the stack keeps three and Undo stays.
    const after = live(toasts).map(textOf).join('|');
    expect(after).toMatch(/Plain before the banner[\s\S]*\|[\s\S]*Plain under the banner/);
    expect(after).toContain('Street ×12');
    expect(live(toasts)).toHaveLength(3);
  });

  it('a run of banners holds plain toasts for at most QUIET_MAX_MS, then lets them out (a load that crosses many milestones)', () => {
    vi.useFakeTimers();
    const toasts = new Toasts();
    let t = 0;
    toasts.now = () => t;
    toasts.quiet = () => true; // banner after banner
    toasts.push('Big city, small screen: lower detail is on', 'info');
    toasts.flush();
    expect(live(toasts)).toHaveLength(0);
    t = QUIET_MAX_MS - 1;
    toasts.flush();
    expect(live(toasts)).toHaveLength(0);
    t = QUIET_MAX_MS;
    toasts.flush();
    expect(live(toasts).map(textOf).join('|')).toContain('lower detail is on');
    // It stays out while the same run of banners goes on (no step back again), and new toasts show at once.
    t += 2000;
    toasts.flush();
    toasts.push('Street ×3', 'info');
    expect(live(toasts)).toHaveLength(2);
  });

  it('held (a card) still wins over quiet: nothing plain comes out until both are clear', () => {
    vi.useFakeTimers();
    const toasts = new Toasts();
    let held = true;
    let banner = true;
    toasts.held = () => held;
    toasts.quiet = () => banner;
    toasts.push('A', 'info');
    toasts.flush();
    expect(live(toasts)).toHaveLength(0);
    held = false;
    toasts.flush();
    expect(live(toasts)).toHaveLength(0);
    banner = false;
    toasts.flush();
    expect(live(toasts)).toHaveLength(1);
  });

  it('the banner hook is the milestone banner (ui.ts); no CSS hides a toast (nothing times out unseen)', async () => {
    expect(SRC['../src/ui/ui.ts']).toContain('this.toasts.quiet = () => this.banner.isShowing;');
    // CSS comes back empty through Vite's ?raw in vitest: read the file (as s9-ui.test.ts does).
    const fsName = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsName)) as { readFileSync(p: URL, enc: string): string };
    expect(fs.readFileSync(new URL('../src/ui/ui.css', import.meta.url), 'utf8')).not.toContain('is-quiet');
    expect(QUIET_MAX_MS).toBeGreaterThanOrEqual(4600); // one banner's span
  });
});

// ── Issue 3: the Tarmac repeats' perk and hazard lines ──

/** A generated world of `region` with a Tarmac slot of `variant` and a Game on it; null if no seed up to 400 has one. */
function tarmacCity(variant: number, region: Region = 5): { g: Game; s: number } | null {
  for (let seed = 1; seed <= 400; seed++) {
    const w = World.generate(seed * 7919, 'Tarmac', undefined, region);
    for (let s = 0; s < region * region; s++)
      if (w.districts.kinds[s] === 'tarmac' && w.variantOf(s) === variant) {
        const g = new Game();
        expect(g.restore(JSON.parse(JSON.stringify(w.serialize())))).toBe(true);
        return { g, s };
      }
  }
  return null;
}

describe('S9fix 3: the Tarmac repeats list only what they get', () => {
  const lease = /lease the apron/i;
  const families = /families live on the apron/i;

  it('districtLines: Tarmac Reach keeps the apron lease and families; Cargo Fields and Windmark Strip have neither', () => {
    const def = DISTRICTS.tarmac;
    const v0 = districtLines(def, 0);
    expect(v0.perks.some((p) => lease.test(p))).toBe(true);
    expect(v0.hazards.some((h) => families.test(h))).toBe(true);
    expect(def.variants.map((v) => v.name)).toEqual(['Cargo Fields', 'Windmark Strip']);
    for (let v = 1; v <= def.variants.length; v++) {
      const l = districtLines(def, v);
      expect(l.perks.some((p) => lease.test(p))).toBe(false);
      expect(l.hazards.some((h) => families.test(h))).toBe(false);
      // What they do get (the kind's mods apply to every variant): cheaper roads, the Airport discount, the wind.
      expect(l.perks).toEqual(['Roads 30% cheaper', 'Second Airport site, 25% off']);
      expect(l.hazards).toEqual(['Windswept: land value −3%']);
    }
  });

  it('every other repeat keeps its kind lines (no other variant overrides them)', () => {
    for (const def of Object.values(DISTRICTS))
      for (let v = 1; v <= def.variants.length; v++) {
        if (def.kind === 'tarmac') continue;
        expect(def.variants[v - 1].perks).toBeUndefined();
        expect(districtLines(def, v)).toEqual({ perks: def.perks, hazards: def.hazards });
      }
  });

  it.each([1, 2])('the City map sheet and the locked-tile preview of a Tarmac repeat (variant %i) show its own lines', (variant) => {
    const c = tarmacCity(variant);
    expect(c).not.toBeNull();
    const { g, s } = c!;
    const view = g.districtView().slots[s];
    expect(view.name).toBe(DISTRICTS.tarmac.variants[variant - 1].name);
    if (view.state !== 'notOpen') {
      expect(view.perks.some((p) => lease.test(p))).toBe(false);
      expect(view.hazards.some((h) => families.test(h))).toBe(false);
      expect(view.perks.length).toBe(2);
    }
    const r = slotRect(g.world, s);
    const info = g.getTileInfo((r.x0 + r.x1) >> 1, (r.y0 + r.y1) >> 1)!;
    const notes = (info.notes ?? []).map((n) => n.text);
    expect(notes.some((n) => lease.test(n))).toBe(false);
    expect(notes.some((n) => families.test(n))).toBe(false);
    expect(notes).toContain('+ Roads 30% cheaper');
    expect(notes).toContain('! Windswept: land value −3%');
  });

  it('Tarmac Reach itself still shows the lease and the families on its sheet and preview', () => {
    const c = tarmacCity(0);
    expect(c).not.toBeNull();
    const { g, s } = c!;
    const r = slotRect(g.world, s);
    const notes = (g.getTileInfo((r.x0 + r.x1) >> 1, (r.y0 + r.y1) >> 1)!.notes ?? []).map((n) => n.text);
    expect(notes.some((n) => lease.test(n))).toBe(true);
    expect(notes.some((n) => families.test(n))).toBe(true);
  });
});

// ── Issue 4: tip wording on a PC and for a Skeleton Row repeat ──

describe('S9fix 4: tips read right with a mouse and name the frames district', () => {
  it('touch keeps Appendix A word for word; a mouse reads "Click" / "click" for "Tap" / "tap"', () => {
    const tapped = (Object.keys(TIPS) as (keyof typeof TIPS)[]).filter((id) => /\btap\b/i.test(TIPS[id].text));
    expect(tapped.length).toBeGreaterThan(0);
    for (const id of tapped) {
      expect(tipText(id)).toBe(TIPS[id].text);
      const pc = tipText(id, { mouse: true });
      expect(pc).not.toMatch(/\btap\b/i);
      expect(pc).toMatch(/\bclick\b/i);
      // Only the verb changes.
      expect(pc.replace(/\bClick\b/g, 'Tap').replace(/\bclick\b/g, 'tap')).toBe(TIPS[id].text);
    }
    // Words that merely contain "tap" (none today, but "tapestry", "Taproom") are left alone.
    expect('Taproom tap'.replace(/\btap\b/g, 'click')).toBe('Taproom click');
  });

  it('the frame tip names the district whose frames they are (Halfway Towers, Concrete Grove), Skeleton Row by default', () => {
    expect(TIPS.frame.text).toContain("Skeleton Row's");
    expect(tipText('frame')).toBe(TIPS.frame.text);
    expect(tipText('frame', { frames: 'Skeleton Row' })).toBe(TIPS.frame.text);
    for (const v of DISTRICTS.skeleton.variants) {
      const t = tipText('frame', { frames: v.name });
      expect(t).not.toContain('Skeleton Row');
      expect(t).toContain(v.name.endsWith('s') ? `${v.name}'` : `${v.name}'s`);
    }
    expect(tipText('frame', { frames: 'Halfway Towers' })).toContain("Halfway Towers' ");
  });

  it('Tips.show("frame", name) and Tips.mouse reach the line on screen', () => {
    const slot = fakeEl('div');
    const tips = new Tips(slot as unknown as HTMLElement, () => false);
    tips.mouse = true;
    tips.show('frame', 'Halfway Towers');
    for (let i = 0; i < 40 && tips.showing !== 'frame'; i++) tips.update(0.25);
    expect(tips.showing).toBe('frame');
    const text = textOf(slot);
    expect(text).toContain("Halfway Towers'");
    expect(text).not.toContain('Skeleton Row');
    if (/\btap\b/i.test(TIPS.frame.text)) expect(text).not.toMatch(/\bTap\b/);
  });
});

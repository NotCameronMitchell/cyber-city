// Step 9 (MEGACITY §12) cross-package UI fixes from the carry list, each behaviour change with a check here:
//
// - carry 52: a mouse on the desktop layout never drags COMMS (nor the sheet, nor the card) shut; touch still swipes.
// - carry 54: toasts move below an open modal dialog (or over its foot when it fills the height), never over its head.
// - carry 50: the FPS readout prints the life items' ms when the renderer is wired (main.ts).
// - carry 51: Renderer.dropCaches lets go of the ground chunks, the atlas and the parcel cache before a big world swap.
// - carry 20: the canvas mock has createImageData; lower detail's atlas budget reads LOW_DETAIL.atlasMaxMB.
// - carry 29: on a short landscape phone the coach card steps aside while a milestone or moment banner shows.
//
// The read-from hint (carry 53) is checked with the other side-panel rules in tests/desktop-ui.test.ts.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOW_DETAIL } from '../src/game/config';
import { Game } from '../src/game/game';
import { Camera } from '../src/render/camera';
import { atlasBudgetBytes } from '../src/render/districts';
import { Renderer } from '../src/render/renderer';
import { fpsLine, MilestoneBanner, toastShift } from '../src/ui/feedback';
import { mouseOnDesk, swipeDown } from '../src/ui/story/gesture';
import { installCanvasMock, mockContext, mockStats } from './canvas-mock';

const SRC = import.meta.glob('../src/ui/story/{comms,sheet,storyCard}.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const UI_TS = import.meta.glob('../src/ui/ui.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

// ── carry 52: the swipe on the desktop layout ───────────────────────────────

/** A stand-in element that keeps its pointer listeners (Node has no DOM). */
class FakeEl {
  readonly style: Record<string, string> = {};
  private readonly on = new Map<string, ((e: unknown) => void)[]>();
  addEventListener(type: string, fn: (e: unknown) => void): void {
    this.on.set(type, [...(this.on.get(type) ?? []), fn]);
  }
  setPointerCapture(): void {}
  fire(type: string, e: object): void {
    for (const fn of this.on.get(type) ?? []) fn({ preventDefault() {}, button: 0, pointerId: 1, target: this, ...e });
  }
  drag(pointerType: string, dy: number): void {
    this.fire('pointerdown', { pointerType, clientX: 100, clientY: 100 });
    for (let k = 1; k <= 6; k++) this.fire('pointermove', { pointerType, clientX: 100, clientY: 100 + (dy * k) / 6 });
    this.fire('pointerup', { pointerType, clientX: 100, clientY: 100 + dy });
  }
}

describe('carry 52: a mouse never drags a story surface shut on the desktop layout', () => {
  it('mouseOnDesk: only a mouse, only on the desktop layout', () => {
    expect(mouseOnDesk({ pointerType: 'mouse' }, true)).toBe(true);
    expect(mouseOnDesk({ pointerType: 'touch' }, true)).toBe(false);
    expect(mouseOnDesk({ pointerType: 'pen' }, true)).toBe(false);
    expect(mouseOnDesk({ pointerType: 'mouse' }, false)).toBe(false);
  });

  it('a swipe guarded by it: the desk mouse drag does nothing; touch (and a phone mouse) still dismiss', () => {
    vi.stubGlobal('window', { setTimeout: () => 0 });
    try {
      for (const [desk, pointerType, closes] of [
        [true, 'mouse', false],
        [true, 'touch', true],
        [false, 'mouse', true],
        [false, 'touch', true],
      ] as const) {
        const el = new FakeEl();
        let closed = 0;
        swipeDown(el as unknown as HTMLElement, { canStart: (_t, e) => !mouseOnDesk(e, desk), onSwipe: () => closed++, threshold: 90 });
        el.drag(pointerType, 160);
        expect([desk, pointerType, closed]).toEqual([desk, pointerType, closes ? 1 : 0]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('COMMS, the story sheet and the story card all guard their swipe with it', () => {
    const files = Object.entries(SRC);
    expect(files.length).toBe(3);
    for (const [f, src] of files) {
      const swipe = src.slice(src.indexOf('swipeDown(this.el'));
      expect(swipe.slice(0, 400), f).toMatch(/mouseOnDesk\(e, /);
    }
  });
});

// ── carry 54: toasts below an open dialog ───────────────────────────────────

describe('carry 54: toasts never cover an open dialog head', () => {
  // Under the pill at the top of a 390×844 phone: the column's centre line and its widest toast.
  const toasts = { top: 60, height: 48, centre: 195, width: 340 };
  const box = (top: number, bottom: number, left = 20, right = 370) => ({ top, bottom, left, right });

  it('toasts that clear the dialog stay where they are', () => {
    expect(toastShift(toasts, box(200, 600), 390, 844)).toEqual({ dx: 0, dy: 0 });
    expect(toastShift({ ...toasts, height: 0 }, box(20, 820), 390, 844)).toEqual({ dx: 0, dy: 0 }); // nothing showing
    // A PC: a narrow dialog the toasts already pass beside.
    expect(toastShift({ top: 70, height: 48, centre: 300, width: 300 }, box(20, 880, 600, 1040), 1440, 900)).toEqual({ dx: 0, dy: 0 });
  });

  it('a centred dialog over them: the toasts go just below it', () => {
    // A Grow confirm, 300 px tall, centred on 844.
    expect(toastShift({ ...toasts, top: 280 }, box(272, 572), 390, 844)).toEqual({ dx: 0, dy: 572 + 8 - 280 });
    // Settings, tall but not full height: below it.
    const s = toastShift(toasts, box(40, 700), 390, 844);
    expect(s.dx).toBe(0);
    expect(toasts.top + s.dy).toBe(708);
  });

  it('a dialog that fills the height on a phone (390×844, 844×390): over its foot, never its head', () => {
    for (const [d, w, h] of [
      [box(14, 830), 390, 844],
      [box(14, 376, 202, 642), 844, 390],
    ] as const) {
      const s = toastShift({ ...toasts, centre: w / 2 }, d, w, h);
      const top = toasts.top + s.dy;
      expect(s.dx).toBe(0);
      expect(top + toasts.height).toBe(d.bottom - 8);
      expect(top).toBeGreaterThan(d.top + 120); // well clear of the title row and its close button
    }
  });

  it('a dialog that fills the height on a PC (1440×900): beside it, at the same height', () => {
    const t = { top: 70, height: 40, centre: 720, width: 330 };
    const d = box(26, 873, 500, 940);
    const s = toastShift(t, d, 1440, 900);
    expect(s.dy).toBe(0);
    expect(t.centre + s.dx - t.width / 2).toBe(940 + 8);
    expect(t.centre + s.dx + t.width / 2).toBeLessThanOrEqual(1440 - 8);
    // 1024×768: no room beside a 440 px dialog for a 330 px toast on the right, but there is on neither side: the foot.
    const n = toastShift({ ...t, centre: 512 }, box(20, 760, 292, 732), 1024, 768);
    expect(n.dx).toBe(0);
    expect(70 + n.dy + 40).toBe(752);
  });
});

// ── carry 50: the FPS readout's life line ───────────────────────────────────

describe('carry 50: the FPS readout prints the life items when the renderer is wired', () => {
  it('without the renderer the line is as it was', () => {
    expect(fpsLine(58, 21.4, 0)).toBe('58 FPS · 21ms');
    expect(fpsLine(58, 21.4, 16)).toBe('58 FPS · 21ms · resting 16');
  });

  it('with it: the life total and the heaviest item, each in ms', () => {
    const line = fpsLine(60, 17, 0, { crowds: 0.31, weather: 0.22, boats: 0.05, cityLife: 0.1 });
    expect(line).toBe('60 FPS · 17ms · life 0.68ms (crowds 0.31)');
    expect(fpsLine(60, 17, 0, { crowds: 0, weather: 0, boats: 0, cityLife: 0 })).toBe('60 FPS · 17ms · life 0.00ms');
  });
});

// ── carry 51 and 20: render caches ──────────────────────────────────────────

let uninstall: () => void = () => {};
beforeAll(() => {
  uninstall = installCanvasMock();
});
afterAll(() => uninstall());

describe('carry 51: the renderer lets go of its caches before a big world swap', () => {
  it('dropCaches empties the ground chunks and the atlas; the next frame paints again, cleanly', () => {
    const g = new Game();
    g.newCity('Room Bay', 12, 3);
    const canvas = document.createElement('canvas');
    canvas.width = 390;
    canvas.height = 844;
    const cam = new Camera(g.world.N);
    const r = new Renderer(canvas, g, cam);
    r.resize();
    let t = 0;
    for (let k = 0; k < 8; k++) r.render(1 / 60, (t += 16));
    const inner = r as unknown as { ground: { chunks: Map<unknown, unknown> }; atlas: { bytes: number } };
    expect(inner.ground.chunks.size).toBeGreaterThan(0);
    r.dropCaches();
    expect(inner.ground.chunks.size).toBe(0);
    expect(inner.atlas.bytes).toBe(0);
    for (let k = 0; k < 8; k++) r.render(1 / 60, (t += 16));
    expect(inner.ground.chunks.size).toBeGreaterThan(0);
    expect(mockStats.errors).toEqual([]);
  });
});

describe('carry 20: the canvas mock and the lower-detail atlas budget', () => {
  it('the shared mock builds an ImageData (the data overlay needs one)', () => {
    const img = mockContext().createImageData(4, 3);
    expect([img.width, img.height, img.data.length]).toEqual([4, 3, 48]);
  });

  it('lower detail reads LOW_DETAIL.atlasMaxMB (never above the device budget)', () => {
    const MB = 1024 * 1024;
    expect(atlasBudgetBytes('handheld', true)).toBe(Math.min(4, LOW_DETAIL.atlasMaxMB) * MB);
    expect(atlasBudgetBytes('pc', true)).toBe(Math.min(8, LOW_DETAIL.atlasMaxMB) * MB);
    expect(atlasBudgetBytes('handheld')).toBe(4 * MB);
    expect(atlasBudgetBytes('pc')).toBe(8 * MB);
  });
});

// ── carry 29: the coach card and the banner in landscape ────────────────────

/** Just enough of an element for MilestoneBanner (Node has no DOM). */
function bannerEl(): Record<string, unknown> {
  const classes = new Set<string>();
  return {
    className: '',
    innerHTML: '',
    textContent: '',
    hidden: false,
    offsetWidth: 0,
    dataset: {},
    classList: {
      add: (c: string) => classes.add(c),
      remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
      contains: (c: string) => classes.has(c),
    },
    setAttribute(k: string) {
      if (k === 'hidden') (this as { hidden: boolean }).hidden = true;
    },
    append() {},
    insertAdjacentHTML() {},
  };
}

describe('carry 29: the coach card steps aside while a banner shows on a short landscape phone', () => {
  it('MilestoneBanner.isShowing: on while a banner is up, off while it waits behind a surface and once it ends', () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { createElement: () => bannerEl() });
    vi.stubGlobal('window', {
      addEventListener() {},
      setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
      clearTimeout: (t: number) => clearTimeout(t),
    });
    try {
      const b = new MilestoneBanner();
      let held = false;
      b.held = () => held;
      expect(b.isShowing).toBe(false);
      b.showMoment({ id: 'region', title: 'DISTRICT ANNEXED · REACH', sub: 'Roads 30% cheaper' });
      expect(b.isShowing).toBe(true);
      held = true; // a story card opens over it: parked, not showing
      b.update();
      expect(b.isShowing).toBe(false);
      held = false;
      b.update();
      expect(b.isShowing).toBe(true);
      vi.advanceTimersByTime(4700);
      expect(b.isShowing).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('the UI marks its root while a banner shows, and only the short-landscape layout hides the coach for it', async () => {
    const ts = Object.values(UI_TS)[0];
    // A raw CSS import reads empty under the test runner: read the file itself.
    const fsName = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsName)) as { readFileSync(p: URL, enc: string): string };
    const css = fs.readFileSync(new URL('../src/ui/ui.css', import.meta.url), 'utf8');
    expect(ts).toMatch(/setClass\(this\.root, 'has-banner', this\.banner\.isShowing\)/);
    const rule = '.has-banner .cc-dock .cc-coach';
    expect(css.split(rule).length - 1).toBe(1);
    const at = css.indexOf(rule);
    // Inside exactly one block, and that block is the short-landscape media query (portrait and PC keep the coach).
    const before = css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '');
    expect((before.match(/{/g) ?? []).length - (before.match(/}/g) ?? []).length).toBe(1);
    const media = before.slice(before.lastIndexOf('@media'));
    expect(media.slice(0, media.indexOf('{')).trim()).toBe('@media (orientation: landscape) and (max-height: 520px)');
    expect(css.slice(at, css.indexOf('}', at))).toMatch(/visibility: hidden/);
  });
});

// The month end's (and day 2's) story day in parts (MEGACITY §11.1's handheld lower-detail row, Step 9):
// StoryDirector.dayParts, turf.updateSteps, vertical.refreshSteps and composeLayersSteps yield between the story
// day's parts so Game can spread them over frames within the frame budget. Run out they equal the whole calls; while
// they are part-way no sim day starts, the story's frame update waits (keeping its seconds) and a player action runs
// them out first. The twin games below must end byte-identical.

import { describe, expect, it } from 'vitest';
import { Game } from '../src/game/game';
import { VERTICAL_DAY } from '../src/game/story/director';
import * as vertical from '../src/game/story/vertical';
import { composeLayers, composeLayersSteps, layersVersion, resetLayers } from '../src/game/story/mods';
import * as turf from '../src/game/story/turf';
import { DAYS_PER_MONTH } from '../src/game/types';
import type { World } from '../src/game/world';
import { cachedMegacity } from './megacity-fixture';

type Inner = { monthJob: Generator<void, void> | null; storyDue: boolean };
const inner = (g: Game) => g as unknown as Inner;

/** A Game on a fixture megacity, with a controllable clock. */
function gameOn(region: 3 | 5, n: number): { g: Game; clock: { step: number; t: number } } {
  const g = new Game();
  expect(g.restore(JSON.parse(JSON.stringify(cachedMegacity(region, n).serialize())))).toBe(true);
  g.settings.lowerDetail = false;
  g.now = () => 1000;
  const clock = { step: 0.05, t: 0 };
  g.msClock = () => (clock.t += clock.step);
  g.guard.cap = 6;
  return { g, clock };
}

/** The bytes of a typed array. */
function bytes(a: ArrayBufferView): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
}

function sameBytes(a: ArrayBufferView, b: ArrayBufferView): boolean {
  const x = bytes(a);
  const y = bytes(b);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** FNV-1a of a typed array's bytes, as hex. */
function hashOf(a: ArrayBufferView): string {
  let h = 0x811c9dc5;
  for (const v of bytes(a)) h = Math.imul(h ^ v, 0x01000193);
  return (h >>> 0).toString(16);
}

function layersOf(l: World['layers']): Float32Array[] {
  return Object.values(l).filter((v): v is Float32Array => v instanceof Float32Array);
}

function sameLayers(a: World, b: World): void {
  const la = layersOf(a.layers);
  const lb = layersOf(b.layers);
  expect(la.length).toBe(8);
  for (let k = 0; k < la.length; k++) expect(sameBytes(lb[k], la[k])).toBe(true);
}

/** Everything the city stores (but the save's wall-clock stamp), plus the derived layers. */
function state(g: Game): Record<string, unknown> {
  const w = g.world;
  const data = JSON.parse(JSON.stringify(w.serialize())) as Record<string, unknown>;
  delete data.savedAt; // the wall clock at serialize
  return { ...data, layers: layersOf(w.layers).map((a) => hashOf(a)) };
}

/** The paths where two states differ (empty when equal). */
function diff(a: unknown, b: unknown, path = '', out: string[] = []): string[] {
  if (out.length > 8) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
  } else if (a !== b) out.push(`${path}: ${String(a).slice(0, 60)} vs ${String(b).slice(0, 60)}`);
  return out;
}

function same(b: Game, a: Game): void {
  expect(diff(state(a), state(b))).toEqual([]);
}

/** The first free, plain, owned w×h block (row-major), the same on twin worlds. */
function freeLand(w: World, bw: number, bh: number): { x: number; y: number } {
  const free = (x: number, y: number): boolean => {
    if (!w.isOwned(x, y)) return false;
    const t = w.tileAt(x, y);
    return !!t && t.terrain === 0 && !t.zone && t.buildingId < 0 && !t.road && !t.ground && !t.elev;
  };
  for (let y = 0; y + bh <= w.N; y++)
    for (let x = 0; x + bw <= w.N; x++) {
      let ok = true;
      for (let j = 0; j < bh && ok; j++) for (let i = 0; i < bw && ok; i++) ok = free(x + i, y + j);
      if (ok) return { x, y };
    }
  throw new Error('no free land');
}

/** Drive both games day by day (sim step + story day, cards answered) to the frame a month settles. */
function toMonthEnd(...gs: Game[]): void {
  for (const g of gs) {
    while ((g.world.tick + 1) % DAYS_PER_MONTH !== 0) {
      g.sim.step();
      g.story.onDay();
      while (g.story.blocking && g.world.story.open) g.choose(0);
    }
  }
}

describe('composeLayersSteps (Step 9)', () => {
  it('run out in any number of shares it equals composeLayers: every layer byte-identical, one version bump', () => {
    const a = cachedMegacity(5, 25);
    const b = cachedMegacity(5, 25);
    for (const w of [a, b]) composeLayers(w, true);
    expect(a.segCount).toBeGreaterThan(2);
    for (const shares of [1, 2, 3, 4, 7, 1000]) {
      // The same new local part on both (discs of crime and land value), so the merge has real work to do.
      for (const w of [a, b]) {
        const L = w.layerParts.local;
        resetLayers(L);
        for (let i = shares; i < w.area; i += 97) {
          L.crimeAdd[i] = (i % 13) * 0.01;
          L.lvAdd[i] = (i % 7) * 0.02;
        }
      }
      const before = hashOf(a.layers.crimeAdd);
      composeLayers(a);
      const v0 = layersVersion(b.layers);
      const it = composeLayersSteps(b, false, shares);
      let yields = 0;
      while (!it.next().done) yields++;
      expect(layersVersion(b.layers)).toBe(v0 + 1);
      const pairs = b.segCount >> 1;
      expect(yields).toBe(Math.ceil(pairs / Math.ceil(pairs / Math.min(shares, pairs))) - 1);
      if (shares > 1) expect(yields).toBeGreaterThan(0);
      sameLayers(a, b);
      expect(hashOf(a.layers.crimeAdd)).not.toBe(before);
      // A second call finds nothing changed: no work, no bump, no yield.
      const again = composeLayersSteps(b, false, shares);
      expect(again.next().done).toBe(true);
      expect(layersVersion(b.layers)).toBe(v0 + 1);
    }
  }, 60_000);
});

describe('the month end in parts (Step 9, §11.1)', () => {
  it('dayParts run out equals onDay, and turf.updateSteps equals turf.update, month after month (25 districts)', () => {
    const { g: a } = gameOn(5, 25);
    const { g: b } = gameOn(5, 25);
    let monthYields = 0;
    for (let d = 0; d < 3 * DAYS_PER_MONTH; d++) {
      a.sim.step();
      b.sim.step();
      a.story.onDay();
      const it = b.story.dayParts();
      let y = 0;
      while (!it.next().done) y++;
      if (b.world.tick % DAYS_PER_MONTH === 0) {
        expect(y).toBeGreaterThanOrEqual(8);
        monthYields += y;
      } else if (b.world.tick % DAYS_PER_MONTH === VERTICAL_DAY) expect(y).toBeGreaterThanOrEqual(6); // vertical.refreshSteps
      else expect(y).toBe(0); // ordinary days never yield
      for (const g of [a, b]) while (g.story.blocking && g.world.story.open) g.choose(0);
    }
    expect(monthYields).toBeGreaterThan(0);
    same(b, a);
    expect(JSON.stringify(b.story.view())).toBe(JSON.stringify(a.story.view()));
    // turf alone, three months on from the same city.
    for (let m = 0; m < 3; m++) {
      a.world.tick += DAYS_PER_MONTH;
      b.world.tick += DAYS_PER_MONTH;
      turf.update(a.world);
      const it = turf.updateSteps(b.world);
      let y = 0;
      while (!it.next().done) y++;
      expect(y).toBeGreaterThanOrEqual(3);
      expect(b.world.story.rng).toBe(a.world.story.rng);
      expect(JSON.stringify(b.world.turf.stats)).toBe(JSON.stringify(a.world.turf.stats));
      expect(sameBytes(b.world.turf.owner, a.world.turf.owner)).toBe(true);
      expect(sameBytes(b.world.turf.str, a.world.turf.str)).toBe(true);
      sameLayers(a.world, b.world);
    }
    // vertical.refreshSteps run out equals vertical.refresh.
    vertical.refresh(a.world);
    const vs = vertical.refreshSteps(b.world);
    let vy = 0;
    while (!vs.next().done) vy++;
    expect(vy).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(b.world.vertical.metrics)).toBe(JSON.stringify(a.world.vertical.metrics));
    expect(b.world.vertical.version).toBe(a.world.vertical.version);
    sameLayers(a.world, b.world);
    same(b, a);
  }, 120_000);

  it('paused at a month end on a slow device: the parts spread over frames, nothing else runs between them, and the city equals one run out at once', () => {
    const { g: a } = gameOn(5, 25);
    const { g: b, clock } = gameOn(5, 25);
    toMonthEnd(a, b);
    for (const g of [a, b]) {
      g.setSpeed(3);
      // One more day through Game.update settles the month; its story parts wait for the next frame.
      for (let f = 0; f < 400 && !inner(g).storyDue; f++) g.update(1 / 60);
      expect(inner(g).storyDue).toBe(true);
      g.setSpeed(0);
    }
    same(b, a);
    // A: one frame runs the whole month (a fast clock). B: every clock read costs 2.5 ms: two parts a frame at the 6 ms cap.
    a.update(1 / 60);
    expect(inner(a).storyDue).toBe(false);
    clock.step = 2.5;
    const seen: number[] = [];
    const upd = b.story.update.bind(b.story);
    b.story.update = (dt: number, paused: boolean) => {
      seen.push(dt);
      expect(inner(b).monthJob).toBe(null); // never between the parts
      upd(dt, paused);
    };
    const tick = b.world.tick;
    let frames = 0;
    while (inner(b).storyDue && frames < 50) {
      b.update(1 / 60);
      frames++;
      expect(b.world.tick).toBe(tick);
      expect(b.sim.midDay).toBe(false);
    }
    expect(frames).toBeGreaterThanOrEqual(3);
    expect(inner(b).monthJob).toBe(null);
    // The story's frame seconds were kept, not lost: the frames that held them pass them on.
    b.update(1 / 60);
    const held = seen.reduce((s, x) => s + x, 0);
    expect(held).toBeCloseTo((frames + 1) / 60, 6);
    a.update(1 / 60 * frames);
    clock.step = 0.05;
    same(b, a);
    expect(JSON.stringify(b.story.view())).toBe(JSON.stringify(a.story.view()));
  }, 120_000);

  it('at speed 3 no day starts while the parts are part-way, and days resume once they have run out', () => {
    const { g, clock } = gameOn(5, 25);
    toMonthEnd(g);
    g.setSpeed(3);
    for (let f = 0; f < 400 && !inner(g).storyDue; f++) g.update(1 / 60);
    expect(inner(g).storyDue).toBe(true);
    clock.step = 7; // a very slow device: one part a frame
    const tick = g.world.tick;
    let frames = 0;
    do {
      g.update(1 / 60);
      frames++;
      if (inner(g).storyDue) {
        expect(g.world.tick).toBe(tick);
        expect(g.sim.midDay).toBe(false);
      }
    } while (inner(g).storyDue && frames < 60);
    expect(frames).toBeGreaterThanOrEqual(8);
    expect(inner(g).monthJob).toBe(null);
    for (let f = 0; f < 200 && g.world.tick === tick; f++) g.update(1 / 60);
    expect(g.world.tick).toBeGreaterThan(tick);
  }, 120_000);

  it('a player action while the parts are part-way runs them out first (setTax, apply): the city equals one that settled, then acted', () => {
    for (const action of ['tax', 'road'] as const) {
      const { g: a } = gameOn(3, 9);
      const { g: b, clock } = gameOn(3, 9);
      toMonthEnd(a, b);
      for (const g of [a, b]) {
        g.setSpeed(3);
        for (let f = 0; f < 400 && !inner(g).storyDue; f++) g.update(1 / 60);
        expect(inner(g).storyDue).toBe(true);
        g.setSpeed(0);
      }
      same(b, a);
      // A: its paused frame runs the month out. B: every clock read costs 7 ms, one part a frame, two frames.
      a.update(1 / 60);
      expect(inner(a).storyDue).toBe(false);
      clock.step = 7;
      for (let f = 0; f < 2; f++) {
        b.update(1 / 60);
        expect(inner(b).monthJob).not.toBe(null);
      }
      clock.step = 0.05;
      const act = (g: Game): boolean => {
        if (action === 'tax') {
          g.setTax(11);
          return true;
        }
        g.world.funds = 1e7;
        g.setTool('road');
        const w = g.world;
        const s = w.districts.owned[0];
        const x = (s % w.region) * 64 + 10;
        const y = Math.floor(s / w.region) * 64 + 40;
        return g.apply({ x, y }, { x: x + 5, y }).valid;
      };
      expect(act(b)).toBe(act(a));
      expect(inner(b).monthJob).toBe(null);
      expect(inner(b).storyDue).toBe(false);
      same(b, a);
    }
  }, 120_000);

  it('a player action in the gap frame (the month settled, its parts not started yet) runs them out first: setTax, a road, a zone', () => {
    // S9fix: the frame that ends a month sets storyDue and stops; monthJob stays null until the next frame. An input
    // handled between those two frames used to act before the month's story parts (settleMonth checked monthJob only).
    for (const action of ['tax', 'road', 'zone'] as const) {
      const { g: a } = gameOn(3, 9);
      const { g: b } = gameOn(3, 9);
      toMonthEnd(a, b);
      for (const g of [a, b]) {
        g.setSpeed(3);
        for (let f = 0; f < 400 && !inner(g).storyDue; f++) g.update(1 / 60);
        expect(inner(g).storyDue).toBe(true);
        expect(inner(g).monthJob).toBe(null);
        g.setSpeed(0);
      }
      same(b, a);
      // A: the next (paused) frame runs the month's parts, then the player acts. B: the player acts in the gap.
      a.update(1 / 60);
      expect(inner(a).storyDue).toBe(false);
      const act = (g: Game): boolean => {
        if (action === 'tax') {
          g.setTax(11);
          return true;
        }
        g.world.funds = 1e7;
        const w = g.world;
        const [dx, dy] = action === 'road' ? [2, 0] : [1, 0];
        const at = freeLand(w, dx + 1, dy + 1);
        g.setTool(action === 'road' ? 'road' : 'res');
        return g.apply(at, { x: at.x + dx, y: at.y + dy }).valid;
      };
      const done = act(a);
      expect(done).toBe(true); // a real change: the road and the zone are valid plans
      expect(act(b)).toBe(done);
      expect(inner(b).storyDue).toBe(false);
      expect(inner(b).monthJob).toBe(null);
      same(b, a);
      expect(JSON.stringify(b.story.view())).toBe(JSON.stringify(a.story.view()));
      expect(JSON.stringify(b.world.stats)).toBe(JSON.stringify(a.world.stats));
    }
  }, 180_000);
});

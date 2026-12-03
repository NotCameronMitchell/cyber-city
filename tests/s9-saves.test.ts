// Step 9 (docs/MEGACITY.md §12 Step 9, §3.10): saves of every version load through Game, the way a player meets them.
// v1 and v2 are real saves written by the old builds themselves (tests/fixtures/v1-city.json by 617692d, the last
// v1 build; v2-city.json by e76b4eb, the last v2 build: each founded a city through its own Game, built roads,
// zones and power with game.apply, ran 720 days and saved). v3 is every pinned v3 fixture (Step 0a). v4 is the
// megacity fixture on both regions. Each is put in a fake localStorage as the stored city and booted with
// `new Game()` (Game.loadStored: the save-safety rules, migration, the version backups), played through
// Game.update, saved, and booted again.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SAVE_KEY } from '../src/game/config';
import { Game } from '../src/game/game';
import { decodeBlock } from '../src/game/districts/migrate';
import { V2_SAVE_KEY, V3_SAVE_KEY, setIdleScheduler, resetMirrorClock, clearUnpackedCache } from '../src/game/saveStore';
import type { SaveData } from '../src/game/types';
import { megacitySim, megacityWorld } from './megacity-fixture';

// Every pinned save as its raw text (v3-baseline.json holds measurements, not a save).
const RAW = import.meta.glob(['./fixtures/v[123]-*.json', '!./fixtures/v3-baseline.json'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const rawOf = (name: string): string => RAW[`./fixtures/${name}.json`];

function fakeStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
  return m;
}

beforeEach(() => {
  setIdleScheduler((fn) => fn());
  resetMirrorClock();
  clearUnpackedCache();
});
afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
  setIdleScheduler(null);
});

/** Run the game at speed 3 for `frames` frames of 1/60 s (the frame guard, slices and the story as in play). */
function play(g: Game, frames: number): void {
  g.setSpeed(3);
  for (let i = 0; i < frames; i++) g.update(1 / 60);
  g.setSpeed(0);
}

/** Boot a Game on what is in storage now (a fresh Game reads SAVE_KEY like a reload). */
const boot = (): Game => new Game();

const OLD = Object.keys(RAW)
  .map((k) => k.slice(11, -5))
  .sort();

describe('v1, v2 and v3 saves load through Game as 3×3 cities (§3.10)', () => {
  for (const name of OLD)
    it(`${name}: boots, keeps its backup, plays, saves as v4 and boots again`, () => {
      const raw = rawOf(name);
      const old = JSON.parse(raw) as SaveData;
      const m = fakeStorage({ [SAVE_KEY]: raw });
      const g = boot();
      const w = g.world;
      expect(g.saveBlocked).toBe(false);
      expect(w.cityName).toBe(old.cityName);
      expect(w.loadedVersion).toBe(old.version);
      expect([w.region, w.N]).toEqual([3, 192]);
      expect(w.districts.owned).toEqual([4]);
      expect(w.tick).toBe(old.tick);
      // A save without `scale` counts v3 people: its peak shows ×10 (§3.10).
      expect(w.maxPopulation).toBe(Math.round(old.maxPopulation * (old.scale ? 1 : 10)));
      // The start slot holds the old map at (+64, +64): terrain, road, zone, level, abandoned and variant (bits 0-14,
      // the same in every version).
      let same = 0;
      for (let y = 0; y < 64; y++)
        for (let x = 0; x < 64; x++) {
          const t = w.tileAt(x + 64, y + 64)!;
          const bits = t.terrain | (+t.road << 1) | (t.zone << 2) | (t.level << 4) | (+t.abandoned << 6) | (t.variant << 7);
          if (bits === (old.tiles![y * 64 + x] & 0x7fff)) same++;
        }
      expect(same).toBe(4096);
      for (const b of old.buildings) expect(w.buildings.get(b.id)).toMatchObject({ type: b.type, x: b.x + 64, y: b.y + 64 });
      // The raw save is kept once under its version's backup key (.v2 for v1–v2, .v3 for v3).
      const backup = old.version <= 2 ? V2_SAVE_KEY : V3_SAVE_KEY;
      expect(m.get(backup)).toBe(raw);
      expect(m.get(old.version <= 2 ? V3_SAVE_KEY : V2_SAVE_KEY)).toBeUndefined();
      // It plays, and saves as a v4 3×3 city with one tile block.
      const pop0 = w.stats.population;
      play(g, 240);
      expect(w.tick).toBeGreaterThan(old.tick);
      expect(g.save()).toBe(true);
      const v4 = JSON.parse(m.get(SAVE_KEY)!) as SaveData;
      expect([v4.version, v4.region, v4.size, v4.scale, v4.tileBlocks!.length]).toEqual([4, 3, 192, 10, 1]);
      const vals = new Int32Array(4096);
      expect(decodeBlock(v4.tileBlocks![0], vals)).toBe(true);
      // Boot again: the same city, now v4; the backup is not rewritten.
      const g2 = boot();
      expect(g2.world.cityName).toBe(old.cityName);
      expect(g2.world.loadedVersion).toBe(4);
      expect(g2.world.tick).toBe(w.tick);
      expect(g2.world.stats.population).toBe(w.stats.population);
      expect(m.get(backup)).toBe(raw);
      expect(pop0).toBeGreaterThan(0);
    });
});

describe('v4 saves of both regions load through Game (§3.10)', () => {
  for (const [region, n] of [
    [3, 3],
    [5, 4],
  ] as const)
    it(`a ${region}×${region} city with ${n} built districts boots, plays, saves and boots again`, () => {
      const src = megacityWorld(region, n);
      megacitySim(src); // recomputed, as a city saved in play is (building power flags are derived)
      const json = JSON.stringify(src.serialize());
      const m = fakeStorage({ [SAVE_KEY]: json, 'cybercity.settings.v1': JSON.stringify({ lowerDetail: false }) });
      const g = boot();
      const w = g.world;
      expect(g.saveBlocked).toBe(false);
      expect([w.region, w.N, w.loadedVersion]).toEqual([region, region * 64, 4]);
      expect(w.districts.owned).toEqual(src.districts.owned);
      expect(w.districts.kinds).toEqual(src.districts.kinds);
      // Nothing changes on the way in: what Game loaded serializes as it was stored, except the save time and the two
      // story fields a load writes (the device's pace into a save without one, §3.10; the Tarmac flag, set on load).
      const back = w.serialize();
      const want = JSON.parse(json) as SaveData;
      expect({ ...back, savedAt: 0, story: null }).toEqual({ ...want, savedAt: 0, story: null });
      expect(w.story.pace).toBe(g.settings.storyPace);
      expect(m.get(V2_SAVE_KEY) ?? m.get(V3_SAVE_KEY)).toBeUndefined();
      play(g, 120);
      expect(g.save()).toBe(true);
      const g2 = boot();
      expect([g2.world.region, g2.world.tick, g2.world.districts.owned]).toEqual([region, w.tick, w.districts.owned]);
      expect(g2.world.stats.population).toBe(w.stats.population);
    });
});

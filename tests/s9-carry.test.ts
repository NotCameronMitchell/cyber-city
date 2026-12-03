// Step 9 (S9e) carry checks:
// - Carry 28: parcel-member heights, roofs, parcels and the inspect sheet's floors read the same in the running game and
//   in a fresh restore of its save. heights.ts and parcels.ts are pure on saved tile state (zone, level, variant, wealth
//   tier, buildings), so nothing a session builds up may change what they return.
// - The City map's land share per slot (districtView) is cached on the world and its terrainVersion: the same numbers
//   as a fresh count, a terrain change counted again, a new world never reading the old one's.

import { expect, it } from 'vitest';
import { slotRect } from '../src/game/districts/slots';
import { Terrain } from '../src/game/types';
import { Game } from '../src/game/game';
import { heightOf, roofOf } from '../src/game/heights';
import { parcelAt } from '../src/game/parcels';
import { cachedMegacity } from './megacity-fixture';

it('heights, roofs, parcels and floors after 60 played days equal a fresh restore of the save (carry 28)', () => {
  const g = new Game();
  expect(g.restore(JSON.parse(JSON.stringify(cachedMegacity(3, 9).serialize())))).toBe(true);
  g.now = () => 1000;
  for (let d = 0; d < 60; d++) {
    g.sim.step();
    g.story.onDay();
    while (g.story.blocking && g.world.story.open) g.choose(0);
  }
  const fresh = new Game();
  expect(fresh.restore(JSON.parse(JSON.stringify(g.snapshot())))).toBe(true);
  const w = g.world;
  const v = fresh.world;
  let tall = 0;
  let parcels = 0;
  const bad: string[] = [];
  for (let y = 0; y < w.N; y++)
    for (let x = 0; x < w.N; x++) {
      if (!w.slotOwned[w.slotAt(x, y)]) continue;
      const h = heightOf(w, x, y);
      if (h !== heightOf(v, x, y) || roofOf(w, x, y) !== roofOf(v, x, y)) bad.push(`${x},${y} ${h}/${heightOf(v, x, y)} ${roofOf(w, x, y)}/${roofOf(v, x, y)}`);
      const p = parcelAt(w, x, y);
      if (JSON.stringify(p) !== JSON.stringify(parcelAt(v, x, y))) bad.push(`parcel ${x},${y}`);
      if (p) parcels++;
      if (h >= 60) tall++;
      const t = w.tiles[y * w.N + x];
      if (t.zone && t.level > 0 && (x + y) % 7 === 0 && g.getTileInfo(x, y)?.subtitle !== fresh.getTileInfo(x, y)?.subtitle) bad.push(`floors ${x},${y}`);
    }
  expect(bad.slice(0, 10)).toEqual([]);
  expect(tall).toBeGreaterThan(50);
  expect(parcels).toBeGreaterThan(100);
}, 120_000);

it('the City map land share is cached per world and terrainVersion, and equals a fresh count (Step 9)', () => {
  const g = new Game();
  g.newCity('Land Bay', 77, 5); // generated terrain: shores, lakes and the Sunk's water
  const count = (s: number): number => {
    const w = g.world;
    const r = slotRect(w, s);
    let water = 0;
    for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) if (w.tiles[y * w.N + x].terrain === Terrain.Water) water++;
    return 1 - water / (64 * 64);
  };
  const lands = () => g.districtView().slots.map((v) => v.land);
  const first = lands();
  expect(first).toEqual(first.map((_, s) => count(s)));
  expect(first.some((l) => l < 1)).toBe(true);
  // A terrain change (a drain) is counted again.
  const w = g.world;
  const s = w.districts.owned[0];
  const r = slotRect(w, s);
  let at = -1;
  for (let y = r.y0; y <= r.y1 && at < 0; y++) for (let x = r.x0; x <= r.x1 && at < 0; x++) if (w.tiles[y * w.N + x].terrain === Terrain.Land && !w.tiles[y * w.N + x].zone && w.tiles[y * w.N + x].buildingId < 0 && !w.tiles[y * w.N + x].road) at = y * w.N + x;
  expect(at).toBeGreaterThanOrEqual(0);
  w.setTerrain(at % w.N, Math.floor(at / w.N), Terrain.Water);
  const after = lands();
  expect(after[s]).toBeCloseTo(first[s] - 1 / 4096, 12);
  expect(after).toEqual(after.map((_, k) => count(k)));
  // A new world (a fresh city) never reads the old one's numbers.
  g.newCity('Fresh Bay', 4242, 3);
  const fresh = lands();
  expect(fresh).toEqual(fresh.map((_, k) => count(k)));
}, 120_000);

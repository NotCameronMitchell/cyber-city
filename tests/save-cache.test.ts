import { describe, expect, it } from 'vitest';
import { BLOCK_TILES, decodeBlock, encodeBlock } from '../src/game/districts/migrate';
import { ZoneType, type Tile } from '../src/game/types';
import { World } from '../src/game/world';
import { applyAction } from '../src/game/actions';
import { megacitySim, megacityWorld } from './megacity-fixture';

// MEGACITY §11.1 autosave frame (Step 9): World.serialize keeps each owned slot's tile numbers and base64 codes and
// rewrites only the tiles that changed. The blocks must be exactly what the frozen encoder makes from the tiles:
// (1) every block is encodeBlock of its own decoded numbers (the encoder's output, character for character), and
// (2) those numbers are the world's tiles (a load gives back every saved tile field).

/** The saved tile fields (world.ts tileBits) of one tile. */
function saved(t: Tile): string {
  const land = t.terrain !== 1;
  const dev = t.zone !== ZoneType.None && t.level >= 1;
  return [t.terrain, t.road, t.zone, t.level, t.abandoned, t.variant, t.road ? t.roadKind : 0, dev ? t.wealth : 0, land ? t.elev : 0, land ? t.ground : 0].join();
}

function expectExact(w: World): void {
  const data = w.serialize();
  const vals = new Int32Array(BLOCK_TILES);
  for (const block of data.tileBlocks!) {
    expect(decodeBlock(block, vals)).toBe(true);
    expect(encodeBlock(vals)).toBe(block);
  }
  const back = World.deserialize(JSON.parse(JSON.stringify(data)));
  let diff = 0;
  for (const s of w.districts.owned) {
    const ox = (s % w.region) * 64;
    const oy = Math.floor(s / w.region) * 64;
    for (let y = oy; y < oy + 64; y++) for (let x = ox; x < ox + 64; x++) if (saved(w.tiles[y * w.N + x]) !== saved(back.tiles[y * w.N + x])) diff++;
  }
  expect(diff).toBe(0);
}

describe('serialize: the per-slot block cache', () => {
  it.each([3, 5] as const)('region %i: blocks equal the frozen encoder after growth, actions and a reload, every save', (region) => {
    const w = megacityWorld(region, region === 3 ? 9 : 6, 31);
    const sim = megacitySim(w, true);
    expectExact(w);
    let seed = 5;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    let applied = 0;
    w.funds = 1e9;
    const tools = ['bulldoze', 'road', 'res', 'com', 'ind', 'avenue', 'alley'] as const;
    for (let round = 0; round < 6; round++) {
      for (let d = 0; d < 5; d++) sim.step();
      for (let k = 0; k < 16; k++) {
        const slot = w.districts.owned[Math.floor(rnd() * w.districts.owned.length)];
        const x = (slot % region) * 64 + 1 + Math.floor(rnd() * 60);
        const y = Math.floor(slot / region) * 64 + 1 + Math.floor(rnd() * 60);
        if (applyAction(w, tools[Math.floor(rnd() * tools.length)], { x, y }, { x: x + Math.floor(rnd() * 3), y: y + Math.floor(rnd() * 2) }).valid) applied++;
      }
      sim.recomputeAll();
      expectExact(w);
    }
    expect(applied).toBeGreaterThan(24);
    // A save with nothing changed since the last one is the same string, and a fresh World gives the same blocks.
    const a = w.serialize();
    const b = w.serialize();
    expect(b.tileBlocks).toEqual(a.tileBlocks);
    const fresh = World.deserialize(JSON.parse(JSON.stringify(a)));
    expect(fresh.serialize().tileBlocks).toEqual(a.tileBlocks);
  }, 60_000);

  it('one changed tile rewrites only its four characters of its own slot', () => {
    const w = megacityWorld(3, 2, 7);
    const before = w.serialize().tileBlocks!;
    const s = w.districts.owned[1];
    const x = (s % 3) * 64 + 10;
    const y = Math.floor(s / 3) * 64 + 21;
    const t = w.tiles[y * w.N + x];
    t.variant = (t.variant + 1) & 255;
    const after = w.serialize().tileBlocks!;
    expect(after[0]).toBe(before[0]);
    const k = (21 * 64 + 10) * 4;
    let changed = 0;
    for (let i = 0; i < after[1].length; i++) if (after[1][i] !== before[1][i]) changed++;
    expect(changed).toBeGreaterThan(0);
    expect(after[1].slice(0, k)).toBe(before[1].slice(0, k));
    expect(after[1].slice(k + 4)).toBe(before[1].slice(k + 4));
    expectExact(w);
  });
});

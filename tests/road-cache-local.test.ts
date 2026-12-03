// Step 9 (MEGACITY §11.1 after a player action): SimGrid updates its road caches around a small change (access,
// link masks, alley flags, the road terms of land value and crime) and counts edge links on the owned rim only.
// After every action, each cache equals a fresh SimGrid's whole build of the same world, exactly.

import { describe, expect, it } from 'vitest';
import { applyAction } from '../src/game/actions';
import { Rng } from '../src/game/rng';
import { SimGrid } from '../src/game/sim/grid';
import type { ToolId } from '../src/game/types';
import { megacitySim, megacityWorld } from './megacity-fixture';

const ARRAYS = ['roadDist', 'nearestRoad', 'linkMask', 'alleyNear', 'roadLv', 'roadCrime', 'roadNoise', 'hwComp', 'hwReach', 'hwDepth', 'skyComp', 'skyReach', 'skyDepth', 'kind', 'road'] as const;

function sameAs(g: SimGrid, ref: SimGrid, alleyField: Uint8Array): string[] {
  const bad: string[] = [];
  for (const k of ARRAYS) {
    const a = g[k] as ArrayLike<number>;
    const b = ref[k] as ArrayLike<number>;
    for (let i = 0; i < a.length; i++)
      if (a[i] !== b[i]) {
        bad.push(`${k}[${i}] ${a[i]} vs ${b[i]}`);
        break;
      }
  }
  for (let i = 0; i < alleyField.length; i++)
    if (alleyField[i] !== ref.alleyNear[i]) {
      bad.push(`fields.alleyNear[${i}]`);
      break;
    }
  if (g.edgePoints !== ref.edgePoints) bad.push(`edgePoints ${g.edgePoints} vs ${ref.edgePoints}`);
  if (g.hwReachLen !== ref.hwReachLen || g.hwCompCount !== ref.hwCompCount) bad.push('highway counts');
  for (let k = 0; k < ref.hwReachLen; k++) if (g.hwReachList[k] !== ref.hwReachList[k]) bad.push('hwReachList');
  if (g.skyReachLen !== ref.skyReachLen || g.skyCompCount !== ref.skyCompCount) bad.push('sky counts');
  return bad;
}

describe('road caches updated around a small change (Step 9)', () => {
  it.each([3, 5] as const)('region %i: random road, avenue, alley, highway and bulldoze actions keep every cache equal to a whole build', (region) => {
    const w = megacityWorld(region, region === 3 ? 4 : 6, 17);
    w.funds = 1e9;
    const sim = megacitySim(w, true);
    for (let d = 0; d < 3; d++) sim.step();
    const g = (sim as unknown as { grid: SimGrid }).grid;
    const rng = new Rng(region * 13);
    // Highways and ramps (whole rebuilds near them) in one district, the rest everywhere.
    const tools: ToolId[] = ['road', 'road', 'bulldoze', 'bulldoze', 'avenue', 'alley', 'alley', 'res', 'highway'];
    const local0 = g.localRoads;
    let checked = 0;
    for (let k = 0; k < 160; k++) {
      const slot = w.districts.owned[Math.floor(rng.next() * w.districts.owned.length)];
      const x = (slot % region) * 64 + Math.floor(rng.next() * 62);
      const y = Math.floor(slot / region) * 64 + Math.floor(rng.next() * 62);
      const tool = tools[Math.floor(rng.next() * tools.length)];
      const long = rng.next() < 0.5;
      const to = long ? { x: x + Math.floor(rng.next() * 9), y } : { x, y: y + Math.floor(rng.next() * 4) };
      if (!applyAction(w, tool, { x, y }, to).valid) continue;
      sim.recomputeAround({ x0: Math.min(x, to.x), y0: Math.min(y, to.y), x1: Math.max(x, to.x), y1: Math.max(y, to.y) });
      if (k % 3 === 0) sim.step();
      const ref = new SimGrid(w);
      ref.scan(w, true);
      expect(sameAs(g, ref, w.fields.alleyNear), `after ${tool} at ${x},${y}`).toEqual([]);
      checked++;
    }
    expect(checked).toBeGreaterThan(60);
    // Most changes were updated locally.
    expect(g.localRoads - local0).toBeGreaterThan(checked / 3);
  }, 120_000);
});

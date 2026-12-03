// Step 9 (MEGACITY §11.1 after a player action): a traffic pass whose trips and road caches moved only in a small box
// recomputes its outputs around that box. Two identical cities take the same actions and days; one may recompute
// around a change, the other always runs whole passes: every traffic output (and every field after it) stays equal.

import { describe, expect, it } from 'vitest';
import { applyAction } from '../src/game/actions';
import { Rng } from '../src/game/rng';
import type { FieldSystem } from '../src/game/sim/fields';
import type { ToolId } from '../src/game/types';
import type { World } from '../src/game/world';
import { megacitySim, megacityWorld } from './megacity-fixture';

function fieldsOf(sim: unknown): FieldSystem {
  return (sim as { fields: FieldSystem }).fields;
}

function firstDiff(a: World, b: World, fa: FieldSystem, fb: FieldSystem): string | null {
  const pairs: [string, ArrayLike<number>, ArrayLike<number>][] = [
    ['traffic', a.fields.traffic, b.fields.traffic],
    ['skyTraffic', a.fields.skyTraffic, b.fields.skyTraffic],
    ['volume', fa.volume, fb.volume],
    ['localTraffic', fa.localTraffic, fb.localTraffic],
    ['pollution', a.fields.pollution, b.fields.pollution],
    ['landValue', a.fields.landValue, b.fields.landValue],
    ['crime', a.fields.crime, b.fields.crime],
  ];
  for (const [k, x, y] of pairs)
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return `${k}[${i % a.N},${Math.floor(i / a.N)}] ${x[i]} vs ${y[i]}`;
  if (a.funds !== b.funds) return `funds ${a.funds} vs ${b.funds}`;
  return null;
}

describe('traffic recomputed around a change (Step 9)', () => {
  it.each([3, 5] as const)('region %i: after random actions and days, equal to whole traffic passes', (region) => {
    const n = region === 3 ? 4 : 6;
    const wa = megacityWorld(region, n, 23);
    const wb = megacityWorld(region, n, 23);
    wa.funds = wb.funds = 1e9;
    const sa = megacitySim(wa, true);
    const sb = megacitySim(wb, true);
    const fa = fieldsOf(sa);
    const fb = fieldsOf(sb);
    // The twin never recomputes around a change.
    (fb as unknown as { trafficAround: () => boolean }).trafficAround = () => false;
    for (let d = 0; d < 3; d++) {
      sa.step();
      sb.step();
    }
    const rng = new Rng(region * 7 + 1);
    const tools: ToolId[] = ['road', 'road', 'bulldoze', 'avenue', 'alley', 'res', 'com', 'ind', 'highway'];
    const n0 = fa.trafficAroundCount;
    let actions = 0;
    for (let k = 0; k < 200; k++) {
      const slot = wa.districts.owned[Math.floor(rng.next() * wa.districts.owned.length)];
      const x = (slot % region) * 64 + 1 + Math.floor(rng.next() * 60);
      const y = Math.floor(slot / region) * 64 + 1 + Math.floor(rng.next() * 60);
      const tool = tools[Math.floor(rng.next() * tools.length)];
      const to = rng.next() < 0.5 ? { x: x + Math.floor(rng.next() * 8), y } : { x, y: y + Math.floor(rng.next() * 4) };
      const va = applyAction(wa, tool, { x, y }, to).valid;
      const vb = applyAction(wb, tool, { x, y }, to).valid;
      expect(va).toBe(vb);
      if (!va) continue;
      actions++;
      const rect = { x0: Math.min(x, to.x), y0: Math.min(y, to.y), x1: Math.max(x, to.x), y1: Math.max(y, to.y) };
      sa.recomputeAround(rect);
      sb.recomputeAround(rect);
      expect(firstDiff(wa, wb, fa, fb), `after ${tool} at ${x},${y}`).toBeNull();
      if (k % 4 === 0) {
        sa.step();
        sb.step();
        expect(firstDiff(wa, wb, fa, fb), `after a day (action ${k})`).toBeNull();
      }
    }
    expect(actions).toBeGreaterThan(50);
    // Most actions recomputed traffic around the change.
    expect(fa.trafficAroundCount - n0).toBeGreaterThan(actions / 2);
  }, 120_000);
});

// Step 9 (MEGACITY §12) cross-package fixes from the hand-off notes: each behaviour change of S9a has a check here.
//
// - Game installs actions.ruinRestored as the sim's ruin hook (carry 2): a ruin the sim recovers shares the monthly pay
//   cap with the player's restores.
// - The core and optional civic types that are wired and drawn are in the trays (carry 39); the Tidal Turbine stays
//   hidden (World.addBuilding refuses water footprints, carry 1), and no goal, perk, tip or line names a hidden type.
// - The new tall types carry the height and roof their art draws, so a skybridge tube meets the facade (wp4 hand-off).
// - The skybridge numbers the tooltip and tool card read are the live v2 rule (§5.3: 250 a tile, 1 to 10 tiles).
// - A Floodwatch Station halves a plant outage in its range (§6.3).

import { describe, expect, it } from 'vitest';
import { ruinRestored } from '../src/game/actions';
import { BUILDINGS, BUILDING_ORDER, DISTRICTS, SKYBRIDGE } from '../src/game/config';
import { Game } from '../src/game/game';
import { roofOf } from '../src/game/heights';
import { IncidentSystem } from '../src/game/sim/incidents';
import { World } from '../src/game/world';
import { neighbourhoodsOf } from '../src/game/districts/names';
import { TIPS } from '../src/ui/tips';
import type { BuildingType } from '../src/game/types';

/** Types placed by annex content only, never from a tray (§6.3). */
const ANNEX_ONLY = new Set<BuildingType>(['frame', 'pumphall']);
const hiddenTypes = () => BUILDING_ORDER.filter((t) => BUILDINGS[t].hidden && !ANNEX_ONLY.has(t));

/** A source file's string contents with comments removed (a line comment or a block comment never reaches a player). */
function strip(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const SRC = import.meta.glob(['../src/**/*.ts', '!../src/game/config.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('Step 9: the ruin hook (carry 2)', () => {
  it('(the source scan below reads the code)', () => expect(Object.keys(SRC).length).toBeGreaterThan(100));

  it('Game installs actions.ruinRestored on every Simulation it builds', () => {
    const g = new Game();
    expect(g.sim.ruinRestored).toBe(ruinRestored);
    g.newCity('Hook Bay', 77, 3);
    expect(g.sim.ruinRestored).toBe(ruinRestored);
  });
});

describe('Step 9: what the trays offer (carry 1, 39)', () => {
  it('the wired and drawn civic types are shown; only the Tidal Turbine stays hidden', () => {
    for (const t of ['floodwatch', 'canopypark', 'reclaim', 'markethall', 'datavault'] as BuildingType[]) expect(BUILDINGS[t].hidden, t).toBe(false);
    expect(hiddenTypes()).toEqual(['tidal']);
  });

  it('no district goal needs a hidden type, and no perk, hazard or tagline names one', () => {
    const names = hiddenTypes().map((t) => BUILDINGS[t].name);
    const bad: string[] = [];
    for (const [kind, d] of Object.entries(DISTRICTS)) {
      const goals = [...(d.goals ?? []), ...(d.variants ?? []).map((v) => v.goal)];
      for (const g of goals) if (g?.needs && BUILDINGS[g.needs].hidden) bad.push(`${kind} goal ${g.id} needs ${g.needs}`);
      const copy = [d.tagline, ...(d.perks ?? []), ...(d.hazards ?? []), ...(d.variants ?? []).flatMap((v) => [v.tagline, v.goal?.label ?? ''])];
      for (const c of copy) for (const n of names) if (c.includes(n)) bad.push(`${kind}: "${c}" names ${n}`);
    }
    for (const [id, tip] of Object.entries(TIPS)) for (const n of names) if (tip.text.includes(n)) bad.push(`tip ${id} names ${n}`);
    expect(bad).toEqual([]);
  });

  it('no string a player can read in the code names a hidden type (comments aside)', () => {
    const names = hiddenTypes().map((t) => BUILDINGS[t].name);
    const bad: string[] = [];
    for (const [f, src] of Object.entries(SRC)) {
      const body = strip(src);
      for (const n of names) if (body.includes(n)) bad.push(`${f} names ${n}`);
    }
    expect(bad).toEqual([]);
  });

  it('the shown neighbourhood names come from config itself (Conch Bar, Mere Hollow)', () => {
    expect(neighbourhoodsOf('shoals')).toContain('Conch Bar');
    expect(neighbourhoodsOf('reedmere')[0]).toBe('Mere Hollow');
    for (const d of Object.values(DISTRICTS)) expect(d.neighbourhoods.join(' ')).not.toMatch(/\bShell\b/);
  });
});

describe('Step 9: tall types read as tall (wp4 hand-off)', () => {
  it('every tall megacity type has its drawn height and a roof below it, so a tube meets its facade', () => {
    const DRAWN: Partial<Record<BuildingType, [number, number]>> = {
      medtower: [172, 160],
      hexworks: [233, 190],
      pearlatrium: [211, 180],
      kitemast: [291, 194],
      halolookout: [251, 200],
      gantry: [162, 150],
      glasssmile: [197, 150],
      recordtower: [214, 175],
    };
    for (const [t, [h, r]] of Object.entries(DRAWN) as [BuildingType, [number, number]][]) {
      expect(BUILDINGS[t].tall, t).toBe(true);
      expect(BUILDINGS[t].height, t).toBe(h);
      expect(BUILDINGS[t].roof, t).toBe(r);
    }
    for (const t of BUILDING_ORDER) {
      const d = BUILDINGS[t];
      if (d.tall && d.type !== 'stack') expect(d.height ?? 0, `${t} is tall but reads 40`).toBeGreaterThan(80);
    }
  });

  it('roofOf reads the configured roof on a placed Med Tower', () => {
    const g = new Game();
    g.newCity('Roof Bay', 5, 3);
    const w = g.world;
    const s = w.districts.owned[0];
    // Place by hand (the rule checks are the actions' business): one 3×3 footprint on owned land.
    let placed = false;
    for (let y = 2; y < w.N - 4 && !placed; y++)
      for (let xx = 2; xx < w.N - 4 && !placed; xx++) {
        if (w.slotAt(xx, y) !== s) continue;
        const b = w.addBuilding('medtower', xx, y);
        if (b) {
          expect(roofOf(w, xx, y)).toBe(160);
          placed = true;
        }
      }
    expect(placed).toBe(true);
  });
});

describe('Step 9: the skybridge numbers on screen are the live rule (§5.3)', () => {
  it('SKYBRIDGE.perTile / minGap / maxGap equal the v2 rule the planner uses', () => {
    expect([SKYBRIDGE.perTile, SKYBRIDGE.minGap, SKYBRIDGE.maxGap]).toEqual([SKYBRIDGE.v2.perTile, SKYBRIDGE.v2.minGap, SKYBRIDGE.v2.maxGap]);
    expect([SKYBRIDGE.perTile, SKYBRIDGE.minGap, SKYBRIDGE.maxGap]).toEqual([250, 1, 10]);
  });
});

describe('Step 9: a Floodwatch Station halves a plant outage in its range (§6.3)', () => {
  it('the same roll, half the days (rounded up), only where resilience covers the plant', () => {
    const run = (covered: boolean) => {
      const w = new World(41, 'Flood Bay');
      let plant: ReturnType<World['addBuilding']> = null;
      for (let y = 70; y < 120 && !plant; y += 3) for (let x = 70; x < 120 && !plant; x += 3) plant = w.addBuilding('reactor', x, y);
      if (!plant) throw new Error('no site');
      const N = w.N;
      const cx = Math.min(N - 1, plant.x + (plant.size >> 1));
      const cy = Math.min(N - 1, plant.y + (plant.size >> 1));
      w.fields.security.fill(0);
      w.fields.resilience.fill(0);
      if (covered) w.fields.resilience[cy * N + cx] = 1;
      (new IncidentSystem() as unknown as { gridHack(w: World, b: NonNullable<typeof plant>): void }).gridHack(w, plant);
      return plant.offline;
    };
    const open = run(false);
    const held = run(true);
    expect(open).toBeGreaterThanOrEqual(10);
    expect(held).toBe(Math.ceil(open / 2));
  });
});

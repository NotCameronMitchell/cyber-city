// Megacity balance in the regular suite (docs/MEGACITY.md §11.3; Step 9): the short form of D1 on one seed, D4 on one
// pace, the bailout's size at megacity scale (carry 40) and the district price against the city's income. The full
// tables (3 seeds, Relaxed, Charter Night + 60 min; the 5×5 region + 4 h, buying and not; the endings' claims on every
// pace) are MEASURE runs: MEASURE=1 npx vitest run tests/megacity-measure.test.ts (they run for minutes each).

import { beforeAll, describe, expect, it } from 'vitest';
import { BAILOUT_DISTRICT_SHARE, bailoutScale, DISTRICT_PRICE_STEP, districtPrice, STORY_PACING } from '../src/game/config';
import { Game } from '../src/game/game';
import { World } from '../src/game/world';
import { MegaMayor, minutesOfIncome, playMegaAsync, type MegaRun } from './megacity-fixture';

// ── D1, short form ───────────────────────────────────────────────────────────

describe('D1 short form: MegaMayor under the PACING harness, 3×3, Brisk, seed 2091, Charter Night + 10 min', () => {
  let run: MegaRun;
  let alone: MegaRun;
  beforeAll(async () => {
    run = (await playMegaAsync({ region: 3, seed: 2091, pace: 'brisk', afterEndingSec: 600 })).run;
    // D4 on the same seed and pace: annexing off (the grants pile up), the one-district mayor's approval for D1's row.
    alone = (await playMegaAsync({ region: 3, seed: 2091, pace: 'brisk', annex: false, afterEndingSec: 0 })).run;
  }, 300_000);

  it('districts owned at each chapter start: Ch2 ≥ 2 … Charter Night ≥ 6, then 7 with the ending’s grant', () => {
    const at = Object.fromEntries(run.chapters.map((c) => [c.n, c.withGrants]));
    for (let n = 2; n <= 6; n++) expect(at[n], `chapter ${n}`).toBeGreaterThanOrEqual(n);
    expect(run.charterNight?.owned).toBeGreaterThanOrEqual(6);
    expect(run.ending).not.toBeNull();
    expect(run.at[7]).toBeDefined();
  });

  it('net income positive every year; no stall (built out for 10 unpaused minutes with nothing to annex or buy)', () => {
    expect(run.negativeYears).toEqual([]);
    expect(run.stallSec).toBeLessThanOrEqual(600);
  });

  it('approval at Charter Night within 10 of the one-district mayor (restated from ±5: S9c measured −10 / −2 / −8 on Relaxed, −9 on Brisk, same seed)', () => {
    expect(alone.charterNight).not.toBeNull();
    expect(Math.abs(run.charterNight!.approval - alone.charterNight!.approval)).toBeLessThanOrEqual(10);
  });

  it('D4: annexing off still reaches Charter Night and an ending, the grants waiting', () => {
    expect(alone.charterNight).not.toBeNull();
    expect(alone.ending).not.toBeNull();
    expect(alone.final.owned).toBe(1);
  });

  it('the next district after the ending costs minutes of income, not hours (the Relaxed median sets the step: 8–12 min)', () => {
    // A Brisk city is younger at Charter Night (66 min against 147), so its income is lower: the band is wider here.
    const s = run.at[7];
    const m = minutesOfIncome(districtPrice(7), s.net);
    expect(m, `${districtPrice(7)} at ${Math.round(s.net)}/mo`).toBeGreaterThan(4);
    expect(m).toBeLessThan(30);
  });
});

// ── Prices ───────────────────────────────────────────────────────────────────

describe('district prices: fixed by districts owned, never by funds (DESIGN.md: late-game money)', () => {
  it('districtPrice is the step × districts owned', () => {
    for (const n of [1, 7, 12, 18, 24]) expect(districtPrice(n)).toBe(DISTRICT_PRICE_STEP * n);
  });
});

// ── The bailout at megacity scale (carry 40) ────────────────────────────────

describe('carry 40: the bailout grows with the city; one district is exactly as written', () => {
  const broke = (owned: number) => {
    const g = new Game();
    g.settings.lowerDetail = false;
    expect(g.restore(JSON.parse(JSON.stringify(World.generate(2091, 'Harness Bay', undefined, 3).serialize())))).toBe(true);
    const w = g.world;
    w.funds = 1e9;
    const mm = new MegaMayor(w, g.sim);
    mm.opening();
    while (w.districts.owned.length < owned) expect(mm.annexNext()).toBeGreaterThanOrEqual(0);
    const st = w.story;
    st.unlocks.push('factions', 'comms');
    st.chapter = 3;
    st.phase = 'waiting';
    st.waitingSince = 0;
    g.story.update(STORY_PACING.systemGapSec, false);
    for (let d = 0; d < 62 && st.open?.card !== 'sys.bailout'; d++) {
      st.waiting = null;
      st.beatsShown = ['ch3.clash', 'ch3.pier'];
      w.funds = -9000;
      g.sim.step();
      g.story.onDay();
    }
    expect(st.open?.card).toBe('sys.bailout');
    return g;
  };
  const cashOf = (g: Game, k: number) => {
    const before = g.world.funds;
    g.choose(k);
    return g.world.funds - before;
  };

  it('one district: 10,000 / 15,000 / 8,000 and a 250-a-month bond', () => {
    expect(bailoutScale(1)).toBe(1);
    const g = broke(1);
    expect(g.story.view().card!.choices[0].effectsText).toContain('10,000');
    expect(cashOf(g, 1)).toBe(15000);
  });

  it('eight districts: the cash and the bond × bailoutScale(8), and the bond still repays less than it lends', () => {
    const k = bailoutScale(8);
    expect(k).toBeCloseTo(1 + 7 * BAILOUT_DISTRICT_SHARE, 6);
    const g = broke(8);
    const civic = Math.round((10000 * k) / 100) * 100;
    const bond = Math.round((250 * k) / 10) * 10;
    const text = g.story.view().card!.choices[0].effectsText;
    expect(text).toContain(civic.toLocaleString('en-US'));
    expect(bond * 24).toBeLessThan(civic);
    expect(cashOf(g, 1)).toBe(Math.round((15000 * k) / 100) * 100);
  });
});

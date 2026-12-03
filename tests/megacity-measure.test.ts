// The megacity measurement plan (docs/MEGACITY.md §11.4, Step 9). Skipped unless MEASURE=1; seeds 2091, 7 and 31; one
// printed table per scenario. MEASURE_ONLY=D1,D15,... picks scenarios (they run for minutes each, so a sitting runs a
// few vitest processes side by side); MEASURE_OUT=dir also writes each run as JSON there.
//
//   M1   the pinned v3 saves loaded in this build against their v3 measurement (S1's dynamic half was exact at the
//        Step 0a part-1 commit, tests/megacity-scale.test.ts with UNITS_ONLY=1; this prints today's drift from v3).
//   M2   D1: the MegaMayor under the PACING harness on a 3×3 region, Relaxed, speed 1, to Charter Night + 60 min;
//        D1s3: the speed-3 variant; D15 / D15buy: the 5×5 region to Charter Night + 4 h, never buying / buying;
//        D4: annexing off on every pace; END: every ending's claims at Charter Night with a policy for its faction.
//        (S2 / S4: MEASURE=1 tests/megacity-scale.test.ts prints them; D2, D3, D6: their unit tests.)
//   M3   megacityFixture(n) on 3×3 (1, 3, 5, 9) and 5×5 (1, 9, 25; 25 also asleep 'auto' and 'forced'): whole-day step,
//        recomputeAll, recomputeAround over random actions, Game.restore and the save size, p50 / p95 / max.
//
// Price rule (§3.2, §3.8): a purchase should cost 8–12 unpaused minutes of the median city's net income at speed 1 at
// that size. A month is 30 days × 0.5 s = 15 s at speed 1, so a minute is 4 months of net income.

import { describe, expect, it } from 'vitest';
import { applyAction } from '../src/game/actions';
import { DISTRICT_PRICE_STEP, districtPrice } from '../src/game/config';
import { Game } from '../src/game/game';
import { Rng } from '../src/game/rng';
import { evalCond, storyContent } from '../src/game/story/conditions';
import type { EndingId, FactionId } from '../src/game/story/types';
import type { BuildingType, Region, SaveData, StoryPace } from '../src/game/types';
import { cachedMegacity, favour, megacitySim, minutesOfIncome, playMegaAsync, powerOf, type MegaPick, type MegaRun } from './megacity-fixture';
import { measureSave } from './megacity-s1';
import { yieldToLoop } from './yield';

const env: Record<string, string | undefined> = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const MEASURE = env.MEASURE === '1';
const ONLY = (env.MEASURE_ONLY ?? '').split(',').filter(Boolean);
const want = (k: string) => MEASURE && (!ONLY.length || ONLY.includes(k));
const OUT = env.MEASURE_OUT ?? '';
const SEEDS = [2091, 7, 31];

/** Write a run as JSON under MEASURE_OUT (Node's fs, loaded only when asked: the suite has no Node types). */
async function dump(name: string, data: unknown): Promise<void> {
  if (!OUT) return;
  const mod = 'node:fs';
  const fs = (await import(/* @vite-ignore */ mod)) as { mkdirSync(p: string, o: { recursive: boolean }): void; writeFileSync(p: string, d: string): void };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(`${OUT}/${name}.json`, JSON.stringify(data));
}

const min = (s: number) => (s < 0 ? '—' : (s / 60).toFixed(1));
const k = (n: number) => (Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : Math.abs(n) >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : n.toFixed(0));
const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};
const pct = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};

/** One D1 / D1-5 row: chapter starts, Charter Night, the end of the run and the stall and quiet readings. */
function row(name: string, r: MegaRun): string {
  const ch = r.chapters.map((c) => `${c.n}:${c.withGrants}`).join(' ');
  const cn = r.charterNight;
  const bop = cn ? `${cn.power.board.toFixed(0)}/${cn.power.basalt.toFixed(0)}/${cn.power.nacre.toFixed(0)}` : '—';
  const ms = r.milestones.filter((m) => m.pop >= 6_000_000).map((m) => `${k(m.pop)}@${min(m.sec - r.endingSec)}`).join(' ');
  return [
    name,
    ch,
    cn ? `${min(cn.sec)} min, ${k(cn.pop)}, ${cn.owned} owned, net ${k(cn.net)}/mo, appr ${cn.approval.toFixed(0)}, BoP ${bop}, ok ${cn.ok.join('+')}` : 'no Charter Night',
    `end: ${r.final.owned} owned, ${k(r.final.pop)}, net ${k(r.final.net)}/mo, funds ${k(r.final.funds)}`,
    `whole ${r.wholeSec < 0 ? '—' : `+${min(r.wholeSec - r.endingSec)} min`}`,
    `stall ${min(r.stallSec)} min (${r.stallEndSec <= r.endingSec || r.endingSec <= 0 ? "before" : "after"} the ending), quiet ${min(r.quietSecToWhole)} / ${min(r.quietSec)} min`,
    `neg years ${r.negativeYears.length ? r.negativeYears.join(',') : 'none'}`,
    `goals ${r.goals.length} (${r.goals.filter((g) => g.late).length} late)`,
    ms ? `6M+ ${ms}` : '',
  ].join(' | ');
}

function purchases(r: MegaRun): string {
  return r.annexes
    .filter((a) => a.bought)
    .map((a) => `${a.owned}:${k(a.price)}=${a.minutes.toFixed(1)}m`)
    .join(' ');
}

/** Net a month and the price in minutes when the city first owned n districts. */
function sizes(runs: MegaRun[]): string[] {
  const out: string[] = [];
  for (const n of [7, 9, 12, 18, 24]) {
    const at = runs.map((r) => r.at[n]).filter(Boolean);
    if (!at.length) continue;
    const net = median(at.map((s) => s.net));
    const price = districtPrice(n);
    out.push(
      `${n} owned: net ${at.map((s) => k(s.net)).join(' ')} (median ${k(net)}/mo, ${k(net * 4)}/min); price ${k(price)} = ${minutesOfIncome(price, net).toFixed(1)} min; step for 10 min ${k((net * 40) / n)}`,
    );
  }
  return out;
}

describe.skipIf(!MEASURE)('MEASURE: megacity (docs/MEGACITY.md §11.4)', () => {
  it.skipIf(!want('M1'))('M1: the pinned v3 saves in this build against their v3 measurement', async () => {
    const files = import.meta.glob<SaveData>('./fixtures/v3-*.json', { eager: true, import: 'default' });
    const base = (await import('./fixtures/v3-baseline.json')).default as { s1: Record<string, { load: { pop: number; jobsCom: number; jobsInd: number; income: number; expenses: number; avgTraffic: number; avgLandValue: number; approval: number } }> };
    const lines: string[] = ['save | residents ×10 | jobs ×10 | income | expenses | traffic Δ | land value Δ | approval Δ'];
    for (const [path, save] of Object.entries(files)) {
      const n = path.replace(/^.*\/(v3-[^/]+)\.json$/, '$1');
      const b = base.s1[n]?.load;
      if (!b || save.version !== 3) continue;
      const a = measureSave(save).load;
      lines.push(
        `${n} | ${(a.pop / (b.pop * 10)).toFixed(3)} | ${((a.jobsCom + a.jobsInd) / ((b.jobsCom + b.jobsInd) * 10)).toFixed(3)} | ${(a.income / b.income).toFixed(3)} | ${(a.expenses / b.expenses).toFixed(3)} | ${(a.avgTraffic - b.avgTraffic).toFixed(3)} | ${(a.avgLandValue - b.avgLandValue).toFixed(3)} | ${(a.approval - b.approval).toFixed(1)}`,
      );
    }
    console.log(`M1\n${lines.join('\n')}`);
  }, 600_000);

  it.skipIf(!want('D1'))('M2 D1: MegaMayor, 3×3, Relaxed, speed 1, to Charter Night + 60 min (3 seeds)', async () => {
    const runs: MegaRun[] = [];
    for (const seed of SEEDS) {
      const { run } = await playMegaAsync({ region: 3, seed, pace: 'relaxed', afterEndingSec: 3600 });
      await dump(`D1-${seed}`, run);
      runs.push(run);
    }
    console.log(`D1 (step ${DISTRICT_PRICE_STEP})\n${runs.map((r) => row(`seed ${r.opts.seed}`, r)).join('\n')}\n${sizes(runs).join('\n')}`);
  }, 3_600_000);

  it.skipIf(!want('D1s3'))('M2 D1 speed 3: MegaMayor, 3×3, Relaxed, speed 3, to Charter Night + 60 min (seed 2091)', async () => {
    // 16 days a second: the harness's default 144,000-day cap would end the run 9,000 s in, a few minutes past the ending.
    const { run } = await playMegaAsync({ region: 3, seed: 2091, pace: 'relaxed', secPerDay: 1 / 16, afterEndingSec: 3600, maxDays: 220_000 });
    await dump('D1s3-2091', run);
    console.log(`D1 speed 3\n${row('seed 2091', run)}\n${sizes([run]).join('\n')}`);
  }, 7_200_000);

  for (const buy of [false, true])
    for (const seed of SEEDS)
      it.skipIf(!want(buy ? 'D15buy' : 'D15'))(`M2 D1-5: MegaMayor, 5×5, Relaxed, to Charter Night + 4 h, ${buy ? 'buying' : 'never buying'}, seed ${seed}`, async () => {
        const { run } = await playMegaAsync({ region: 5, seed, pace: 'relaxed', afterEndingSec: 4 * 3600, buy });
        await dump(`D15${buy ? 'buy' : ''}-${seed}`, run);
        console.log(`D1-5 ${buy ? 'buying' : 'no buying'} (step ${DISTRICT_PRICE_STEP})\n${row(`seed ${seed}`, run)}\npurchases ${purchases(run)}\n${sizes([run]).join('\n')}`);
      }, 7_200_000);

  it.skipIf(!want('D4'))('M2 D4: annexing off, 3×3, every pace: Charter Night and an ending; the one-district approval', async () => {
    const lines: string[] = [];
    // MEASURE_D4_SEEDS=7,31 (and MEASURE_D4_PACES) compare D1's other seeds with the one-district mayor on the same seed.
    const seeds = (env.MEASURE_D4_SEEDS ?? '2091').split(',').map(Number);
    const paces = (env.MEASURE_D4_PACES ?? 'relaxed,normal,brisk').split(',') as StoryPace[];
    for (const seed of seeds) for (const pace of paces) {
      const { run } = await playMegaAsync({ region: 3, seed, pace, annex: false, afterEndingSec: 600 });
      await dump(`D4-${pace}${seed === 2091 ? '' : `-${seed}`}`, run);
      lines.push(`${pace}${seed === 2091 ? '' : ` seed ${seed}`}: ${row('no annex', run)} | grants waiting ${run.final.owned === 1 ? 'yes' : 'no'} | approval by year ${run.years.map((y) => y.approval.toFixed(0)).join(' ')}`);
    }
    console.log(`D4\n${lines.join('\n')}`);
  }, 3_600_000);

  /** The first valid spot for `t` on owned land, by the player's own tools (plan, then apply). */
  const placeAnywhere = (g: Game, t: BuildingType): boolean => {
    const w = g.world;
    const R = w.region;
    g.setTool(t);
    for (const s of w.districts.owned)
      for (let y = Math.floor(s / R) * 64 + 2; y < Math.floor(s / R) * 64 + 60; y++)
        for (let x = (s % R) * 64 + 2; x < (s % R) * 64 + 60; x++)
          if (g.plan({ x, y }, { x, y }).valid) return g.apply({ x, y }, { x, y }).valid;
    return false;
  };
  const POLICY: Record<Exclude<EndingId, 'quiet'>, MegaPick> = {
    ironwork: favour('basalt'),
    pearl: favour('nacre'),
    lowcrown: favour('undertow', 'kites'),
    ledger: favour('board'),
  };
  const NUDGE: Record<Exclude<EndingId, 'quiet'>, FactionId[]> = { ironwork: ['basalt'], pearl: ['nacre'], lowcrown: ['undertow', 'kites'], ledger: ['board'] };
  // What a player working toward each ending builds besides answering cards (MEGACITY carry 48): its faction's buildings.
  const BUILDS: Record<Exclude<EndingId, 'quiet'>, Partial<Record<BuildingType, number>>> = {
    ironwork: { foundry: 4, spire: 2, hexworks: 1 },
    pearl: { pearlatrium: 1, spire: 2, glarewall: 6 },
    lowcrown: { tidemarket: 1, hullhouse: 1, roost: 1, kitemast: 1 },
    // 16 on top of the grid's own (≈ 24 precincts in all): on Brisk 8 read approval 62 at Charter Night, 12 read 63, 16 read 66.
    ledger: { charterhall: 1, precinct: 16, clinic: 16 },
  };
  // A player after the Ledger also keeps taxes low for approval (65%+ is one of its claims; 8% is neutral, 9% the default).
  const TAX: Partial<Record<EndingId, number>> = { ledger: Number(env.MEASURE_LEDGER_TAX ?? 6) };
  for (const pace of ['relaxed', 'normal', 'brisk'] as StoryPace[])
    it.skipIf(!want(`END-${pace}`) && !want('END'))(`M2 endings: each ending's claims at Charter Night with a policy for its faction, 3×3, ${pace}`, async () => {
      const lines: string[] = [];
      for (const [id, pick] of Object.entries(POLICY) as [EndingId, MegaPick][]) {
        if (env.MEASURE_ENDING && env.MEASURE_ENDING !== id) continue;
        // A player after Ironwork leases Tarmac Reach to Basalt; every other policy keeps the harness's Nacre lease.
        const { run, game } = await playMegaAsync({ region: 3, seed: 2091, pace, afterEndingSec: 0, pick, stopAtCharterNight: true, lease: id === 'ironwork' ? 'basalt' : 'nacre', annex: env.MEASURE_ANNEX !== 'off', builds: env.MEASURE_BUILDS === 'off' ? undefined : BUILDS[id as Exclude<EndingId, 'quiet'>], sponsor: id === 'ironwork' ? 'basalt' : undefined, taxRate: TAX[id] });
        await dump(`END-${pace}-${id}`, run.charterNight);
        const cn = run.charterNight;
        const c = cn?.claims.find((x) => x.id === id);
        // carry 48: the one-district harness needed favor +30 for its faction to open these endings; the same nudge here.
        const st = game.world.story;
        for (const f of NUDGE[id as Exclude<EndingId, 'quiet'>]) st.favor[f] = (st.favor[f] ?? 0) + 30;
        const e = storyContent().ending.get(id)!;
        let still = e.claims.filter((k) => !evalCond(game.world, k.cond)).map((k) => k.label);
        // Allied with Basalt, the player can raise the Hexworks (gated on allied): place one and let a month run.
        let hex = '';
        if (id === 'ironwork' && still.length && placeAnywhere(game, 'hexworks')) {
          for (let d = 0; d < 30; d++) game.sim.step();
          still = e.claims.filter((k) => !evalCond(game.world, k.cond)).map((k) => k.label);
          hex = ` (and the Hexworks it unlocks: basalt ${powerOf(game.world).basalt.toFixed(0)}%)`;
        }
        lines.push(`${pace} ${id}: ${cn ? `${min(cn.sec)} min, ${k(cn.pop)}, ${cn.owned} owned, approval ${cn.approval.toFixed(0)}, ok ${cn.ok.join('+')}; ${id} ${c?.ok ? 'OPEN' : `missing ${c?.failed.join(', ')}`}; with favor +30${hex}: ${still.length ? `missing ${still.join(', ')}` : 'OPEN'}` : 'no Charter Night'}; BoP ${cn ? Object.entries(cn.power).map(([f, v]) => `${f} ${v.toFixed(0)}`).join(' ') : ''}`);
      }
      console.log(`Endings\n${lines.join('\n')}`);
    }, 3_600_000);

  it.skipIf(!want('M3'))('M3: the fixture at 1, 3, 5, 9 (3×3) and 1, 9, 25 (5×5) districts', async () => {
    const lines: string[] = ['region n | step p50/p95/max | recomputeAll p50/max | after an action p50/p95 | restore p50 | save KB'];
    const cases: [Region, number, ('off' | 'auto' | 'forced')?][] = [
      [3, 1],
      [3, 3],
      [3, 5],
      [3, 9],
      [5, 1],
      [5, 9],
      [5, 25],
      [5, 25, 'auto'],
      [5, 25, 'forced'],
    ];
    for (const [region, n, sleep] of cases) {
      await yieldToLoop(); // a turn between cases (vitest's RPC timeout, tests/yield.ts)
      const w = cachedMegacity(region, n);
      const sim = megacitySim(w, true);
      if (sleep) sim.sleep = sleep;
      for (let i = 0; i < 30; i++) sim.step();
      const step: number[] = [];
      for (let i = 0; i < 120; i++) {
        const t = performance.now();
        sim.step();
        step.push(performance.now() - t);
      }
      const all: number[] = [];
      for (let i = 0; i < 8; i++) {
        const t = performance.now();
        sim.recomputeAll();
        all.push(performance.now() - t);
      }
      const rng = new Rng(n * 31 + region);
      const around: number[] = [];
      const owned = w.districts.owned;
      for (let i = 0; i < 60; i++) {
        const s = owned[Math.floor(rng.next() * owned.length)];
        const x = (s % region) * 64 + 2 + Math.floor(rng.next() * 60);
        const y = Math.floor(s / region) * 64 + 2 + Math.floor(rng.next() * 60);
        const plan = applyAction(w, rng.next() < 0.5 ? 'bulldoze' : 'road', { x, y }, { x: x + 2, y });
        const t = performance.now();
        sim.recomputeAround({ x0: x - 1, y0: y - 1, x1: x + 3, y1: y + 1 });
        around.push(performance.now() - t);
        void plan;
      }
      const json = JSON.stringify({ ...w.serialize(), savedAt: 0 });
      const restore: number[] = [];
      for (let i = 0; i < 3; i++) {
        const g = new Game();
        const t = performance.now();
        g.restore(JSON.parse(json));
        restore.push(performance.now() - t);
      }
      lines.push(
        `${region}×${region} ${n}${sleep ? ` ${sleep}` : ''} | ${pct(step, 0.5).toFixed(2)}/${pct(step, 0.95).toFixed(2)}/${Math.max(...step).toFixed(2)} | ${median(all).toFixed(1)}/${Math.max(...all).toFixed(1)} | ${median(around).toFixed(2)}/${pct(around, 0.95).toFixed(2)} | ${median(restore).toFixed(0)} | ${(json.length / 1024).toFixed(0)}`,
      );
    }
    console.log(`M3 (vitest, this container; §11.6 holds the bundle numbers)\n${lines.join('\n')}`);
    expect(lines.length).toBe(cases.length + 1);
  }, 1_800_000);
});

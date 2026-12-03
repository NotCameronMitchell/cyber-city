// The megacity fixture (docs/MEGACITY.md §11.4, WP-1; Step 9 extends it): a world of either region with n slots
// owned and built, centre first, then ring 1, then ring 2, with World mutators only (so it does not depend on
// WP-2's tools). Each slot is §2.1's fill: a road every 4 tiles, 3×3 blocks zoned at levels 1–3 with tiers, a
// reactor every 9th block and a service every 7th; generated water is left as it is.

import { FACTION_IDS, districtPrice } from '../src/game/config';
import { districtDayUnit } from '../src/game/districts/daily';
import { updateDistrictLayers } from '../src/game/districts/effects';
import { ringOf, slotNeighbours, slotRect } from '../src/game/districts/slots';
import { Game } from '../src/game/game';
import { Rng } from '../src/game/rng';
import { Simulation } from '../src/game/sim';
import { powerShare } from '../src/game/story/factions';
import type { EndingId, FactionId } from '../src/game/story/types';
import { DAYS_PER_MONTH, Terrain, type BuildingType, type DistrictKind, type Region, type SlotId, type StoryPace, type WealthTier } from '../src/game/types';
import { World } from '../src/game/world';
import { ScriptedMayor } from './helpers';
import { yieldToLoop } from './yield';

const SERVICES: BuildingType[] = ['precinct', 'clinic', 'datahub', 'maglev', 'plaza', 'spire'];

/** Slots of a region in fixture order: the centre, then ring 1, then ring 2, lowest id first within a ring. */
export function fixtureOrder(region: Region): SlotId[] {
  return Array.from({ length: region * region }, (_, s) => s).sort((a, b) => ringOf(region, a) - ringOf(region, b) || a - b);
}

/** Build one 64×64 slot with §2.1's fill (`salt` varies the block pattern per slot). */
export function fillSlot(w: World, slot: SlotId, salt = 0): void {
  const r = slotRect(w, slot);
  const x0 = r.x0;
  const y0 = r.y0;
  for (let y = y0; y < y0 + 64; y++)
    for (let x = x0; x < x0 + 64; x++) if ((x - x0) % 4 === 0 || (y - y0) % 4 === 0) w.setRoad(x, y);
  let k = salt;
  for (let by = 0; by < 16; by++)
    for (let bx = 0; bx < 16; bx++) {
      const x = x0 + bx * 4 + 1;
      const y = y0 + by * 4 + 1;
      if (x + 2 >= x0 + 64 || y + 2 >= y0 + 64) continue;
      k++;
      if (k % 9 === 0) {
        w.addBuilding('reactor', x, y);
        continue;
      }
      if (k % 7 === 0) {
        w.addBuilding(SERVICES[k % SERVICES.length], x, y);
        continue;
      }
      const zone = k % 3 === 0 ? 3 : k % 3 === 1 ? 1 : 2;
      for (let dy = 0; dy < 3; dy++)
        for (let dx = 0; dx < 3; dx++) {
          const t = w.tileAt(x + dx, y + dy);
          if (!t || t.terrain !== Terrain.Land || t.buildingId >= 0) continue;
          w.setZone(x + dx, y + dy, zone);
          w.setLevel(x + dx, y + dy, 1 + ((dx + dy + k) % 3), false, ((dx * 7 + dy * 3 + k) % 3) as WealthTier);
        }
    }
}

/** Own and build `n` slots of `world` in fixture order (annexing the ones it does not own yet). Returns the slots. */
export function megacityFixture(world: World, n: number): SlotId[] {
  const pick = fixtureOrder(world.region as Region).slice(0, n);
  world.funds = 1e9;
  world.maxPopulation = 1e9;
  for (const s of pick) if (!world.slotOwned[s]) world.annex(s);
  pick.forEach((s, i) => fillSlot(world, s, i * 3));
  return pick;
}

/** A fresh world of the region with `n` built slots (seed 99, as the device bench). */
export function megacityWorld(region: Region, n: number, seed = 99): World {
  const w = new World(seed, 'Megacity', undefined, region);
  megacityFixture(w, n);
  return w;
}

/**
 * A Simulation over the world, random events off, recomputed. `daily`: with the district daily hook as Game installs
 * it (the stepped districtDayUnit, the district part built first), so budgets and slices measure the game's real day.
 */
export function megacitySim(w: World, daily = false): Simulation {
  const sim = new Simulation(w);
  sim.options.events = false;
  if (daily) {
    updateDistrictLayers(w, true);
    sim.districtUnit = districtDayUnit;
  }
  sim.recomputeAll();
  return sim;
}

/** Cache of built fixtures per file run (a 25-district world takes ≈ 0.3 s to build and recompute). */
const cache = new Map<string, string>();
/** A world built once per (region, n) and handed out as a fresh copy (serialize → deserialize). */
export function cachedMegacity(region: Region, n: number): World {
  const key = `${region}:${n}`;
  let json = cache.get(key);
  if (!json) {
    json = JSON.stringify(megacityWorld(region, n).serialize());
    cache.set(key, json);
  }
  return World.deserialize(JSON.parse(json));
}

/** The kind order MegaMayor annexes candidates in (§11.3 D1: "candidates in a fixed kind order"). */
export const MEGA_KIND_ORDER: readonly DistrictKind[] = ['flats', 'bazaar', 'terraces', 'reedmere', 'shoals', 'skeleton', 'tarmac', 'sunk'];


/** The power arrays the per-component power rule reads (Simulation keeps its PowerGrid private; tests only). */
interface PowerView {
  readonly comp: Int32Array;
  readonly compSupply: Float64Array;
  readonly compDemand: Float64Array;
}

/**
 * The MegaMayor (MEGACITY §11.4, WP-1; Step 9 adds the per-component power rule, the district's own residents for its
 * services and the PACING harness `playMega` below): a ScriptedMayor per owned district, each on its own grid centred in
 * its slot and counting only its own lots and services, plus annexing. `annex` performs an annex and says whether it
 * happened (default: the structural World.annex; a Game passes `(s) => game.annex(s, lease).ok`), `opens` filters
 * candidates (the Sunk opens after `ch4.brine`, a story rule).
 *
 * A turn (monthly): power first, per power component (districts are not joined by road, so each grid is its own
 * component until the player links them; the first district of a component short of 25% headroom places a plant), then
 * every district's zones and services, then one recomputeAll for the city (a lone ScriptedMayor recomputes after its own
 * turn; nine of them each recomputing a 9-district city cost more than the sim).
 */
export class MegaMayor {
  readonly mayors = new Map<SlotId, ScriptedMayor>();
  private readonly annexFn: (slot: SlotId) => boolean;
  private readonly opens: (slot: SlotId) => boolean;

  constructor(
    readonly world: World,
    readonly sim: Simulation,
    opts: { annex?: (slot: SlotId) => boolean; opens?: (slot: SlotId) => boolean } = {},
  ) {
    this.annexFn =
      opts.annex ??
      ((s) => {
        this.world.annex(s);
        return this.world.slotOwned[s] === 1;
      });
    this.opens = opts.opens ?? ((s) => this.world.districts.kinds[s] !== 'sunk');
  }

  /** Residents of one owned district (the census of the last day). */
  residentsOf(slot: SlotId): number {
    for (const d of this.world.stats.districts) if (d.slot === slot) return d.residents;
    return 0;
  }

  /** The mayor of a slot, its grid centred in the slot (the 64 map's offset: 10 tiles in). */
  private mayorOf(slot: SlotId): ScriptedMayor {
    let m = this.mayors.get(slot);
    if (!m) {
      const r = slotRect(this.world, slot);
      m = new ScriptedMayor(this.world, this.sim, {
        ox: r.x0 + 10,
        oy: r.y0 + 10,
        ownGrid: true,
        power: false,
        recompute: false,
        popOf: () => this.residentsOf(slot),
      });
      this.mayors.set(slot, m);
    }
    return m;
  }

  /** Open every owned district (each mayor's opening: a power plant and a few blocks). */
  opening(): void {
    for (const s of this.world.districts.owned) if (!this.mayors.has(s)) this.mayorOf(s).opening();
  }

  /** Locked slots next to owned land that may open, in MEGA_KIND_ORDER, lowest slot first within a kind. */
  candidates(): SlotId[] {
    const w = this.world;
    const R = w.region as Region;
    const out = new Set<SlotId>();
    for (const s of w.districts.owned) for (const n of slotNeighbours(R, s)) if (!w.slotOwned[n] && this.opens(n)) out.add(n);
    const rank = (s: SlotId) => {
      const k = MEGA_KIND_ORDER.indexOf(w.districts.kinds[s]);
      return k < 0 ? MEGA_KIND_ORDER.length : k;
    };
    return [...out].sort((a, b) => rank(a) - rank(b) || a - b);
  }

  /** Annex the first candidate and open it (its mayor's opening). Returns the slot, or −1 when none could be annexed. */
  annexNext(): SlotId {
    for (const s of this.candidates()) {
      if (!this.annexFn(s)) continue;
      this.mayorOf(s).opening();
      return s;
    }
    return -1;
  }

  /** One planning turn of every district's mayor (call monthly). */
  turn(): void {
    const power = (this.sim as unknown as { power: PowerView }).power;
    const done = new Set<number>();
    for (const s of this.world.districts.owned) {
      const m = this.mayorOf(s);
      const c = power.comp[m.hubIndex] ?? -1;
      if (c >= 0 && done.has(c)) continue;
      if (c >= 0) done.add(c);
      if (m.powerTurn(c >= 0 ? power.compSupply[c] : 0, c >= 0 ? power.compDemand[c] : 0) && c >= 0) done.add(c);
    }
    for (const s of this.world.districts.owned) this.mayorOf(s).turn();
    this.sim.recomputeAll();
  }

  /** The least-built district's share of used blocks (1: every grid is full). */
  get usedShare(): number {
    let lo = 1;
    for (const s of this.world.districts.owned) lo = Math.min(lo, this.mayorOf(s).usedShare);
    return lo;
  }
}

// ── The PACING harness with districts (MEGACITY §11.3 D1, D1-5, D4; Step 9) ──────────────────────────────────────

/** A choice policy: the index of the choice to take on an open card. */
export type MegaPick = (id: string, choices: { locked?: string; hints?: { k: string; f?: string; dir?: number; pips?: number }[] }[], rng: Rng) => number;

/** Favour one or more factions: the unlocked choice whose hints push them up the most (ties random). */
export function favour(...fs: FactionId[]): MegaPick {
  return (_id, choices, rng) => {
    let best = -1;
    let score = -Infinity;
    choices.forEach((c, k) => {
      if (c.locked) return;
      let v = 0;
      for (const h of c.hints ?? []) if (h.k === 'favor' && h.f && fs.includes(h.f as FactionId)) v += (h.dir ?? 0) * (h.pips ?? 0);
      if (v > score || (v === score && rng.next() < 0.5)) {
        score = v;
        best = k;
      }
    });
    return best < 0 ? 0 : best;
  };
}

export interface MegaRunOptions {
  region: Region;
  seed: number;
  pace: StoryPace;
  /** Real seconds per sim day: 0.5 = speed 1 (the PACING harness), 1/16 = speed 3. */
  secPerDay?: number;
  /** Unpaused seconds to play past the ending (D1: 3,600; D1-5: 14,400). */
  afterEndingSec: number;
  /** false: never annex (D4); grants pile up. */
  annex?: boolean;
  /** Buy a district whenever one is affordable after the ending (D1-5's buying run). */
  buy?: boolean;
  /** Unpaused seconds before a waiting story message is opened (the PACING harness: 15). */
  readDelaySec?: number;
  /** Share of COMMS cards the player opens when they arrive (the PACING harness: half). */
  answerPending?: number;
  /** Choice policy (default: random among the unlocked choices). */
  pick?: MegaPick;
  /** Ending on Charter Night among the selectable ones (default: random). */
  ending?: (ok: EndingId[], rng: Rng) => EndingId;
  /** Stop at Charter Night (before choosing an ending): the claims are what the run is for. */
  stopAtCharterNight?: boolean;
  /** Tarmac Reach's lease. */
  lease?: 'nacre' | 'basalt';
  /**
   * Faction buildings a player working toward an ending builds (city-wide caps): one a month at most, in this order, in
   * the first district whose grid has room, while it is unlocked and affordable with 20,000 to spare.
   */
  builds?: Partial<Record<BuildingType, number>>;
  /** The corp a player names as each new Spire's sponsor (the Spire step; unset reads as Nacre). */
  sponsor?: 'basalt' | 'nacre';
  /** The tax rate the player sets after the opening (default: the game's own). */
  taxRate?: number;
  /** Hard stop in sim days. */
  maxDays?: number;
}

export interface MegaSnapshot {
  sec: number;
  tick: number;
  pop: number;
  owned: number;
  funds: number;
  /** Net income a month (the mean of the budget's last 12 settled months). */
  net: number;
  approval: number;
  power: Record<FactionId, number>;
}

export interface MegaRun {
  opts: MegaRunOptions;
  /** Each chapter start: districts owned, and owned plus grants waiting. */
  chapters: { n: number; sec: number; owned: number; withGrants: number }[];
  /** Charter Night (the first one), with the endings whose claims all hold. */
  charterNight: (MegaSnapshot & { ok: EndingId[]; claims: { id: EndingId; ok: boolean; failed: string[] }[] }) | null;
  ending: EndingId | null;
  endingSec: number;
  years: MegaSnapshot[];
  annexes: { sec: number; slot: SlotId; kind: DistrictKind; owned: number; bought: boolean; price: number; minutes: number }[];
  goals: { sec: number; id: string; slot: SlotId; late: boolean }[];
  milestones: { sec: number; pop: number; title: string }[];
  /** Snapshots when the city first owned n districts (n = 7, 9, 12, 18, 24, 25). */
  at: Record<number, MegaSnapshot>;
  /** Longest stretch (unpaused s) with the land built out, no grant waiting and no affordable purchase (D1's stall). */
  stallSec: number;
  /** Unpaused second the longest stall ended (with the ending's second, it says whether it came before the ending). */
  stallEndSec: number;
  /** Longest stretch after the ending without a new district, a district goal or a milestone (s), and the same up to the region being whole. */
  quietSec: number;
  quietSecToWhole: number;
  /** Unpaused second the region became whole (−1: never). */
  wholeSec: number;
  /** Years whose 12 settled months summed negative (after the first). */
  negativeYears: number[];
  final: MegaSnapshot;
  days: number;
}

export const powerOf = (w: World): Record<FactionId, number> => {
  const out = {} as Record<FactionId, number>;
  for (const f of FACTION_IDS) out[f] = powerShare(w, f);
  return out;
};

/** The monthly net income: the mean of the budget's settled months (the projection before the first settles). */
export function netMonthly(w: World): number {
  const h = w.budget.history;
  if (!h.length) return w.budget.income - w.budget.expenses;
  return h.reduce((a, b) => a + b, 0) / h.length;
}

/** Unpaused minutes of net income at speed 1 a price costs (a month is 30 days × 0.5 s = 15 s at speed 1). */
export const minutesOfIncome = (price: number, net: number): number => (net > 0 ? price / (net * 4) : Infinity);

function snap(g: Game): MegaSnapshot {
  const w = g.world;
  return { sec: g.story.activeSec, tick: w.tick, pop: w.stats.population, owned: w.districts.owned.length, funds: w.funds, net: netMonthly(w), approval: w.stats.approval, power: powerOf(w) };
}

/**
 * The MegaMayor under the PACING harness (§11.3 D1 / D1-5 / D4): a Game on a generated region, driven a sim day at a
 * time on unpaused real seconds (`secPerDay`), story messages read after `readDelaySec`, `answerPending` of the COMMS
 * cards opened as they arrive, choices by `pick`; the MegaMayor builds every owned district each month and annexes as
 * soon as a grant waits (candidates in MEGA_KIND_ORDER through Game.annex, so the Sunk's story gate holds), and after
 * the ending buys whenever a district is affordable (`buy`). The epilogue grant clock runs as Game.update runs it.
 */
export function playMega(opts: MegaRunOptions): { game: Game; run: MegaRun } {
  const it = playMegaSteps(opts);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/**
 * playMega with an event-loop turn every sim year: a run of minutes never holds the vitest worker past its 60 s RPC
 * timeout (tests/yield.ts). The same run, day for day.
 */
export async function playMegaAsync(opts: MegaRunOptions): Promise<{ game: Game; run: MegaRun }> {
  const it = playMegaSteps(opts);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    await yieldToLoop();
  }
}

/** The MegaMayor run, yielding once every 360 sim days (playMega runs it out; playMegaAsync turns the loop between). */
function* playMegaSteps(opts: MegaRunOptions): Generator<void, { game: Game; run: MegaRun }, void> {
  const g = new Game();
  g.settings.storyPace = opts.pace;
  g.settings.lowerDetail = false;
  if (!g.restore(JSON.parse(JSON.stringify(World.generate(opts.seed, 'Harness Bay', undefined, opts.region).serialize())))) throw new Error('restore failed');
  const w = g.world;
  const d = g.story;
  const rng = new Rng(opts.seed ^ 0x51a7);
  const dt = opts.secPerDay ?? 0.5;
  const readDelay = opts.readDelaySec ?? 15;
  const answerShare = opts.answerPending ?? 0.5;
  const total = opts.region * opts.region;
  const tickEpilogue = (s: number) => (g as unknown as { tickEpilogue(dt: number): void }).tickEpilogue(s);
  const run: MegaRun = {
    opts,
    chapters: [],
    charterNight: null,
    ending: null,
    endingSec: -1,
    years: [],
    annexes: [],
    goals: [],
    milestones: [],
    at: {},
    stallSec: 0,
    stallEndSec: 0,
    quietSec: 0,
    quietSecToWhole: 0,
    wholeSec: -1,
    negativeYears: [],
    final: snap(g),
    days: 0,
  };
  let lastReward = -1;
  const reward = () => {
    if (run.ending) lastReward = d.activeSec;
  };
  w.events.on('chapter', (c) => run.chapters.push({ n: c.n, sec: d.activeSec, owned: w.districts.owned.length, withGrants: w.districts.owned.length + w.districts.grants }));
  w.events.on('districtGoal', (e) => {
    run.goals.push({ sec: d.activeSec, id: e.id, slot: e.slot, late: !!w.story.ending });
    reward();
  });
  w.events.on('milestone', (m) => {
    run.milestones.push({ sec: d.activeSec, pop: m.pop, title: m.title });
    reward();
  });
  const mm = new MegaMayor(w, g.sim, {
    annex: (s) => {
      const owned = w.districts.owned.length;
      const grants = w.districts.grants;
      const price = districtPrice(owned);
      const r = g.annex(s, opts.lease ?? 'nacre');
      if (!r.ok) return false;
      const bought = grants === 0;
      run.annexes.push({ sec: d.activeSec, slot: s, kind: w.districts.kinds[s], owned: owned + 1, bought, price: bought ? price : 0, minutes: bought ? minutesOfIncome(price, netMonthly(w) || 1) : 0 });
      reward();
      return true;
    },
    opens: () => true,
  });
  const cityCount = (t: BuildingType) => {
    let n = 0;
    for (const b of w.buildings.values()) if (b.type === t) n++;
    return n;
  };
  const build = (caps: Partial<Record<BuildingType, number>>) => {
    for (const [t, cap] of Object.entries(caps) as [BuildingType, number][]) {
      if (cityCount(t) >= cap) continue;
      for (const s of w.districts.owned)
        if (mm.mayors.get(s)?.build(t, 20000)) {
          if (t === 'spire' && opts.sponsor) for (const b of w.buildings.values()) if (b.type === 'spire' && !b.sponsor) b.sponsor = opts.sponsor;
          return;
        }
    }
  };
  mm.opening();
  if (opts.taxRate !== undefined) g.setTax(opts.taxRate);
  const answer = () => {
    for (let guard = 0; guard < 40 && d.blocking; guard++) {
      const st = w.story;
      if (st.flags.charterNightOpen && !st.open) {
        const v = d.view();
        const ok = v.claims.filter((c) => c.ok).map((c) => c.id);
        if (!run.charterNight) {
          run.charterNight = {
            ...snap(g),
            ok,
            claims: v.claims.map((c) => ({ id: c.id, ok: c.ok, failed: c.rows.filter((r) => !r.ok).map((r) => r.label) })),
          };
          if (opts.stopAtCharterNight) return;
        }
        const pick = opts.ending ? opts.ending(ok, rng) : ok[Math.floor(rng.next() * ok.length)];
        if (!d.chooseEnding(pick ?? 'quiet').ok) d.chooseEnding('quiet');
        continue;
      }
      const v = d.view().card;
      if (!v) break;
      const open = v.choices.map((c, k) => (c.locked ? -1 : k)).filter((k) => k >= 0);
      d.choose(opts.pick ? opts.pick(v.id, v.choices, rng) : (open[Math.floor(rng.next() * open.length)] ?? 0));
    }
  };
  let msg = '';
  let msgAt = 0;
  let pendingId = '';
  let answerThis = false;
  let stall = 0;
  const maxDays = opts.maxDays ?? 400 * 360;
  let landTiles = -1;
  let landOwned = -1;
  const countLand = () => {
    let n = 0;
    for (const s of w.districts.owned) {
      const r = slotRect(w, s);
      for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) if (w.tiles[y * w.N + x].terrain === Terrain.Land) n++;
    }
    return n;
  };
  let day = 0;
  for (; day < maxDays; day++) {
    d.update(dt, false);
    answer();
    if (opts.stopAtCharterNight && run.charterNight) break;
    const wt = w.story.waiting;
    if (wt && wt.card !== msg) {
      msg = wt.card;
      msgAt = d.activeSec;
    } else if (!wt) msg = '';
    if (wt && !w.story.open && d.activeSec - msgAt >= readDelay) {
      d.openWaiting();
      answer();
    }
    const pend = w.story.pending;
    if (pend && pend.card !== pendingId) {
      pendingId = pend.card;
      answerThis = rng.next() < answerShare;
    } else if (!pend) pendingId = '';
    if (pend && !w.story.open && answerThis) {
      d.openPending();
      answer();
    }
    if (opts.stopAtCharterNight && run.charterNight) break;
    g.sim.step();
    d.onDay();
    answer();
    if (opts.stopAtCharterNight && run.charterNight) break;
    tickEpilogue(dt);
    if (w.story.ending && !run.ending) {
      run.ending = w.story.ending;
      run.endingSec = d.activeSec;
      lastReward = d.activeSec;
    }
    // A grant waits: the player opens the City map and annexes now.
    if (opts.annex !== false) while (w.districts.grants > 0 && mm.annexNext() >= 0);
    if (w.tick % DAYS_PER_MONTH === 0) {
      mm.turn();
      if (opts.builds) build(opts.builds);
      if (opts.annex !== false && opts.buy && w.story.ending) {
        while (w.districts.owned.length < total && w.funds >= districtPrice(w.districts.owned.length) && mm.annexNext() >= 0);
      }
    }
    const owned = w.districts.owned.length;
    for (const n of [7, 9, 12, 18, 24, 25]) if (owned >= n && !run.at[n]) run.at[n] = snap(g);
    if (owned >= total && run.wholeSec < 0) {
      run.wholeSec = d.activeSec;
      if (lastReward >= 0) run.quietSecToWhole = Math.max(run.quietSecToWhole, d.activeSec - lastReward);
    }
    // Stall (D1): the land built out (85% of owned land developed, or every grid used), no grant waiting and, after the
    // ending, no affordable purchase while a district is left.
    if (w.tick % 10 === 0) {
      if (landOwned !== owned) {
        landTiles = countLand();
        landOwned = owned;
      }
      let dev = 0;
      for (const c of w.stats.districts) dev += c.developed;
      const builtOut = dev >= 0.85 * landTiles || mm.usedShare >= 0.85;
      const canBuy = !!w.story.ending && owned < total && w.funds >= districtPrice(owned);
      if (builtOut && w.districts.grants === 0 && !canBuy && (owned < total || !w.story.ending)) {
        stall += dt * 10;
        if (stall > run.stallSec) {
          run.stallSec = stall;
          run.stallEndSec = d.activeSec;
        }
      } else stall = 0;
    }
    if (run.ending && lastReward >= 0) {
      const q = d.activeSec - lastReward;
      run.quietSec = Math.max(run.quietSec, q);
      if (run.wholeSec < 0) run.quietSecToWhole = Math.max(run.quietSecToWhole, q);
    }
    if (w.tick % 360 === 0) {
      const y = snap(g);
      run.years.push(y);
      const h = w.budget.history;
      if (run.years.length > 1 && h.length === 12 && h.reduce((a, b) => a + b, 0) < 0) run.negativeYears.push(run.years.length);
    }
    if (run.ending && d.activeSec - run.endingSec >= opts.afterEndingSec) break;
    if (day % 360 === 359) yield;
  }
  run.days = day;
  run.final = snap(g);
  return { game: g, run };
}

// ─────────────────────────────────────────────────────────────────────────────
// Power grid. Roads, zone tiles (any level) and building tiles conduct.
// Each 4-connected conductor component pools the output of its online plants;
// when demand exceeds supply, power is handed out in BFS order outward from
// the plants, so the brownout hits the far end of the grid first.
//
// Story hooks (§10.6): plant supply × mods.powerSupplyMul, every draw (zones,
// buildings and growth reservations) × mods.powerDemandMul; building numbers
// come from buildingStats() (stage-aware Stratablocks).
//
// Expansion (docs/EXPANSION.md §3.1, §4.4): every ground road kind conducts
// (skyways do not); a zone tile's draw follows its wealth tier
// (zonePowerMul: richer homes and shops draw more, a clean $$$ fab less).
//
// Megacity (docs/MEGACITY.md §3.3, O2), specified exactly:
//   - component labels are cached on world.conductorVersion (as the grid last
//     scanned it) and rebuilt by a resumable flood fill over owned land;
//   - every tick, supply and demand per component (a banded sweep);
//   - supply 0: the component is dark, no BFS; supply ≥ demand > 0 (or no
//     demand): every tile is lit and remain = supply − demand, so tryReserve
//     and canFeed see the true headroom; only 0 < supply < demand runs the
//     allocation BFS (resumable), seeded exactly as before;
//   - tile flags are rewritten only for components whose state changed (and
//     every brownout), building footprints every tick.
// The result equals the old whole-map BFS: powered, compDeficit and
// building.powered exactly, remain up to the order of float subtraction.
// ─────────────────────────────────────────────────────────────────────────────

import { blankStats, buildingStats } from '../buildingStats';
import { SLICE } from '../config';
import type { Building } from '../types';
import type { World } from '../world';
import type { SimGrid } from './grid';
import { K, drain, type Unit } from './slice';
import * as Tiers from './tiers';

// Imported bindings are copied into module locals: under Vite's SSR/test
// transform every imported identifier becomes a getter call, which is very
// slow inside hot per-tile loops. The frame (N, area) is per world (MEGACITY
// §3.1), copied at construction and into locals per call.

/** Power draw per zone × level × tier (sim/tiers.ts, index z * 12 + l * 3 + t). */
const DRAW_T = Tiers.DRAW_T;
const BAND = SLICE.bandRows;

/** Component states. */
const DARK = 0;
const LIT = 1;
const BROWN = 2;
/** No state yet (forces a rewrite). */
const NEW = 3;

/** Power draw of a zone tile at its level and wealth tier (0 for lots and abandoned shells). */
export function zoneDraw(zone: number, level: number, abandoned: number, tier = 0): number {
  return abandoned || level === 0 ? 0 : DRAW_T[zone * 12 + level * 3 + tier];
}

/** A local relabel's new labels: the label count, labels merged away, labels whose members changed, tiles that joined. */
interface LocalLabels {
  next: number;
  merged: number[];
  changed: number[];
  joined: number[];
}

export class PowerGrid {
  /** The frame (MEGACITY §3.1): side and tile count of the world this grid serves. */
  readonly N: number;
  readonly area: number;
  /** Component label per tile, -1 = not a conductor. */
  readonly comp: Int32Array;
  /** 1 = energised this tick. */
  readonly powered: Uint8Array;
  /** Per-component totals (indexed by label). */
  readonly compSupply: Float64Array;
  readonly compDemand: Float64Array;
  /** 1 = the component's demand exceeds its supply. */
  readonly compDeficit: Uint8Array;
  compCount = 0;

  /** City-wide totals from the last compute(). */
  supply = 0;
  demand = 0;
  /** Developed (level ≥ 1, not abandoned) tiles without power. */
  unpoweredTiles = 0;
  /** Developed zone tiles + consumer buildings connected to no plant at all. */
  disconnected = 0;
  /** Number of power plants (online or not). */
  plants = 0;
  /** True if some grid that has plants draws more than they make (a real brownout). */
  overloaded = false;
  /** mods.powerDemandMul at the last compute(): growth reservations scale by it too. */
  demandMul = 1;
  /** Whole relabels (floods of every conductor) so far (tests: labels are cached). */
  relabels = 0;

  private readonly queue: Int32Array;
  /** BFS visit stamps (== stamp: visited this tick). */
  private readonly seen: Uint32Array;
  private stamp = 0;
  private readonly remain: Float64Array;
  private readonly brown: Uint8Array;
  private readonly allocated = new Set<number>();
  /** Scratch for buildingStats() (no per-tick allocation). */
  private readonly st = blankStats();

  // ── Label cache (O2) ──────────────────────────────────────────────────────
  /** Conductor tiles in label order: component c owns members[start[c] .. start[c + 1]). */
  private readonly members: Int32Array;
  private readonly start: Int32Array;
  /** The grid's conductor version the labels were built for (−1: never). */
  private labelVersion = -1;
  private labelOwn = -1;
  /** Per component: state last tick and now, developed zone tiles, consumers with a draw. */
  private readonly lastState: Uint8Array;
  private readonly state: Uint8Array;
  private readonly devCount: Int32Array;
  private readonly useCount: Int32Array;
  /** Every tile flag must be rewritten (after a relabel or for a fresh grid). */
  private fullRewrite = true;
  /** Bounding box of flag flips this compute. */
  private fx0 = 0;
  private fy0 = 0;
  private fx1 = -1;
  private fy1 = -1;

  /**
   * The full rewrite after a relabel writes a Tile only where its flag changes (MEGACITY §11.1: reading 100,000 Tiles
   * cost ≈ 4 ms at 25 districts). That needs every Tile's `powered` to equal `powered` off buildings, which holds
   * except on a fresh grid (`syncAll`: the first rewrite reads every Tile) and where World.removeBuilding cleared the
   * flag: the footprints of the last compute's buildings are always rewritten.
   */
  private syncAll = true;
  private bldTiles = new Int32Array(1024);
  private bldTileCount = 0;

  // ── Local relabel (Step 9, MEGACITY §11.1 after a player action) ──────────
  /** comp / members / start hold a whole labelling (false while a relabel is under way). */
  private labelsValid = false;
  /** Relabels done by merging a small conductor change into the labels (tests). */
  localRelabels = 0;
  /** Of those, the ones that kept every label number (only the changed labels' member lists rebuilt; tests). */
  inPlaceRelabels = 0;
  /** Visit stamps and group ids of the local search. */
  private readonly lmark: Uint32Array;
  private readonly lgrp: Int32Array;
  private lstamp = 0;
  /**
   * Non-building tiles whose flag the next rewrite must set from their component's state even when that state did
   * not change: tiles that joined a component (added conductors, merged components) and former building footprints.
   */
  private pend = new Int32Array(256);
  private pendN = 0;

  constructor(world: Pick<World, 'N' | 'area'>) {
    const area = world.area;
    this.N = world.N;
    this.area = area;
    this.comp = new Int32Array(area).fill(-1);
    this.powered = new Uint8Array(area);
    this.compSupply = new Float64Array(area);
    this.compDemand = new Float64Array(area);
    this.compDeficit = new Uint8Array(area);
    this.queue = new Int32Array(area);
    this.seen = new Uint32Array(area);
    this.remain = new Float64Array(area);
    this.brown = new Uint8Array(area);
    this.members = new Int32Array(area);
    this.start = new Int32Array((area >> 1) + 2);
    this.lastState = new Uint8Array((area >> 1) + 1).fill(NEW);
    this.state = new Uint8Array((area >> 1) + 1);
    this.devCount = new Int32Array((area >> 1) + 1);
    this.useCount = new Int32Array((area >> 1) + 1);
    this.lmark = new Uint32Array(area);
    this.lgrp = new Int32Array(area);
  }

  /** Recompute the grid, write tile.powered / building.powered. Returns true if any tile flipped. */
  compute(world: World, g: SimGrid): boolean {
    drain(this.computeUnit(world, g, false));
    return this.flipped;
  }

  /** Did the last compute flip any tile flag? */
  flipped = false;

  /** The whole compute as a resumable unit (unit A2 of the sliced day): relabel, sweep, BFS, flags. */
  *computeUnit(world: World, g: SimGrid, banded: boolean): Unit {
    const supplyMul = world.mods.powerSupplyMul;
    const demandMul = world.mods.powerDemandMul;
    this.demandMul = demandMul;
    this.flipped = false;
    this.fx0 = this.N;
    this.fy0 = this.N;
    this.fx1 = -1;
    this.fy1 = -1;

    // 1. Labels: only when the conductor set changed since they were built; a small change on the same owned land is
    //    merged into them (relabelLocal), anything else floods whole.
    if (g.conductorSeen !== this.labelVersion || g.layout.version !== this.labelOwn || this.labelVersion < 0) {
      yield K.Label;
      if (!(this.labelsValid && this.ownedOnlyGrew(g) && this.relabelLocal(world, g))) yield* this.relabel(g, banded);
    }

    // 2. Per-component supply and demand (zones in bands, then buildings).
    const { comp, compSupply, compDemand, devCount, useCount, st } = this;
    const { zone, level, abandoned, wealth } = g;
    const count = this.compCount;
    for (let c = 0; c < count; c++) {
      compSupply[c] = 0;
      compDemand[c] = 0;
      devCount[c] = 0;
      useCount[c] = 0;
    }
    let totalSupply = 0;
    let totalDemand = 0;
    let plants = 0;
    const zc = g.zonedCount;
    const zl = g.zoned;
    const zstep = banded ? BAND * this.N : zc + 1;
    for (let k0 = 0; k0 < zc; k0 += zstep) {
      yield K.Sweep;
      const k1 = Math.min(zc, k0 + zstep);
      for (let k = k0; k < k1; k++) {
        const z = zl[k];
        const lv = level[z];
        if (lv === 0 || abandoned[z]) continue;
        const c = comp[z];
        devCount[c]++;
        const d = DRAW_T[zone[z] * 12 + lv * 3 + wealth[z]] * demandMul;
        if (d > 0) {
          compDemand[c] += d;
          totalDemand += d;
        }
      }
    }
    yield K.SweepBld;
    const N = this.N;
    for (const b of g.buildings) {
      buildingStats(b, st);
      const c = comp[b.y * N + b.x];
      if (st.powerSupply > 0) {
        plants++;
        if (b.offline === 0) {
          const s = st.powerSupply * supplyMul;
          compSupply[c] += s;
          totalSupply += s;
        }
      } else if (st.powerUse > 0) {
        const d = st.powerUse * demandMul;
        compDemand[c] += d;
        totalDemand += d;
        useCount[c]++;
      }
    }

    // 3. Classify: dark (no supply), lit (supply covers demand), brownout (0 < supply < demand).
    yield K.Classify;
    const { compDeficit, remain, brown, state } = this;
    let overloaded = false;
    let anyBrown = false;
    for (let c = 0; c < count; c++) {
      const s = compSupply[c];
      const d = compDemand[c];
      const deficit = s < d;
      compDeficit[c] = deficit ? 1 : 0;
      brown[c] = 0;
      if (s <= 0) {
        state[c] = DARK;
        remain[c] = s;
      } else if (!deficit) {
        state[c] = LIT;
        remain[c] = s - d;
      } else {
        state[c] = BROWN;
        remain[c] = s;
        overloaded = true;
        anyBrown = true;
      }
    }

    // 4. Brownouts only: today's multi-source BFS from every online plant tile in them, allocating as it goes.
    this.allocated.clear();
    if (anyBrown) yield* this.brownBfs(world, g, banded);

    // 5. Tile flags of every component whose state changed, and of every brownout (non-building tiles).
    yield* this.rewrite(world, g, banded);

    // 6. Buildings: plants are always "powered"; consumers powered by their component; footprints every tick.
    yield K.Flags;
    let disconnected = 0;
    let unpowered = 0;
    const tiles = world.tiles;
    const powered = this.powered;
    let changedPower = false;
    let bt = this.bldTiles;
    let bn = 0;
    for (const b of g.buildings) {
      buildingStats(b, st);
      const plant = st.powerSupply > 0;
      const c = comp[b.y * N + b.x];
      const was = b.powered;
      if (plant) b.powered = true;
      else {
        const s = c >= 0 ? state[c] : DARK;
        if (s === BROWN) {
          if (!this.allocated.has(b.id)) b.powered = false;
        } else b.powered = s === LIT;
        if (s === DARK && st.powerUse > 0) disconnected++;
      }
      if (b.powered !== was) changedPower = true;
      const on = plant ? b.offline === 0 : b.powered;
      const v = on ? 1 : 0;
      if (bt.length < bn + b.size * b.size) {
        const grown = new Int32Array(Math.max(bt.length * 2, bn + b.size * b.size));
        grown.set(bt.subarray(0, bn));
        bt = this.bldTiles = grown;
      }
      for (let dy = 0; dy < b.size; dy++)
        for (let dx = 0; dx < b.size; dx++) {
          const i = (b.y + dy) * N + b.x + dx;
          bt[bn++] = i;
          powered[i] = v;
          const t = tiles[i];
          if (t.powered !== on) {
            t.powered = on;
            this.flip(i);
          }
        }
    }
    this.bldTileCount = bn;
    if (changedPower) world.coverageVersion++;

    // 7. Counts: developed tiles without power, and those connected to no plant at all.
    for (let c = 0; c < count; c++) {
      const s = state[c];
      if (s === DARK) {
        unpowered += devCount[c];
        disconnected += devCount[c];
      } else if (s === BROWN) unpowered += this.brownUnpowered[c];
    }
    this.lastState.set(state.subarray(0, count));
    this.supply = totalSupply;
    this.demand = totalDemand;
    this.plants = plants;
    this.overloaded = overloaded;
    this.unpoweredTiles = unpowered;
    this.disconnected = disconnected;
    if (this.fx1 >= 0) {
      // A flag the scan never reads: the grid's rows stay clean (SimGrid.mirrored).
      g.mirrored++;
      world.markChanged(this.fx0, this.fy0, this.fx1, this.fy1);
      g.mirrored--;
      this.flipped = true;
    }
  }

  /** Developed tiles left unpowered per brownout component (from the last rewrite). */
  private brownUnpowered = new Int32Array(0);

  private flip(i: number): void {
    const N = this.N;
    const x = i % N;
    const y = (i / N) | 0;
    if (x < this.fx0) this.fx0 = x;
    if (x > this.fx1) this.fx1 = x;
    if (y < this.fy0) this.fy0 = y;
    if (y > this.fy1) this.fy1 = y;
  }

  /**
   * Label conductor components (4-neighbour flood fill over owned land, seeds in index order, so labels equal the
   * old whole-map labels), recording each component's members. Resumable: the queue survives across steps.
   */
  private *relabel(g: SimGrid, banded: boolean): Unit {
    yield K.Label;
    this.labelsValid = false;
    this.pendN = 0;
    g.condRows.fill(0);
    const { comp, members, start, N } = this;
    const area = this.area;
    const version = g.conductorSeen;
    const own = g.layout.version;
    this.noteOwned(g);
    comp.fill(-1);
    const { road, zone, bld } = g;
    const { ck, rowAt } = g.layout.all;
    const end = rowAt[N];
    const budget = banded ? BAND * N * 2 : Infinity;
    let count = 0;
    let tail = 0;
    let work = 0;
    for (let c = 0; c < end; c += 3)
      for (let s = ck[c], e = ck[c + 1]; s < e; s++) {
        if (comp[s] !== -1 || !(road[s] || zone[s] || bld[s] >= 0)) continue;
        const label = count++;
        start[label] = tail;
        let head = tail;
        members[tail++] = s;
        comp[s] = label;
        while (head < tail) {
          const i = members[head++];
          const x = i % N;
          if (x > 0) {
            const j = i - 1;
            if (comp[j] === -1 && (road[j] || zone[j] || bld[j] >= 0)) {
              comp[j] = label;
              members[tail++] = j;
            }
          }
          if (x < N - 1) {
            const j = i + 1;
            if (comp[j] === -1 && (road[j] || zone[j] || bld[j] >= 0)) {
              comp[j] = label;
              members[tail++] = j;
            }
          }
          if (i >= N) {
            const j = i - N;
            if (comp[j] === -1 && (road[j] || zone[j] || bld[j] >= 0)) {
              comp[j] = label;
              members[tail++] = j;
            }
          }
          if (i < area - N) {
            const j = i + N;
            if (comp[j] === -1 && (road[j] || zone[j] || bld[j] >= 0)) {
              comp[j] = label;
              members[tail++] = j;
            }
          }
          if (++work >= budget) {
            work = 0;
            yield K.Label;
          }
        }
      }
    start[count] = tail;
    this.compCount = count;
    this.labelVersion = version;
    this.labelOwn = own;
    this.relabels++;
    this.fullRewrite = true;
    this.labelsValid = true;
    if (this.brownUnpowered.length < count + 1) this.brownUnpowered = new Int32Array(Math.max(count + 1, this.brownUnpowered.length * 2));
  }

  /** Largest conductor change (tiles) and search (tiles visited) merged locally; beyond them relabel floods whole. */
  static readonly LOCAL_CHANGES = 4096;
  static readonly LOCAL_SEARCH = 24_576;

  /**
   * Merge the conductor changes since the labels were built into them (Step 9), equal to a whole relabel: the same
   * partition, labels renumbered in the same order (by each component's lowest tile index), members per component.
   * Removed conductors go dark here; their components may split, so a search from each tile next to a removed one
   * (and from each added conductor) runs until at most one search is still open: every finished search is a whole
   * component, the open one is the rest of the old component(s) it touched, which keeps the largest one's label and
   * takes the others' members. Tiles that joined a component are written by the next rewrite (`pend`), so a component
   * whose state did not change is not rewritten. Returns false (nothing usable changed) when the change or the
   * search is too big; relabel then floods whole.
   */
  private relabelLocal(world: World, g: SimGrid): boolean {
    const { comp, members, start, N, powered } = this;
    const { road, zone, bld } = g;
    const L = g.layout;
    const { ck, rowAt } = L.all;
    const rows = g.condRows;
    const tiles = world.tiles;
    // 1. What changed: conductors gone (removed) and new (added), on the rows mirrored since the labels were built.
    const removed: number[] = [];
    const added: number[] = [];
    for (let y = L.y0; y <= L.y1; y++) {
      if (!rows[y]) continue;
      for (let c = rowAt[y]; c < rowAt[y + 1]; c += 3)
        for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
          const is = road[i] !== 0 || zone[i] !== 0 || bld[i] >= 0;
          if (is === comp[i] >= 0) continue;
          if (is) added.push(i);
          else removed.push(i);
          if (removed.length + added.length > PowerGrid.LOCAL_CHANGES) return false;
        }
    }
    // Former building footprints that still conduct: their flag is the building's until rewritten.
    this.pendN = 0;
    for (let k = 0; k < this.bldTileCount; k++) {
      const i = this.bldTiles[k];
      if (bld[i] < 0 && (road[i] !== 0 || zone[i] !== 0)) this.pendPush(i);
    }
    if (removed.length > 0 || added.length > 0) {
      // 2. Removed conductors go dark (their labels noted: they lose members).
      const lost: number[] = [];
      for (const i of removed) {
        if (!lost.includes(comp[i])) lost.push(comp[i]);
        comp[i] = -1;
        powered[i] = 0;
        const t = tiles[i];
        if (t.powered) {
          t.powered = false;
          this.flip(i);
        }
      }
      // 3–4. New labels: pure additions (new roads and zones, an annex) merge through the old labels, which are whole;
      //      anything else searches from the change.
      const oldCount = this.compCount;
      const res = removed.length === 0 ? this.mergeAdded(g, added) : this.searchLocal(g, removed, added, lost);
      if (!res) return false;
      const { next, merged, changed, joined } = res;
      // 5a. No new or merged component and the labels still in order of their lowest tile: only the lists of the
      //     labels that lost or gained tiles change (most single edits; the renumber below reads every owned tile).
      if (next === oldCount && merged.length === 0 && this.relistInPlace(changed, joined)) {
        rows.fill(0);
        this.labelVersion = g.conductorSeen;
        this.labelOwn = L.version;
        this.noteOwned(g);
        this.localRelabels++;
        this.inPlaceRelabels++;
        return true;
      }
      // 5. Renumber by lowest tile (as the whole flood labels them) and rebuild the member lists; a component's last
      //    state follows its tiles (a new one has none, so the rewrite writes it whole).
      const remap = new Int32Array(next).fill(-1);
      const last = this.state;
      const cnt = this.devCount;
      const lastState = this.lastState;
      let count = 0;
      const end = rowAt[N];
      for (let c = 0; c < end; c += 3)
        for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
          const t = comp[i];
          if (t < 0) continue;
          let n = remap[t];
          if (n < 0) {
            n = remap[t] = count++;
            last[n] = t >= oldCount ? NEW : lastState[t];
            cnt[n] = 0;
          }
          comp[i] = n;
          cnt[n]++;
        }
      let pos = 0;
      for (let c = 0; c < count; c++) {
        start[c] = pos;
        pos += cnt[c];
        cnt[c] = start[c];
      }
      start[count] = pos;
      for (let c = 0; c < end; c += 3)
        for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
          const n = comp[i];
          if (n >= 0) members[cnt[n]++] = i;
        }
      lastState.set(last.subarray(0, count));
      this.compCount = count;
      if (this.brownUnpowered.length < count + 1) this.brownUnpowered = new Int32Array(Math.max(count + 1, this.brownUnpowered.length * 2));
    }
    rows.fill(0);
    this.labelVersion = g.conductorSeen;
    this.labelOwn = L.version;
    this.noteOwned(g);
    this.localRelabels++;
    return true;
  }

  /** Labels after a change with removals: interleaved searches from both sides of each removed tile and the added ones. */
  private searchLocal(g: SimGrid, removed: number[], added: number[], lost: number[]): LocalLabels | null {
    const { comp, members, start, N } = this;
    const { road, zone, bld } = g;
    const area = this.area;
    const oldCount = this.compCount;
    // 3. The searches.
    let stamp = (this.lstamp = (this.lstamp + 1) >>> 0);
    if (stamp === 0) {
      this.lmark.fill(0);
      stamp = this.lstamp = 1;
    }
    const mark = this.lmark;
    const grp = this.lgrp;
    const q = this.queue;
    const parent: number[] = [];
    const open: number[] = [];
    const done: number[] = [];
    const touched: number[] = [];
    let tail = 0;
    let active = 0;
    const find = (a: number): number => {
      while (parent[a] !== a) a = parent[a] = parent[parent[a]];
      return a;
    };
    const seed = (i: number) => {
      if (mark[i] === stamp) return;
      const gid = parent.length;
      parent.push(gid);
      open.push(1);
      done.push(0);
      active++;
      mark[i] = stamp;
      grp[i] = gid;
      q[tail++] = i;
      if (comp[i] >= 0) touched.push(gid, comp[i]);
    };
    for (const r of removed) {
      const x = r % N;
      if (x > 0 && comp[r - 1] >= 0) seed(r - 1);
      if (x < N - 1 && comp[r + 1] >= 0) seed(r + 1);
      if (r >= N && comp[r - N] >= 0) seed(r - N);
      if (r < area - N && comp[r + N] >= 0) seed(r + N);
    }
    for (const a of added) seed(a);
    let addedLeft = added.length;
    let head = 0;
    while (head < tail && (active > 1 || addedLeft > 0)) {
      const i = q[head++];
      let ga = find(grp[i]);
      open[ga]--;
      if (comp[i] < 0) addedLeft--;
      const x = i % N;
      for (let s = 0; s < 4; s++) {
        let j: number;
        if (s === 0) {
          if (x === 0) continue;
          j = i - 1;
        } else if (s === 1) {
          if (x === N - 1) continue;
          j = i + 1;
        } else if (s === 2) {
          if (i < N) continue;
          j = i - N;
        } else {
          if (i >= area - N) continue;
          j = i + N;
        }
        if (!(road[j] !== 0 || zone[j] !== 0 || bld[j] >= 0)) continue;
        if (mark[j] === stamp) {
          const gb = find(grp[j]);
          if (gb !== ga) {
            parent[gb] = ga;
            open[ga] += open[gb];
            active--;
          }
        } else {
          mark[j] = stamp;
          grp[j] = ga;
          q[tail++] = j;
          open[ga]++;
          if (comp[j] >= 0 && comp[j] !== comp[i]) touched.push(ga, comp[j]);
        }
      }
      if (open[ga] === 0) {
        done[ga] = 1;
        active--;
      }
      if (tail > PowerGrid.LOCAL_SEARCH) return null;
    }
    // 4. Labels: a finished search is a new component; the open one keeps its largest old label.
    let next = oldCount;
    const fresh: number[] = new Array(parent.length).fill(-1);
    let rest = -1;
    for (let gid = 0; gid < parent.length; gid++) {
      const r = find(gid);
      if (r !== gid) continue;
      if (done[r]) fresh[r] = next++;
      else rest = r;
    }
    let keep = -1;
    const merged: number[] = [];
    if (rest >= 0) {
      for (let k = 0; k < touched.length; k += 2) {
        if (find(touched[k]) !== rest) continue;
        const l = touched[k + 1];
        if (l === keep || merged.includes(l)) continue;
        if (keep < 0 || start[l + 1] - start[l] > start[keep + 1] - start[keep]) {
          if (keep >= 0) merged.push(keep);
          keep = l;
        } else merged.push(l);
      }
      if (keep < 0) return null;
    }
    const joined: number[] = [];
    for (let k = 0; k < tail; k++) {
      const t = q[k];
      const r = find(grp[t]);
      if (r !== rest) comp[t] = fresh[r];
      else if (comp[t] < 0) {
        comp[t] = keep;
        joined.push(t);
        this.pendPush(t);
      }
    }
    for (const l of merged)
      for (let k = start[l]; k < start[l + 1]; k++) {
        const t = members[k];
        if (comp[t] !== l) continue;
        comp[t] = keep;
        this.pendPush(t);
      }
    return { next, merged, changed: keep >= 0 && !lost.includes(keep) ? [...lost, keep] : lost, joined };
  }

  /**
   * Labels after pure additions: the old labels are whole components, so flood the added tiles only; a flood that
   * touches old labels joins the largest of them (the others merge into it), one that touches none is a new label.
   */
  private mergeAdded(g: SimGrid, added: number[]): LocalLabels {
    const { comp, members, start, N } = this;
    const { road, zone, bld } = g;
    const area = this.area;
    const oldCount = this.compCount;
    let stamp = (this.lstamp = (this.lstamp + 1) >>> 0);
    if (stamp === 0) {
      this.lmark.fill(0);
      stamp = this.lstamp = 1;
    }
    const mark = this.lmark;
    const q = this.queue;
    // Union-find over floods (0..) and old labels (as nodes oldCount + label... kept apart in `labelNode`).
    const parent: number[] = [];
    const labelNode = new Map<number, number>();
    const nodeLabel: number[] = [];
    const find = (a: number): number => {
      while (parent[a] !== a) a = parent[a] = parent[parent[a]];
      return a;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    // Each flood's start in the queue and its union-find node (label nodes are pushed between floods, so a flood's node
    // is not its index).
    const flood: number[] = [];
    const floodNode: number[] = [];
    let tail = 0;
    for (const a of added) {
      if (mark[a] === stamp) continue;
      const f = parent.length;
      parent.push(f);
      nodeLabel.push(-1);
      mark[a] = stamp;
      let head = tail;
      q[tail++] = a;
      flood.push(tail - 1);
      floodNode.push(f);
      while (head < tail) {
        const i = q[head++];
        const x = i % N;
        for (let s = 0; s < 4; s++) {
          let j: number;
          if (s === 0) {
            if (x === 0) continue;
            j = i - 1;
          } else if (s === 1) {
            if (x === N - 1) continue;
            j = i + 1;
          } else if (s === 2) {
            if (i < N) continue;
            j = i - N;
          } else {
            if (i >= area - N) continue;
            j = i + N;
          }
          const l = comp[j];
          if (l >= 0) {
            let node = labelNode.get(l);
            if (node === undefined) {
              node = parent.length;
              parent.push(node);
              nodeLabel.push(l);
              labelNode.set(l, node);
            }
            union(f, node);
          } else if (mark[j] !== stamp && (road[j] !== 0 || zone[j] !== 0 || bld[j] >= 0)) {
            mark[j] = stamp;
            q[tail++] = j;
          }
        }
      }
    }
    // Each root: the largest old label it reaches keeps its number; the others merge into it; none: a new label.
    const keepOf = new Map<number, number>();
    for (let node = 0; node < parent.length; node++) {
      const l = nodeLabel[node];
      if (l < 0) continue;
      const r = find(node);
      const k = keepOf.get(r);
      if (k === undefined || start[l + 1] - start[l] > start[k + 1] - start[k] || (start[l + 1] - start[l] === start[k + 1] - start[k] && l < k)) keepOf.set(r, l);
    }
    let next = oldCount;
    const freshOf = new Map<number, number>();
    const joined: number[] = [];
    const changed: number[] = [];
    for (let k = 0; k < flood.length; k++) {
      const r = find(floodNode[k]);
      let label = keepOf.get(r);
      if (label === undefined) {
        label = freshOf.get(r);
        if (label === undefined) freshOf.set(r, (label = next++));
      } else if (!changed.includes(label)) changed.push(label);
      const e = k + 1 < flood.length ? flood[k + 1] : tail;
      for (let h = flood[k]; h < e; h++) {
        const t = q[h];
        comp[t] = label;
        joined.push(t);
        this.pendPush(t);
      }
    }
    const merged: number[] = [];
    for (let node = 0; node < parent.length; node++) {
      const l = nodeLabel[node];
      if (l < 0) continue;
      const keep = keepOf.get(find(node))!;
      if (l === keep) continue;
      merged.push(l);
      for (let k = start[l]; k < start[l + 1]; k++) {
        const t = members[k];
        comp[t] = keep;
        this.pendPush(t);
      }
    }
    return { next, merged, changed, joined };
  }

  /** The owned slots the labels cover (an annex only adds slots: its new conductors merge into the labels). */
  private labelSlots: Uint8Array | null = null;
  private noteOwned(g: SimGrid): void {
    const own = g.layout.own;
    if (!this.labelSlots || this.labelSlots.length !== own.length) this.labelSlots = new Uint8Array(own.length);
    this.labelSlots.set(own);
  }
  /** The owned land is the labels' own, or theirs plus annexed slots. */
  private ownedOnlyGrew(g: SimGrid): boolean {
    if (g.layout.version === this.labelOwn) return true;
    const was = this.labelSlots;
    const own = g.layout.own;
    if (!was || was.length !== own.length) return false;
    for (let s = 0; s < own.length; s++) if (was[s] && !own[s]) return false;
    return true;
  }

  /**
   * Rebuild the member lists of labels `changed` (comp already final; `joined` holds the tiles that joined a label)
   * without renumbering, if every one keeps a member and the labels stay in order of their lowest tile (the order the
   * whole flood gives them). Each list keeps its lowest tile first. False (nothing written) otherwise.
   */
  private relistInPlace(changed: number[], joined: number[]): boolean {
    const { comp, members, start } = this;
    const count = this.compCount;
    changed.sort((a, b) => a - b);
    const tmp = this.lgrp;
    const newStart = this.devCount;
    const mins: number[] = [];
    const first = changed[0];
    let pos = start[first];
    let ci = 0;
    for (let c = first; c < count; c++) {
      newStart[c] = pos;
      if (ci < changed.length && changed[ci] === c) {
        ci++;
        const p0 = pos;
        let lo = -1;
        for (let k = start[c], e = start[c + 1]; k < e; k++) {
          const t = members[k];
          if (comp[t] !== c) continue;
          if (lo < 0 || t < tmp[lo]) lo = pos;
          tmp[pos++] = t;
        }
        for (const t of joined) {
          if (comp[t] !== c) continue;
          if (lo < 0 || t < tmp[lo]) lo = pos;
          tmp[pos++] = t;
        }
        if (pos === p0) return false;
        const m = tmp[lo];
        tmp[lo] = tmp[p0];
        tmp[p0] = m;
        mins.push(m);
      } else {
        // An untouched run of labels up to the next changed one moves as a block.
        const stop = ci < changed.length ? changed[ci] : count;
        const n = start[stop] - start[c];
        tmp.set(members.subarray(start[c], start[stop]), pos);
        for (let d = c + 1; d < stop; d++) newStart[d] = pos + start[d] - start[c];
        pos += n;
        c = stop - 1;
      }
    }
    // Order: each changed label's lowest tile between its neighbours' (members[start[c]] is a label's lowest tile).
    const lowest = (c: number): number => {
      const k = changed.indexOf(c);
      return k >= 0 ? mins[k] : members[start[c]];
    };
    for (const c of changed) {
      const m = lowest(c);
      if (c > 0 && lowest(c - 1) >= m) return false;
      if (c + 1 < count && lowest(c + 1) <= m) return false;
    }
    members.set(tmp.subarray(start[first], pos), start[first]);
    for (let c = first; c < count; c++) start[c] = newStart[c];
    start[count] = pos;
    return true;
  }

  private pendPush(i: number): void {
    if (this.pendN === this.pend.length) {
      const grown = new Int32Array(this.pend.length * 2);
      grown.set(this.pend);
      this.pend = grown;
    }
    this.pend[this.pendN++] = i;
  }

  /** The allocation BFS of brownout components (seeded like the old whole-map BFS), resumable. */
  private *brownBfs(world: World, g: SimGrid, banded: boolean): Unit {
    yield K.Brown;
    const { comp, powered, queue, seen, remain, brown, compDeficit, state, members, start, st, N } = this;
    const area = this.area;
    const { zone, level, abandoned, wealth, bld } = g;
    const demandMul = this.demandMul;
    let stamp = (this.stamp = (this.stamp + 1) >>> 0);
    if (stamp === 0) {
      seen.fill(0);
      stamp = this.stamp = 1;
    }
    // Brownout tiles start unlit; the BFS lights what it can feed.
    for (let c = 0; c < this.compCount; c++) {
      if (state[c] !== BROWN) continue;
      for (let k = start[c]; k < start[c + 1]; k++) powered[members[k]] = 0;
    }
    let head = 0;
    let tail = 0;
    for (const b of g.buildings) {
      if (b.offline > 0 || buildingStats(b, st).powerSupply <= 0) continue;
      const c0 = comp[b.y * N + b.x];
      if (c0 < 0 || state[c0] !== BROWN) continue;
      for (let dy = 0; dy < b.size; dy++)
        for (let dx = 0; dx < b.size; dx++) {
          const i = (b.y + dy) * N + b.x + dx;
          if (seen[i] !== stamp) {
            seen[i] = stamp;
            queue[tail++] = i;
          }
        }
    }
    const budget = banded ? BAND * N * 2 : Infinity;
    let work = 0;
    while (head < tail) {
      const i = queue[head++];
      const c = comp[i];
      const bid = bld[i];
      if (bid >= 0) {
        // Building tile: allocate the whole building on first contact.
        if (!this.allocated.has(bid)) {
          this.allocated.add(bid);
          const b = world.buildings.get(bid);
          if (b) this.allocateBuilding(b, c);
        }
      } else {
        const lv = level[i];
        const d = lv === 0 || abandoned[i] ? 0 : DRAW_T[zone[i] * 12 + lv * 3 + wealth[i]] * demandMul;
        if (d > 0) {
          if (remain[c] >= d) {
            remain[c] -= d;
            powered[i] = 1;
          } else brown[c] = 1;
        } else if (!compDeficit[c] || (remain[c] > 0 && !brown[c])) {
          // Roads, empty lots and shells light up while the grid has headroom.
          powered[i] = 1;
        }
      }
      const x = i % N;
      if (x > 0 && seen[i - 1] !== stamp && comp[i - 1] >= 0) {
        seen[i - 1] = stamp;
        queue[tail++] = i - 1;
      }
      if (x < N - 1 && seen[i + 1] !== stamp && comp[i + 1] >= 0) {
        seen[i + 1] = stamp;
        queue[tail++] = i + 1;
      }
      if (i >= N && seen[i - N] !== stamp && comp[i - N] >= 0) {
        seen[i - N] = stamp;
        queue[tail++] = i - N;
      }
      if (i < area - N && seen[i + N] !== stamp && comp[i + N] >= 0) {
        seen[i + N] = stamp;
        queue[tail++] = i + N;
      }
      if (++work >= budget) {
        work = 0;
        yield K.Brown;
      }
    }
  }

  /**
   * Write tile flags (powered[] and Tile.powered) of non-building tiles for every component whose state changed,
   * every brownout, or everything after a relabel; count each brownout's unpowered developed tiles.
   */
  private *rewrite(world: World, g: SimGrid, banded: boolean): Unit {
    const { comp, powered, state, lastState, members, start, N } = this;
    const tiles = world.tiles;
    const { zone, level, abandoned, bld } = g;
    const count = this.compCount;
    const budget = banded ? BAND * N * 2 : Infinity;
    let work = 0;
    yield K.Flags;
    const full = this.fullRewrite;
    const all = this.syncAll;
    if (full) {
      // A footprint that is no longer a building may read unlit on its Tile whatever `powered` says: rewrite it (2 never
      // matches a flag).
      // (Brownout members are always rewritten from the BFS's own values.)
      const bt = this.bldTiles;
      for (let k = 0; k < this.bldTileCount; k++) {
        const i = bt[k];
        if (bld[i] >= 0 || (comp[i] >= 0 && state[comp[i]] === BROWN)) continue;
        powered[i] = 2;
      }
      // Non-conductors are unlit (a bulldozed tile goes dark).
      const { ck, rowAt } = g.layout.all;
      const end = rowAt[N];
      for (let c = 0; c < end; c += 3) {
        for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
          if (comp[i] >= 0) continue;
          if (!all && powered[i] === 0) continue; // the Tile already reads unlit
          powered[i] = 0;
          const t = tiles[i];
          if (t.powered) {
            t.powered = false;
            this.flip(i);
          }
        }
      }
    }
    const bu = this.brownUnpowered;
    for (let c = 0; c < count; c++) {
      const s = state[c];
      if (s === BROWN) bu[c] = 0;
      if (!full && s !== BROWN && s === lastState[c]) continue;
      const lit = s === LIT ? 1 : 0;
      for (let k = start[c]; k < start[c + 1]; k++) {
        const i = members[k];
        if (bld[i] >= 0) continue;
        let p: number;
        if (s === BROWN) {
          p = powered[i];
          if (!p && zone[i] && level[i] > 0 && !abandoned[i]) bu[c]++;
        } else {
          // After a relabel (labels renumbered): a Tile whose flag already reads `lit` is left alone.
          if (full && !all && powered[i] === lit) continue;
          p = lit;
          powered[i] = lit;
        }
        const on = p === 1;
        const t = tiles[i];
        if (t.powered !== on) {
          t.powered = on;
          this.flip(i);
        }
        if (++work >= budget) {
          work = 0;
          yield K.Flags;
        }
      }
    }
    // Tiles that joined a component whose state did not change (relabelLocal): their flags follow it now.
    if (!full)
      for (let k = 0; k < this.pendN; k++) {
        const i = this.pend[k];
        const c = comp[i];
        if (bld[i] >= 0 || c < 0) continue;
        const s = state[c];
        if (s === BROWN || s !== lastState[c]) continue; // written above
        const lit = s === LIT ? 1 : 0;
        powered[i] = lit;
        const on = lit === 1;
        const t = tiles[i];
        if (t.powered !== on) {
          t.powered = on;
          this.flip(i);
        }
      }
    this.pendN = 0;
    if (full) this.syncAll = false;
    this.fullRewrite = false;
  }

  /** True if new development on this tile can be fed: energised and the grid isn't in deficit. */
  canFeed(i: number): boolean {
    const c = this.comp[i];
    return this.powered[i] === 1 && c >= 0 && !this.compDeficit[c];
  }

  /** Headroom left on tile i's component (supply − demand on a lit grid; what the BFS left on a brownout). */
  headroom(i: number): number {
    const c = this.comp[i];
    return c >= 0 ? this.remain[c] : 0;
  }

  /**
   * Reserve `extra` MW of headroom on this tile's grid for new development.
   * Growth calls this so a level-up never pushes its own grid into a brownout;
   * reservations accumulate within the tick and reset on the next compute().
   */
  tryReserve(i: number, extra: number): boolean {
    if (!this.canFeed(i)) return false;
    const c = this.comp[i];
    const need = extra * this.demandMul;
    if (this.remain[c] < need) return false;
    this.remain[c] -= need;
    return true;
  }

  private allocateBuilding(b: Building, c: number): void {
    const st = buildingStats(b, this.st);
    if (st.powerSupply > 0) return; // plants handled separately
    const use = st.powerUse * this.demandMul;
    if (use <= 0 || this.remain[c] >= use) {
      this.remain[c] -= use;
      b.powered = true;
    } else {
      this.brown[c] = 1;
      b.powered = false;
    }
  }
}

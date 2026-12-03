// ─────────────────────────────────────────────────────────────────────────────
// SimGrid: a typed-array mirror of the world's tiles plus derived lookups
// (road access, nearest road, static terrain value). Refreshed once per tick
// by scan(); every other system reads these flat arrays instead of chasing
// Tile objects, which keeps the hot loops cache-friendly and allocation-free.
//
// Expansion (docs/EXPANSION.md §3.3, §3.7–§3.10): road kinds and the access
// rule (roads.computeAccess), per-kind counts, highway components and their
// ramp reach, the skyway network (components, tile list, active-ramp reach,
// docks re-derived every scan), static road neighbourhood terms (roadLv,
// roadCrime, alleyNear, highway / skyway noise) and regional edge links.
// The road caches rebuild only when the road signature (index, kind) changes;
// the sky caches when world.skyVersion or the road signature changes.
// ─────────────────────────────────────────────────────────────────────────────

import { BUILDINGS, DISTRICTS, EDGE_LINKS, NOISE, ROAD_ACCESS_RANGE, ROAD_EFFECTS, ROAD_FLOW, ROAD_KINDS, RUINS, SKYWAY } from '../config';
import { fbm } from '../rng';
import { KIND_NONE } from '../roads';
import { Ground, RoadKind, Terrain, ZoneType, type Building } from '../types';
import type { World } from '../world';
import { OwnedLayout } from './owned';
import { LV_NOISE, LV_WATER, WATER_VIEW_RANGE } from './tuning';

// Imported bindings are copied into module locals: under Vite's SSR/test
// transform every imported identifier becomes a getter call, which is very
// slow inside hot per-tile loops. The frame (N, area) is per world (MEGACITY
// §3.1): each method copies this.N / this.area into locals.
const RANGE = ROAD_ACCESS_RANGE;
const WATER = Terrain.Water;
const NONE = ZoneType.None;
const K_NONE = KIND_NONE;
const STREET = RoadKind.Street;
const AVENUE = RoadKind.Avenue;
const HIGHWAY = RoadKind.Highway;
const ALLEY = RoadKind.Alley;
const RAMP = RoadKind.Ramp;
const HW_REACH = ROAD_FLOW.highwayReach;
const SKY_REACH = SKYWAY.reach;
const FX = { ...ROAD_EFFECTS };
const SKY = { ...SKYWAY };
const NZ = { ...NOISE };
const EDGE = { ...EDGE_LINKS };
/** Building types a skyway can dock into (`skyAnchor`). */
const ANCHOR: Record<string, boolean> = {};
for (const def of Object.values(BUILDINGS)) ANCHOR[def.type] = !!def.skyAnchor;
/** Edge-link points per road kind (§3.10): Street 1, Avenue 2, Highway 3, Alley and Ramp 0. */
const EDGE_POINTS = [EDGE.street, EDGE.avenue, EDGE.highway, 0, 0];
/** No component (the sentinel above every component id; ids are < area / 2). */
const NO_COMP = 0x7fffffff;
/** Sky bits (world.sky): links N1 E2 S4 W8, ramp 16. */
const SKY_LINKS = 15;
const SKY_RAMP = 16;
/** roadDist value for tiles with no road access (computeAccess's "none"). */
export const NO_ROAD = 255;
/** Access seeds in order (roads.computeAccess): every Avenue, then every Ramp, then every Street. */
const SEED_KINDS = [RoadKind.Avenue, RoadKind.Ramp, RoadKind.Street];

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Is this kind a ground road lots can front onto (everything but the Highway, and not "no road")? */
const frontableKind = (k: number): boolean => k !== K_NONE && k !== HIGHWAY;
/** Can a sky ramp touch down on this ground kind (Street, Avenue, Ramp)? */
const rampGround = (k: number): boolean => k === STREET || k === AVENUE || k === RAMP;
/** roads.roadLinks on a kinds array (K_NONE never links). */
const links = (a: number, b: number): boolean => {
  if (a === K_NONE || b === K_NONE) return false;
  const ha = a === HIGHWAY;
  const hb = b === HIGHWAY;
  if (ha === hb) return true;
  return (ha ? b : a) === RAMP;
};

export class SimGrid {
  /** ZoneType per tile. */
  readonly zone: Uint8Array;
  /** Development level 0..3. */
  readonly level: Uint8Array;
  /** 1 = abandoned developed zone. */
  readonly abandoned: Uint8Array;
  /** 1 = road / bridge (any kind). */
  readonly road: Uint8Array;
  /** Ground road kind per tile, KIND_NONE (255) where there is no ground road. */
  readonly kind: Uint8Array;
  /** Wealth tier per tile (0..2; growth keeps it in sync within a tick). */
  readonly wealth: Uint8Array;
  /** 1 = water terrain. */
  readonly water: Uint8Array;
  /** Building id covering the tile, -1 = none. */
  readonly bld: Int32Array;
  /** Access distance (§3.3): Chebyshev steps to the claiming road, NO_ROAD without access. */
  readonly roadDist: Uint8Array;
  /** Index of the claiming road tile (a frontable road, or an alley for alley-only lots), -1 if none. */
  readonly nearestRoad: Int32Array;
  /** Indices of every zoned tile (any level), ascending; first `zonedCount` entries are valid. */
  readonly zoned: Int32Array;
  zonedCount = 0;
  /**
   * The power grid's tile flags (PowerGrid.powered: 1 where Tile.powered is true after every compute), linked by the
   * Simulation, so the hot zoned sweeps read a typed array instead of the Tile objects. Null on a bare grid.
   */
  powered: Uint8Array | null = null;
  roadCount = 0;
  bridgeCount = 0;
  /** Ground road tiles by kind and terrain: index kind * 2 + (water ? 1 : 0). */
  readonly kindCount = new Int32Array(10);
  /** Static land value contribution from terrain (water views + gentle noise). */
  readonly terrainValue: Float32Array;
  /** Snapshot of world.buildings (array reused between ticks). */
  readonly buildings: Building[] = [];
  // ── Megacity (MEGACITY §3.3) ──────────────────────────────────────────────
  /** Ground per tile (Ground: Plain, Reed, Brownfield, Rubble), owned land only. */
  readonly ground: Uint8Array;
  /**
   * Blight weight of an abandoned tile (1; a ruin, ground Rubble, RUINS.blightWeight), 0 elsewhere. The
   * neighbourhood pass reads it, so an all-Plain city is unchanged.
   */
  readonly blightW: Float32Array;
  /**
   * Highest level a zone tile may reach (MEGACITY §3.3 floodplain): a district kind's floodplainMaxLevel on land
   * within 1 of water (Reedmere), 3 elsewhere. Growth caps it only while resilience is 0.
   */
  readonly floodCap: Uint8Array;
  /** The owned frame every loop and stencil here walks (O1). The Simulation shares it with its other systems. */
  readonly layout: OwnedLayout;
  /** The static noise term of terrainValue (art coordinates), per owned slot once (−1 slots not yet computed). */
  private readonly lvNoise: Float64Array;
  private readonly noiseDone: Uint8Array;
  /** slotsVersion / terrainVersion terrainValue was computed for. */
  private terrainSeen = -1;
  private terrainSlots = -1;
  /** world.conductorVersion as of the last scanBegin: the power labels are cached on it (O2). */
  conductorSeen = -1;
  /** Scan accumulators (banded scans run over several calls). */
  private scanSig = 0;
  private scanRoads = 0;
  private scanBridges = 0;
  private scanZc = 0;
  /**
   * Per row, what the last scan of it added to the totals (road fingerprint, roads, bridges, road kinds), and whether a
   * 'tiles' event touched it since (MEGACITY §11.1: scanChanged re-mirrors only those rows after a player action).
   */
  private readonly rowSig: Int32Array;
  private readonly rowRoads: Int32Array;
  private readonly rowBridges: Int32Array;
  private readonly rowKinds: Int32Array;
  private readonly rowDirty: Uint8Array;
  /**
   * Rows where a tile started or stopped conducting since the power labels were last built (PowerGrid reads and clears
   * it: such a change is merged into the labels without a whole relabel, Step 9).
   */
  readonly condRows: Uint8Array;
  /**
   * > 0 while the sim writes a tile it mirrors itself (growth's level and ground changes) or one the scan never reads
   * (power's flag flips): those 'tiles' events leave the rows clean, so a day's growth does not make the next partial
   * scan a whole one. Bracket such a write with mirrored++ / mirrored--.
   */
  mirrored = 0;

  // ── Road caches (rebuilt when the road signature changes) ─────────────────
  /** Linked 4-neighbours of each ground road tile (N1 E2 S4 W8, roadLinks), 0 elsewhere. */
  readonly linkMask: Uint8Array;
  /** 1 where an Alley lies within ROAD_EFFECTS.radius (affordable quarter, §4.4). */
  readonly alleyNear: Uint8Array;
  /** Static land value from road kinds and skyways (§3.8): avenue +, alley −, under a deck −, near an active sky ramp +. */
  readonly roadLv: Float32Array;
  /** Static crime from road kinds (§3.8): alley +, avenue −. */
  readonly roadCrime: Float32Array;
  /** Static noise from highways and skyways, max-combined (§3.9). Buildings add theirs per pass. */
  readonly roadNoise: Float32Array;
  /** Highway component of each Highway tile (4-neighbour), -1 elsewhere. */
  readonly hwComp: Int32Array;
  /** Highway tiles per component, and Ramp tiles touching it. */
  readonly hwTiles: Int32Array;
  readonly hwRamps: Int32Array;
  hwCompCount = 0;
  /** Every Highway tile index (ascending). */
  readonly hwList: Uint32Array;
  hwListLen = 0;
  /** Frontable road tiles within ROAD_FLOW.highwayReach road steps of an on-ramp: the highway component they divert into, -1 elsewhere. */
  readonly hwReach: Int32Array;
  /** Road steps from that on-ramp (0 at the ramp). */
  readonly hwDepth: Uint8Array;
  /** Tiles with hwReach ≥ 0 (BFS order). */
  readonly hwReachList: Uint32Array;
  hwReachLen = 0;
  /** Regional link points (§3.10, MEGACITY §3.5: on the owned boundary), capped at 12 + 4 per district after the first. */
  edgePoints = 0;
  /** world.slotsVersion the edge points were counted for (an annex moves the boundary). */
  private slotsSeen = -1;

  // ── Sky caches (rebuilt when world.skyVersion or the road signature changes) ──
  /** Skyway component of each sky tile (mutual links), -1 elsewhere. */
  readonly skyComp: Int32Array;
  /** Sky tiles per component, and active ramps on it. */
  readonly skyTiles: Int32Array;
  readonly skyRamps: Int32Array;
  skyCompCount = 0;
  /** Every sky tile index (ascending). */
  readonly skyList: Uint32Array;
  skyCount = 0;
  /** Frontable ground roads within SKYWAY.reach road steps of an active sky ramp: the sky component they divert into, -1 elsewhere. */
  readonly skyReach: Int32Array;
  readonly skyDepth: Uint8Array;
  readonly skyReachList: Uint32Array;
  skyReachLen = 0;

  // ── Docks (re-derived every scan, O(sky tiles)) ───────────────────────────
  /** Docked skyAnchor buildings per sky component this scan. */
  readonly skyDocks: Int32Array;
  /** Building id → the sky component docking it (the lowest-index deck tile's). */
  readonly dockOf = new Map<number, number>();

  private roadSig = 0x7fffffff;
  /** The road caches were built once (a later change may update them locally). */
  private roadsBuilt = false;
  /** Road cache updates done around a small change (tests). */
  localRoads = 0;
  /**
   * Bounding box of tiles whose mirrored road kind changed since the road caches last matched the mirror (Step 9,
   * MEGACITY §11.1 after a player action): a small box updates the caches around it (localRoadCaches), exactly.
   */
  private rbx0 = 0;
  private rby0 = 0;
  private rbx1 = -1;
  private rby1 = -1;
  /** Scratch for the local updates (grown on demand). */
  private locDist = new Uint8Array(0);
  private locNear = new Int32Array(0);
  private locQueue = new Int32Array(0);
  private locMark = new Uint8Array(0);
  /** layout.version the road caches were built for: an annex rebuilds them (access may now reach the new land). */
  private roadsLayout = -1;
  /** world.skyVersion the sky caches were built for (−1: never, so a deserialized world always builds them). */
  private skySeen = -1;
  private readonly queue: Int32Array;
  private readonly mark: Uint8Array;

  /** The frame this grid mirrors (MEGACITY §3.1): the world's side and tile count. */
  readonly N: number;
  readonly area: number;

  constructor(world: World) {
    const area = world.area;
    // At most this many components of one kind (a 4-neighbour checkerboard).
    const maxComp = area >> 1;
    this.N = world.N;
    this.area = area;
    this.zone = new Uint8Array(area);
    this.level = new Uint8Array(area);
    this.abandoned = new Uint8Array(area);
    this.road = new Uint8Array(area);
    this.kind = new Uint8Array(area);
    this.wealth = new Uint8Array(area);
    this.water = new Uint8Array(area);
    this.bld = new Int32Array(area);
    this.roadDist = new Uint8Array(area);
    this.nearestRoad = new Int32Array(area);
    this.zoned = new Int32Array(area);
    this.terrainValue = new Float32Array(area);
    this.linkMask = new Uint8Array(area);
    this.alleyNear = new Uint8Array(area);
    this.roadLv = new Float32Array(area);
    this.roadCrime = new Float32Array(area);
    this.roadNoise = new Float32Array(area);
    this.hwComp = new Int32Array(area);
    this.hwTiles = new Int32Array(maxComp);
    this.hwRamps = new Int32Array(maxComp);
    this.hwList = new Uint32Array(area);
    this.hwReach = new Int32Array(area);
    this.hwDepth = new Uint8Array(area);
    this.hwReachList = new Uint32Array(area);
    this.skyComp = new Int32Array(area);
    this.skyTiles = new Int32Array(maxComp);
    this.skyRamps = new Int32Array(maxComp);
    this.skyList = new Uint32Array(area);
    this.skyReach = new Int32Array(area);
    this.skyDepth = new Uint8Array(area);
    this.skyReachList = new Uint32Array(area);
    this.skyDocks = new Int32Array(maxComp);
    this.queue = new Int32Array(area);
    this.mark = new Uint8Array(area);
    this.ground = new Uint8Array(area);
    this.blightW = new Float32Array(area);
    this.floodCap = new Uint8Array(area).fill(3);
    this.lvNoise = new Float64Array(area);
    this.noiseDone = new Uint8Array(world.region * world.region);
    // Locked land is never scanned (O1): it reads as no road, no building, no access, no component.
    this.kind.fill(K_NONE);
    this.bld.fill(-1);
    this.nearestRoad.fill(-1);
    this.roadDist.fill(NO_ROAD);
    this.hwComp.fill(-1);
    this.hwReach.fill(-1);
    this.skyComp.fill(-1);
    this.skyReach.fill(-1);
    this.rowSig = new Int32Array(this.N);
    this.rowRoads = new Int32Array(this.N);
    this.rowBridges = new Int32Array(this.N);
    this.rowKinds = new Int32Array(this.N * 10);
    this.rowDirty = new Uint8Array(this.N).fill(1);
    this.condRows = new Uint8Array(this.N).fill(1);
    this.layout = new OwnedLayout(world);
    this.layout.sync(world);
    this.syncTerrain(world);
    world.events?.on('terrain', (r) => this.noteTerrain(r));
    world.events?.on('tiles', (r) => {
      if (this.mirrored === 0) this.rowDirty.fill(1, Math.max(0, r.y0), Math.min(this.N, r.y1 + 1));
    });
  }

  /**
   * Mirror world tiles into the typed arrays (owned land only, O1). `forceRoads` rebuilds the road and sky caches
   * even if they look unchanged. The whole scan; the Simulation's day runs it in row bands (scanBegin, scanRows,
   * scanEnd), which compute exactly the same.
   */
  scan(world: World, forceRoads = false): void {
    this.scanBegin(world);
    this.scanRows(world, this.layout.y0, this.layout.y1, false);
    this.scanEnd(world, forceRoads);
  }

  /**
   * A scan after a player action (MEGACITY §3.3 O5, §11.1): re-mirror only the rows a 'tiles' event touched since their
   * last scan, then the totals from the per-row shares, the zoned list from the mirror, and scanEnd. The sim's own
   * writes between scans keep the mirror (growth) or touch their tiles, so this equals a whole scan, an annex included.
   */
  scanChanged(world: World): void {
    // An annex grows the owned frame: the new slot's rows were touched by its one 'tiles' event, every other row keeps
    // its chunks and shares (the road caches rebuild below on the new layout).
    if (this.layout.sync(world)) this.slotsSeen = -1;
    this.conductorSeen = world.conductorVersion;
    this.syncTerrain(world);
    const L = this.layout;
    const dirty = this.rowDirty;
    for (let y = L.y0; y <= L.y1; y++) {
      if (!dirty[y]) continue;
      let y1 = y;
      while (y1 + 1 <= L.y1 && dirty[y1 + 1]) y1++;
      this.scanSig = 0;
      this.scanRoads = 0;
      this.scanBridges = 0;
      this.scanZc = 0;
      this.kindCount.fill(0);
      // Rewrites the rows' mirror and shares; the zoned entries it writes are rebuilt below.
      this.scanRows(world, y, y1, false);
      y = y1;
    }
    let sig = 0;
    let roads = 0;
    let bridges = 0;
    const kc = this.kindCount;
    kc.fill(0);
    for (let y = L.y0; y <= L.y1; y++) {
      sig = (sig + this.rowSig[y]) | 0;
      roads += this.rowRoads[y];
      bridges += this.rowBridges[y];
      for (let k = 0; k < 10; k++) kc[k] += this.rowKinds[y * 10 + k];
    }
    const { ck, rowAt } = L.all;
    const zone = this.zone;
    const zoned = this.zoned;
    let zc = 0;
    for (let c = rowAt[L.y0]; c < rowAt[L.y1 + 1]; c += 3) for (let i = ck[c], e = ck[c + 1]; i < e; i++) if (zone[i] !== NONE) zoned[zc++] = i;
    this.scanSig = sig;
    this.scanRoads = roads;
    this.scanBridges = bridges;
    this.scanZc = zc;
    this.scanEnd(world, false);
  }

  /** Start a scan: the owned frame and terrain value follow annexes and terrain changes; the accumulators reset. */
  scanBegin(world: World): void {
    if (this.layout.sync(world)) this.slotsSeen = -1;
    this.conductorSeen = world.conductorVersion;
    this.syncTerrain(world);
    this.scanSig = 0;
    this.scanRoads = 0;
    this.scanBridges = 0;
    this.scanZc = 0;
    this.kindCount.fill(0);
  }

  /**
   * Mirror owned rows y0..y1 (inclusive; call in ascending row order after scanBegin). `ages`: count the day's
   * tile ages here (zoned, road and building tiles, MEGACITY §3.3), so the day reads each Tile once.
   */
  scanRows(world: World, y0: number, y1: number, ages: boolean): void {
    const tiles = world.tiles;
    const { zone, level, abandoned, road, kind, wealth, water, bld, zoned, kindCount, ground, blightW, area } = this;
    const { ck, rowAt } = this.layout.all;
    if (y1 < y0) return;
    // Road fingerprint stride: kind × 2·area keeps (index, kind) → value one-to-one at any size.
    const kStride = area * 2;
    const ruinW = RUINS.blightWeight;
    let sig = this.scanSig;
    let roads = this.scanRoads;
    let bridges = this.scanBridges;
    let zc = this.scanZc;
    const { rowSig, rowRoads, rowBridges, rowKinds, rowDirty, N } = this;
    let bx0 = this.rbx0;
    let by0 = this.rby0;
    let bx1 = this.rbx1;
    let by1 = this.rby1;
    // Per-row shares of the totals (a later partial scan sums them): each row's fingerprint and counts.
    rowDirty.fill(0, y0, y1 + 1);
    const condRows = this.condRows;
    let row = -1;
    let rs = 0;
    let rr = 0;
    let rb = 0;
    const flushRow = () => {
      if (row < 0) return;
      rowSig[row] = (sig - rs) | 0;
      rowRoads[row] = roads - rr;
      rowBridges[row] = bridges - rb;
      for (let k = 0; k < 10; k++) rowKinds[row * 10 + k] = kindCount[k] - rowKinds[row * 10 + k];
    };
    for (let c = rowAt[y0]; c < rowAt[y1 + 1]; c += 3) {
      const cy = (ck[c] / N) | 0;
      if (cy !== row) {
        flushRow();
        row = cy;
        rs = sig;
        rr = roads;
        rb = bridges;
        for (let k = 0; k < 10; k++) rowKinds[row * 10 + k] = kindCount[k];
      }
      for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
        const t = tiles[i];
        const z = t.zone;
        const id = t.buildingId;
        // A tile that starts or stops conducting marks its row for the power labels (Step 9).
        if ((road[i] !== 0 || zone[i] !== 0 || bld[i] >= 0) !== (t.road || z !== 0 || id >= 0)) condRows[cy] = 1;
        zone[i] = z;
        level[i] = t.level;
        const ab = t.abandoned ? 1 : 0;
        abandoned[i] = ab;
        wealth[i] = t.wealth;
        const w = t.terrain === WATER ? 1 : 0;
        water[i] = w;
        bld[i] = id;
        const gr = t.ground;
        ground[i] = gr;
        blightW[i] = ab ? (gr === Ground.Rubble ? ruinW : 1) : 0;
        const nk = t.road ? t.roadKind : K_NONE;
        if (kind[i] !== nk) {
          // A changed road kind: grow the box the road caches update around (Step 9).
          const x = i % N;
          const y = (i / N) | 0;
          if (bx1 < bx0) {
            bx0 = bx1 = x;
            by0 = by1 = y;
          } else {
            if (x < bx0) bx0 = x;
            if (x > bx1) bx1 = x;
            if (y < by0) by0 = y;
            if (y > by1) by1 = y;
          }
        }
        if (t.road) {
          const k = t.roadKind;
          road[i] = 1;
          kind[i] = k;
          kindCount[k * 2 + w]++;
          roads++;
          if (w) bridges++;
          // Order-independent fingerprint of the road set and kinds.
          sig = (sig + Math.imul(i + 1 + k * kStride, 0x9e3779b1)) | 0;
          if (ages && t.age < 9999) t.age++;
        } else {
          road[i] = 0;
          kind[i] = K_NONE;
          if (ages && (z !== NONE || id >= 0) && t.age < 9999) t.age++;
        }
        if (z !== NONE) zoned[zc++] = i;
      }
    }
    flushRow();
    this.rbx0 = bx0;
    this.rby0 = by0;
    this.rbx1 = bx1;
    this.rby1 = by1;
    // Rows of the range with no owned chunk add nothing.
    for (let y = y0; y <= y1; y++)
      if (rowAt[y] === rowAt[y + 1]) {
        rowSig[y] = 0;
        rowRoads[y] = 0;
        rowBridges[y] = 0;
        rowKinds.fill(0, y * 10, y * 10 + 10);
      }
    this.scanSig = sig;
    this.scanRoads = roads;
    this.scanBridges = bridges;
    this.scanZc = zc;
  }

  /** Finish a scan: counts, the building snapshot, and the road / sky caches when they changed. */
  scanEnd(world: World, forceRoads = false): void {
    if (this.scanFinish(world, forceRoads)) this.scanCaches(world, forceRoads);
  }

  /**
   * The cheap half of scanEnd (counts, the building snapshot, the road signature, docks when nothing changed).
   * Returns true when the road or sky caches must rebuild: then call scanCaches (the day runs it as its own step).
   */
  scanFinish(world: World, forceRoads: boolean): boolean {
    this.zonedCount = this.scanZc;
    this.roadCount = this.scanRoads;
    this.bridgeCount = this.scanBridges;
    const sig = (this.scanSig ^ Math.imul(this.scanRoads, 0x85ebca6b)) | 0;
    this.scanSig = sig;
    const list = this.buildings;
    list.length = 0;
    for (const b of world.buildings.values()) list.push(b);
    const roadsChanged = forceRoads || sig !== this.roadSig || this.layout.version !== this.roadsLayout;
    const pending = roadsChanged || world.slotsVersion !== this.slotsSeen || world.skyVersion !== this.skySeen;
    if (!pending) {
      this.findDocks(world);
      // The caches still match the mirror (a kind changed and changed back): nothing to update around.
      this.rbx1 = -1;
    }
    return pending;
  }

  /** The heavy half of scanEnd: access, road caches, edge links, sky caches, docks (only when something changed). */
  scanCaches(world: World, forceRoads: boolean): void {
    const sig = this.scanSig;
    let roadsChanged = false;
    let local = false;
    if (forceRoads || sig !== this.roadSig || this.layout.version !== this.roadsLayout) {
      // A small change on the same owned land, away from highways, ramp reach and skyways: update the caches around it
      // (Step 9; equal to the whole rebuild, tests/road-cache-local.test.ts). Anything else rebuilds them whole.
      local = !forceRoads && this.layout.version === this.roadsLayout && world.skyVersion === this.skySeen && this.localOk(world);
      this.roadSig = sig;
      this.roadsLayout = this.layout.version;
      this.roadsBuilt = true;
      roadsChanged = true;
      if (local) {
        // Access may change up to 2·RANGE + 2 tiles from the changed roads (localAccess's inner window).
        const m = 2 * RANGE + 2;
        const N = this.N;
        this.noteRoadChange(Math.max(0, this.rbx0 - m), Math.max(0, this.rby0 - m), Math.min(N - 1, this.rbx1 + m), Math.min(N - 1, this.rby1 + m));
        this.localRoadCaches(world);
        this.localRoads++;
      } else {
        this.computeAccessOwned();
        this.buildRoadCaches();
        this.roadBuilds++;
      }
    }
    if (roadsChanged || world.slotsVersion !== this.slotsSeen) this.computeEdgePoints(world);
    if ((roadsChanged && !local) || world.skyVersion !== this.skySeen) {
      this.skySeen = world.skyVersion;
      this.buildSkyCaches(world);
      this.buildStaticTerms(world);
    }
    this.findDocks(world);
    // The affordable-quarter flag is a world field so wealth.ts and the inspect panel can read it (localRoadCaches
    // copies its own rect).
    if (roadsChanged && !local) world.fields.alleyNear.set(this.alleyNear);
    this.rbx1 = -1;
  }

  /**
   * Whole road-cache builds so far, and the box that local updates changed road, kind, link, access or alley values in
   * since FieldSystem's last whole traffic pass took it (`takeRoadChanges`): traffic recomputes around it (Step 9).
   */
  roadBuilds = 0;
  private cbx0 = 0;
  private cby0 = 0;
  private cbx1 = -1;
  private cby1 = -1;
  private noteRoadChange(x0: number, y0: number, x1: number, y1: number): void {
    if (this.cbx1 < this.cbx0) {
      this.cbx0 = x0;
      this.cby0 = y0;
      this.cbx1 = x1;
      this.cby1 = y1;
      return;
    }
    if (x0 < this.cbx0) this.cbx0 = x0;
    if (y0 < this.cby0) this.cby0 = y0;
    if (x1 > this.cbx1) this.cbx1 = x1;
    if (y1 > this.cby1) this.cby1 = y1;
  }
  /** The road change box since the last call (x1 < x0 when nothing changed), and clear it. */
  takeRoadChanges(): { x0: number; y0: number; x1: number; y1: number } {
    const r = { x0: this.cbx0, y0: this.cby0, x1: this.cbx1, y1: this.cby1 };
    this.cbx1 = -1;
    return r;
  }

  /** Largest box of changed road tiles updated locally (tiles); a bigger one (a long road drag) rebuilds whole. */
  static readonly LOCAL_MAX = 48;

  /**
   * May the road caches update around the changed box? It must be small, and nothing within one tile of it may be a
   * highway (then or now), in a ramp's highway reach (seeds included), under a skyway or in a sky ramp's reach: those
   * caches are network-wide (components, BFS lists in order), so a change there rebuilds whole.
   */
  private localOk(world: World): boolean {
    const { rbx0, rby0, rbx1, rby1, N, kind, hwComp, hwReach, skyReach } = this;
    if (!this.roadsBuilt || rbx1 < rbx0) return false;
    if (rbx1 - rbx0 >= SimGrid.LOCAL_MAX || rby1 - rby0 >= SimGrid.LOCAL_MAX) return false;
    const sky = world.sky;
    const x0 = Math.max(0, rbx0 - 1);
    const x1 = Math.min(N - 1, rbx1 + 1);
    for (let y = Math.max(0, rby0 - 1); y <= Math.min(N - 1, rby1 + 1); y++)
      for (let i = y * N + x0, e = y * N + x1; i <= e; i++)
        if (kind[i] === HIGHWAY || hwComp[i] >= 0 || hwReach[i] >= 0 || skyReach[i] >= 0 || sky[i] !== 0) return false;
    return true;
  }

  /**
   * The road caches around the changed box B (Step 9), equal to computeAccessOwned + buildRoadCaches +
   * buildStaticTerms on the whole owned land when localOk holds: link masks on B ⊕ 1; the alley flags and the
   * avenue / alley terms of roadLv and roadCrime on B ⊕ ROAD_EFFECTS.radius; access on B ⊕ (2·RANGE + 2), from a BFS
   * over that rect ⊕ (2·RANGE + 2) in the whole pass's seed and neighbour order (a tile's access reads only tiles within
   * 2·RANGE + 1 of it). Highway, sky and noise caches are unchanged (localOk).
   */
  private localRoadCaches(world: World): void {
    const { N, kind, linkMask, alleyNear, roadLv, roadCrime } = this;
    const area = N * N;
    const mask = this.layout.mask;
    const { rbx0, rby0, rbx1, rby1 } = this;
    // Link masks.
    for (let y = Math.max(0, rby0 - 1); y <= Math.min(N - 1, rby1 + 1); y++)
      for (let x = Math.max(0, rbx0 - 1); x <= Math.min(N - 1, rbx1 + 1); x++) {
        const i = y * N + x;
        const k = kind[i];
        if (k === K_NONE) {
          linkMask[i] = 0;
          continue;
        }
        let m = 0;
        if (i >= N && links(k, kind[i - N])) m |= 1;
        if (x < N - 1 && links(k, kind[i + 1])) m |= 2;
        if (i < area - N && links(k, kind[i + N])) m |= 4;
        if (x > 0 && links(k, kind[i - 1])) m |= 8;
        linkMask[i] = m;
      }
    // Alley flags and the road terms of land value and crime on A = B ⊕ R, from alleys and avenues within A ⊕ R.
    const R = FX.radius;
    const ax0 = Math.max(0, rbx0 - R);
    const ay0 = Math.max(0, rby0 - R);
    const ax1 = Math.min(N - 1, rbx1 + R);
    const ay1 = Math.min(N - 1, rby1 + R);
    const aw = ax1 - ax0 + 1;
    const an = aw * (ay1 - ay0 + 1);
    if (this.locMark.length < an) this.locMark = new Uint8Array(an * 2);
    const av = this.locMark;
    av.fill(0, 0, an);
    for (let y = ay0; y <= ay1; y++) alleyNear.fill(0, y * N + ax0, y * N + ax1 + 1);
    for (let y = Math.max(0, ay0 - R); y <= Math.min(N - 1, ay1 + R); y++)
      for (let x = Math.max(0, ax0 - R); x <= Math.min(N - 1, ax1 + R); x++) {
        const k = kind[y * N + x];
        if (k !== ALLEY && k !== AVENUE) continue;
        const sy0 = Math.max(ay0, y - R);
        const sy1 = Math.min(ay1, y + R);
        const sx0 = Math.max(ax0, x - R);
        const sx1 = Math.min(ax1, x + R);
        for (let yy = sy0; yy <= sy1; yy++)
          if (k === ALLEY) alleyNear.fill(1, yy * N + sx0, yy * N + sx1 + 1);
          else av.fill(1, (yy - ay0) * aw + sx0 - ax0, (yy - ay0) * aw + sx1 - ax0 + 1);
      }
    const sky = world.sky;
    const RR = SKY.lvRampRadius;
    const { skyList, skyCount } = this;
    for (let y = ay0; y <= ay1; y++)
      for (let x = ax0; x <= ax1; x++) {
        const i = y * N + x;
        if (!mask[i]) continue;
        const a = av[(y - ay0) * aw + x - ax0];
        const al = alleyNear[i];
        roadLv[i] = (a ? FX.avenueLv : 0) + (al ? FX.alleyLv : 0) + (sky[i] & SKY_LINKS ? SKY.lvUnder : 0);
        roadCrime[i] = (a ? FX.avenueCrime : 0) + (al ? FX.alleyCrime : 0);
      }
    // Active sky ramps lift land value within lvRampRadius (once per tile), as buildStaticTerms.
    av.fill(0, 0, an);
    let ramps = false;
    for (let k = 0; k < skyCount; k++) {
      const r = skyList[k];
      if ((sky[r] & SKY_RAMP) === 0 || !rampGround(kind[r])) continue;
      const rx = r % N;
      const ry = (r / N) | 0;
      const sy0 = Math.max(ay0, ry - RR);
      const sy1 = Math.min(ay1, ry + RR);
      const sx0 = Math.max(ax0, rx - RR);
      const sx1 = Math.min(ax1, rx + RR);
      if (sy0 > sy1 || sx0 > sx1) continue;
      ramps = true;
      for (let yy = sy0; yy <= sy1; yy++) av.fill(1, (yy - ay0) * aw + sx0 - ax0, (yy - ay0) * aw + sx1 - ax0 + 1);
    }
    if (ramps)
      for (let y = ay0; y <= ay1; y++)
        for (let x = ax0; x <= ax1; x++) {
          const i = y * N + x;
          if (mask[i] && av[(y - ay0) * aw + x - ax0]) roadLv[i] += SKY.lvRamp;
        }
    const wa = world.fields.alleyNear;
    for (let y = ay0; y <= ay1; y++) wa.set(alleyNear.subarray(y * N + ax0, y * N + ax1 + 1), y * N + ax0);
    this.localAccess();
  }

  /** computeAccessOwned around the changed box (localRoadCaches). */
  private localAccess(): void {
    const { N, kind, roadDist, nearestRoad } = this;
    const mask = this.layout.mask;
    const M = 2 * RANGE + 2;
    const ix0 = Math.max(0, this.rbx0 - M);
    const iy0 = Math.max(0, this.rby0 - M);
    const ix1 = Math.min(N - 1, this.rbx1 + M);
    const iy1 = Math.min(N - 1, this.rby1 + M);
    const ox0 = Math.max(0, ix0 - M);
    const oy0 = Math.max(0, iy0 - M);
    const ox1 = Math.min(N - 1, ix1 + M);
    const oy1 = Math.min(N - 1, iy1 + M);
    const W = ox1 - ox0 + 1;
    const H = oy1 - oy0 + 1;
    const n = W * H;
    if (this.locDist.length < n) {
      this.locDist = new Uint8Array(n * 2);
      this.locNear = new Int32Array(n * 2);
      this.locQueue = new Int32Array(n * 2);
    }
    const dist = this.locDist;
    const near = this.locNear;
    const queue = this.locQueue;
    dist.fill(NO_ROAD, 0, n);
    let head = 0;
    let tail = 0;
    for (const k of SEED_KINDS)
      for (let y = oy0; y <= oy1; y++)
        for (let x = ox0; x <= ox1; x++) {
          const i = y * N + x;
          if (kind[i] !== k) continue;
          const l = (y - oy0) * W + x - ox0;
          dist[l] = 0;
          near[l] = i;
          queue[tail++] = l;
        }
    // The whole pass's neighbour order (rows above, beside, below; left to right), bounded by the rect.
    while (head < tail) {
      const l = queue[head++];
      const d = dist[l];
      if (d >= RANGE) continue;
      const lx = l % W;
      const ly = (l / W) | 0;
      const g = (ly + oy0) * N + lx + ox0;
      const src = near[l];
      const nd = d + 1;
      const lf = lx > 0;
      const rt = lx < W - 1;
      if (ly > 0) {
        const u = l - W;
        const gu = g - N;
        if (lf && dist[u - 1] === NO_ROAD && mask[gu - 1]) {
          dist[u - 1] = nd;
          near[u - 1] = src;
          queue[tail++] = u - 1;
        }
        if (dist[u] === NO_ROAD && mask[gu]) {
          dist[u] = nd;
          near[u] = src;
          queue[tail++] = u;
        }
        if (rt && dist[u + 1] === NO_ROAD && mask[gu + 1]) {
          dist[u + 1] = nd;
          near[u + 1] = src;
          queue[tail++] = u + 1;
        }
      }
      if (lf && dist[l - 1] === NO_ROAD && mask[g - 1]) {
        dist[l - 1] = nd;
        near[l - 1] = src;
        queue[tail++] = l - 1;
      }
      if (rt && dist[l + 1] === NO_ROAD && mask[g + 1]) {
        dist[l + 1] = nd;
        near[l + 1] = src;
        queue[tail++] = l + 1;
      }
      if (ly < H - 1) {
        const b = l + W;
        const gb = g + N;
        if (lf && dist[b - 1] === NO_ROAD && mask[gb - 1]) {
          dist[b - 1] = nd;
          near[b - 1] = src;
          queue[tail++] = b - 1;
        }
        if (dist[b] === NO_ROAD && mask[gb]) {
          dist[b] = nd;
          near[b] = src;
          queue[tail++] = b;
        }
        if (rt && dist[b + 1] === NO_ROAD && mask[gb + 1]) {
          dist[b + 1] = nd;
          near[b + 1] = src;
          queue[tail++] = b + 1;
        }
      }
    }
    // Pass B: alleys reach 1 tile and only where nothing else does.
    for (let y = oy0; y <= oy1; y++)
      for (let x = ox0; x <= ox1; x++) {
        const a = y * N + x;
        if (kind[a] !== ALLEY) continue;
        const la = (y - oy0) * W + x - ox0;
        if (dist[la] === NO_ROAD) {
          dist[la] = 0;
          near[la] = a;
        }
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < oy0 || ny > oy1) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < ox0 || nx > ox1 || (dx === 0 && dy === 0)) continue;
            const lj = (ny - oy0) * W + nx - ox0;
            if (dist[lj] === NO_ROAD && mask[ny * N + nx]) {
              dist[lj] = 1;
              near[lj] = a;
            }
          }
        }
      }
    for (let y = iy0; y <= iy1; y++)
      for (let x = ix0; x <= ix1; x++) {
        const l = (y - oy0) * W + x - ox0;
        const i = y * N + x;
        const d = dist[l];
        roadDist[i] = d;
        nearestRoad[i] = d === NO_ROAD ? -1 : near[l];
      }
  }

  /**
   * The access rule (EXPANSION §3.3, roads.computeAccess) on owned land: a locked tile is off the map (MEGACITY
   * §3.3, O1), so the BFS never steps through a locked district. On one district (or any convex owned land with
   * no locked corner) it equals roads.computeAccess exactly.
   */
  private computeAccessOwned(): void {
    const { kind, roadDist: dist, nearestRoad: near, queue, N, layout } = this;
    const mask = layout.mask;
    const { ck, rowAt } = layout.all;
    const end = rowAt[N];
    dist.fill(NO_ROAD);
    near.fill(-1);
    let head = 0;
    let tail = 0;
    for (const k of SEED_KINDS)
      for (let c = 0; c < end; c += 3)
        for (let i = ck[c], e = ck[c + 1]; i < e; i++)
          if (kind[i] === k) {
            dist[i] = 0;
            near[i] = i;
            queue[tail++] = i;
          }
    // The 8 neighbours in the fixed order (rows above, beside, below; left to right), unrolled: the BFS visits every
    // owned tile within RANGE of a road (≈ 3.7 → 2 ms at 25 districts with the bounds tests hoisted).
    const area = N * N;
    while (head < tail) {
      const i = queue[head++];
      const d = dist[i];
      if (d >= RANGE) continue;
      const x = i % N;
      const src = near[i];
      const nd = d + 1;
      const l = x > 0;
      const r = x < N - 1;
      if (i >= N) {
        const u = i - N;
        if (l && dist[u - 1] === NO_ROAD && mask[u - 1]) {
          dist[u - 1] = nd;
          near[u - 1] = src;
          queue[tail++] = u - 1;
        }
        if (dist[u] === NO_ROAD && mask[u]) {
          dist[u] = nd;
          near[u] = src;
          queue[tail++] = u;
        }
        if (r && dist[u + 1] === NO_ROAD && mask[u + 1]) {
          dist[u + 1] = nd;
          near[u + 1] = src;
          queue[tail++] = u + 1;
        }
      }
      if (l && dist[i - 1] === NO_ROAD && mask[i - 1]) {
        dist[i - 1] = nd;
        near[i - 1] = src;
        queue[tail++] = i - 1;
      }
      if (r && dist[i + 1] === NO_ROAD && mask[i + 1]) {
        dist[i + 1] = nd;
        near[i + 1] = src;
        queue[tail++] = i + 1;
      }
      if (i < area - N) {
        const b = i + N;
        if (l && dist[b - 1] === NO_ROAD && mask[b - 1]) {
          dist[b - 1] = nd;
          near[b - 1] = src;
          queue[tail++] = b - 1;
        }
        if (dist[b] === NO_ROAD && mask[b]) {
          dist[b] = nd;
          near[b] = src;
          queue[tail++] = b;
        }
        if (r && dist[b + 1] === NO_ROAD && mask[b + 1]) {
          dist[b + 1] = nd;
          near[b + 1] = src;
          queue[tail++] = b + 1;
        }
      }
    }
    // Pass B: alleys reach 1 tile and only where nothing else does.
    for (let c = 0; c < end; c += 3)
      for (let a = ck[c], e = ck[c + 1]; a < e; a++) {
        if (kind[a] !== ALLEY) continue;
        if (dist[a] === NO_ROAD) {
          dist[a] = 0;
          near[a] = a;
        }
        const x = a % N;
        const y = (a / N) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= N) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= N || (dx === 0 && dy === 0)) continue;
            const j = ny * N + nx;
            if (dist[j] === NO_ROAD && mask[j]) {
              dist[j] = 1;
              near[j] = a;
            }
          }
        }
      }
  }

  /** Developed (level ≥ 1) and occupied zone tile? */
  developed(i: number): boolean {
    return this.level[i] > 0 && this.zone[i] !== NONE && this.abandoned[i] === 0;
  }

  /** True if (index) has road access (§3.3: a street, avenue or ramp within 3, or an alley within 1). */
  hasRoad(i: number): boolean {
    return this.roadDist[i] <= RANGE;
  }

  /** Ground road tiles of a kind (bridges included). */
  kindTiles(k: RoadKind): number {
    return this.kindCount[k * 2] + this.kindCount[k * 2 + 1];
  }

  /**
   * The road tile a building's trips land on (§3.8): the centre's claiming road for size ≤ 2;
   * for size ≥ 3 the footprint perimeter tile with the smallest access distance (ties: lowest
   * index). -1 when the building has no access.
   */
  accessRoad(b: Building): number {
    const N = this.N;
    const near = this.nearestRoad;
    if (b.size <= 2) return near[(b.y + (b.size >> 1)) * N + b.x + (b.size >> 1)];
    const dist = this.roadDist;
    let best = -1;
    let bestD = 256;
    const x0 = b.x;
    const y0 = b.y;
    const x1 = b.x + b.size - 1;
    const y1 = b.y + b.size - 1;
    for (let y = y0; y <= y1; y++) {
      if (y < 0 || y >= N) continue;
      const edgeRow = y === y0 || y === y1;
      for (let x = x0; x <= x1; x += edgeRow ? 1 : x1 - x0) {
        if (x < 0 || x >= N) continue;
        const i = y * N + x;
        const d = dist[i];
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    }
    return best >= 0 && bestD !== NO_ROAD ? near[best] : -1;
  }

  // ── Road caches ───────────────────────────────────────────────────────────

  /** Link masks, alley flags, highway components and ramp reach, edge points (§3.2, §3.8, §3.10). */
  private buildRoadCaches(): void {
    const { kind, linkMask, alleyNear, hwComp, hwTiles, hwRamps, hwList, hwReach, hwDepth, hwReachList, queue, N, area } = this;
    // Owned land only (O1): locked tiles hold no road, so their link mask stays 0 and they seed nothing.
    const { ck, rowAt } = this.layout.all;
    const end = rowAt[N];

    // Link masks (roadLinks).
    for (let c = 0; c < end; c += 3)
      for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
        const k = kind[i];
        if (k === K_NONE) {
          linkMask[i] = 0;
          continue;
        }
        const x = i % N;
        let m = 0;
        if (i >= N && links(k, kind[i - N])) m |= 1;
        if (x < N - 1 && links(k, kind[i + 1])) m |= 2;
        if (i < area - N && links(k, kind[i + N])) m |= 4;
        if (x > 0 && links(k, kind[i - 1])) m |= 8;
        linkMask[i] = m;
      }

    // Alley within ROAD_EFFECTS.radius.
    alleyNear.fill(0);
    const R = FX.radius;
    for (let c = 0; c < end; c += 3)
      for (let a = ck[c], e = ck[c + 1]; a < e; a++) {
        if (kind[a] !== ALLEY) continue;
        const ax = a % N;
        const ay = (a / N) | 0;
        for (let y = Math.max(0, ay - R); y <= Math.min(N - 1, ay + R); y++)
          for (let x = Math.max(0, ax - R); x <= Math.min(N - 1, ax + R); x++) alleyNear[y * N + x] = 1;
      }

    // Highway components (4-neighbour over Highway tiles only).
    hwComp.fill(-1);
    let comps = 0;
    let hl = 0;
    for (let c0 = 0; c0 < end; c0 += 3)
      for (let s = ck[c0], e = ck[c0 + 1]; s < e; s++) {
        if (kind[s] !== HIGHWAY) continue;
        hwList[hl++] = s;
        if (hwComp[s] !== -1) continue;
        const c = comps++;
        hwTiles[c] = 0;
        hwRamps[c] = 0;
        let head = 0;
        let tail = 0;
        queue[tail++] = s;
        hwComp[s] = c;
        while (head < tail) {
          const i = queue[head++];
          hwTiles[c]++;
          const x = i % N;
          if (i >= N) tail = this.joinHw(i - N, c, tail);
          if (x < N - 1) tail = this.joinHw(i + 1, c, tail);
          if (i < area - N) tail = this.joinHw(i + N, c, tail);
          if (x > 0) tail = this.joinHw(i - 1, c, tail);
        }
      }
    this.hwCompCount = comps;
    this.hwListLen = hl;

    // Ramp reach: multi-source BFS over frontable ground roads from every Ramp that touches a
    // highway (carrying that highway's component; the lowest id if it touches two).
    hwReach.fill(-1);
    hwDepth.fill(255);
    let head = 0;
    let tail = 0;
    for (let c0 = 0; c0 < end; c0 += 3)
      for (let i = ck[c0], e = ck[c0 + 1]; i < e; i++) {
        if (kind[i] !== RAMP) continue;
        const x = i % N;
        let c = NO_COMP;
        if (i >= N && hwComp[i - N] >= 0 && hwComp[i - N] < c) c = hwComp[i - N];
        if (x < N - 1 && hwComp[i + 1] >= 0 && hwComp[i + 1] < c) c = hwComp[i + 1];
        if (i < area - N && hwComp[i + N] >= 0 && hwComp[i + N] < c) c = hwComp[i + N];
        if (x > 0 && hwComp[i - 1] >= 0 && hwComp[i - 1] < c) c = hwComp[i - 1];
        if (c === NO_COMP) continue;
        hwReach[i] = c;
        hwDepth[i] = 0;
        queue[tail++] = i;
      }
    // Ramps per highway component (every ramp touching it counts once for each component it touches).
    for (let c0 = 0; c0 < end; c0 += 3)
      for (let i = ck[c0], e = ck[c0 + 1]; i < e; i++) {
        if (kind[i] !== RAMP) continue;
        const x = i % N;
        const a = i >= N ? hwComp[i - N] : -1;
        const b = x < N - 1 ? hwComp[i + 1] : -1;
        const cc = i < area - N ? hwComp[i + N] : -1;
        const d = x > 0 ? hwComp[i - 1] : -1;
        if (a >= 0) hwRamps[a]++;
        if (b >= 0 && b !== a) hwRamps[b]++;
        if (cc >= 0 && cc !== a && cc !== b) hwRamps[cc]++;
        if (d >= 0 && d !== a && d !== b && d !== cc) hwRamps[d]++;
      }
    this.hwReachLen = this.reachBfs(hwReach, hwDepth, hwReachList, head, tail, HW_REACH);
  }

  /**
   * Regional links (EXPANSION §3.10 with "map border" read as the owned boundary, MEGACITY §3.5): a land road on an
   * owned tile whose outward 4-neighbour is off the map or in a locked slot, and whose inward neighbour (opposite it)
   * is a road it links to. Points per kind, capped at 12 + 4 per district after the first. On a one-district city
   * the boundary is the start slot's edge, so a migrated v3 city keeps exactly its links.
   */
  private computeEdgePoints(world: World): void {
    this.slotsSeen = world.slotsVersion;
    const { N, kind, water } = this;
    const open = (x: number, y: number) => !world.isOwned(x, y);
    let pts = 0;
    // Only a tile with a locked or off-map 4-neighbour can count: walk each owned slot's rim once (Step 9: the whole
    // owned land cost ≈ 0.7 ms at 25 districts on every road change).
    const R = world.region;
    const S = 64;
    const point = (x: number, y: number) => {
      const i = y * N + x;
      const k = kind[i];
      if (k === K_NONE || water[i]) return;
      if (
        (open(x, y - 1) && y + 1 < N && links(k, kind[i + N])) ||
        (open(x, y + 1) && y > 0 && links(k, kind[i - N])) ||
        (open(x - 1, y) && x + 1 < N && links(k, kind[i + 1])) ||
        (open(x + 1, y) && x > 0 && links(k, kind[i - 1]))
      )
        pts += EDGE_POINTS[k] ?? 0;
    };
    for (let s = 0; s < R * R; s++) {
      if (!world.slotOwned[s]) continue;
      const x0 = (s % R) * S;
      const y0 = ((s / R) | 0) * S;
      for (let x = x0; x < x0 + S; x++) {
        point(x, y0);
        point(x, y0 + S - 1);
      }
      for (let y = y0 + 1; y < y0 + S - 1; y++) {
        point(x0, y);
        point(x0 + S - 1, y);
      }
    }
    const cap = EDGE.cap + EDGE.perDistrict * Math.max(0, world.districts.owned.length - 1);
    this.edgePoints = pts > cap ? cap : pts;
  }

  private joinHw(j: number, c: number, tail: number): number {
    if (this.kind[j] !== HIGHWAY || this.hwComp[j] !== -1) return tail;
    this.hwComp[j] = c;
    this.queue[tail] = j;
    return tail + 1;
  }

  /**
   * Continue a seeded multi-source BFS (queue[head..tail) already holds depth-0 seeds with
   * `comp` set) over frontable ground roads, 4-neighbour, first claim wins, depth ≤ `reach`.
   * Fills `list` with every claimed tile in BFS order and returns its length.
   */
  private reachBfs(comp: Int32Array, depth: Uint8Array, list: Uint32Array, head: number, tail: number, reach: number): number {
    const { N, area } = this;
    const q = this.queue;
    const kind = this.kind;
    let n = 0;
    while (head < tail) {
      const i = q[head++];
      list[n++] = i;
      const d = depth[i];
      if (d >= reach) continue;
      const c = comp[i];
      const x = i % N;
      for (let s = 0; s < 4; s++) {
        let j: number;
        if (s === 0) {
          if (i < N) continue;
          j = i - N;
        } else if (s === 1) {
          if (x >= N - 1) continue;
          j = i + 1;
        } else if (s === 2) {
          if (i >= area - N) continue;
          j = i + N;
        } else {
          if (x <= 0) continue;
          j = i - 1;
        }
        if (comp[j] !== -1 || !frontableKind(kind[j])) continue;
        comp[j] = c;
        depth[j] = d + 1;
        q[tail++] = j;
      }
    }
    return n;
  }

  // ── Sky caches ────────────────────────────────────────────────────────────

  /** Sky components (mutual links), the sky tile list, active ramps and their ground reach (§3.7). */
  private buildSkyCaches(world: World): void {
    const sky = world.sky;
    const { kind, skyComp, skyTiles, skyRamps, skyList, skyReach, skyDepth, skyReachList, queue, N, area } = this;
    skyComp.fill(-1);
    let comps = 0;
    let n = 0;
    const { ck, rowAt } = this.layout.all;
    const end = rowAt[N];
    for (let c0 = 0; c0 < end; c0 += 3)
      for (let s = ck[c0], e = ck[c0 + 1]; s < e; s++) {
        if ((sky[s] & SKY_LINKS) === 0) continue;
        skyList[n++] = s;
        if (skyComp[s] !== -1) continue;
        const c = comps++;
        skyTiles[c] = 0;
        skyRamps[c] = 0;
        let head = 0;
        let tail = 0;
        queue[tail++] = s;
        skyComp[s] = c;
        while (head < tail) {
          const i = queue[head++];
          skyTiles[c]++;
          const m = sky[i];
          if ((m & SKY_RAMP) !== 0 && rampGround(kind[i])) skyRamps[c]++;
          const x = i % N;
          if (m & 1 && i >= N && sky[i - N] & 4 && skyComp[i - N] === -1) {
            skyComp[i - N] = c;
            queue[tail++] = i - N;
          }
          if (m & 2 && x < N - 1 && sky[i + 1] & 8 && skyComp[i + 1] === -1) {
            skyComp[i + 1] = c;
            queue[tail++] = i + 1;
          }
          if (m & 4 && i < area - N && sky[i + N] & 1 && skyComp[i + N] === -1) {
            skyComp[i + N] = c;
            queue[tail++] = i + N;
          }
          if (m & 8 && x > 0 && sky[i - 1] & 2 && skyComp[i - 1] === -1) {
            skyComp[i - 1] = c;
            queue[tail++] = i - 1;
          }
        }
      }
    this.skyCompCount = comps;
    this.skyCount = n;

    // Active-ramp reach: BFS over frontable ground roads from the ground under each active ramp.
    skyReach.fill(-1);
    skyDepth.fill(255);
    let tail = 0;
    for (let k = 0; k < n; k++) {
      const i = skyList[k];
      if ((sky[i] & SKY_RAMP) === 0 || !rampGround(kind[i])) continue;
      skyReach[i] = skyComp[i];
      skyDepth[i] = 0;
      queue[tail++] = i;
    }
    this.skyReachLen = this.reachBfs(skyReach, skyDepth, skyReachList, 0, tail, SKY_REACH);
  }

  /** roadLv, roadCrime and the static road / skyway noise (§3.8, §3.9). */
  private buildStaticTerms(world: World): void {
    const { kind, roadLv, roadCrime, roadNoise, alleyNear, mark, skyList, skyCount, N } = this;
    const sky = world.sky;
    const { ck, rowAt } = this.layout.all;
    const end = rowAt[N];
    // Avenue within the effect radius (mark = 1).
    mark.fill(0);
    const R = FX.radius;
    for (let c = 0; c < end; c += 3)
      for (let a = ck[c], e = ck[c + 1]; a < e; a++) {
        if (kind[a] !== AVENUE) continue;
        const ax = a % N;
        const ay = (a / N) | 0;
        for (let y = Math.max(0, ay - R); y <= Math.min(N - 1, ay + R); y++)
          for (let x = Math.max(0, ax - R); x <= Math.min(N - 1, ax + R); x++) mark[y * N + x] = 1;
      }
    for (let c = 0; c < end; c += 3)
      for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
        const av = mark[i];
        const al = alleyNear[i];
        roadLv[i] = (av ? FX.avenueLv : 0) + (al ? FX.alleyLv : 0) + (sky[i] & SKY_LINKS ? SKY.lvUnder : 0);
        roadCrime[i] = (av ? FX.avenueCrime : 0) + (al ? FX.alleyCrime : 0);
      }
    // Active sky ramps lift land value within lvRampRadius (once per tile).
    mark.fill(0);
    const RR = SKY.lvRampRadius;
    for (let k = 0; k < skyCount; k++) {
      const r = skyList[k];
      if ((sky[r] & SKY_RAMP) === 0 || !rampGround(kind[r])) continue;
      const rx = r % N;
      const ry = (r / N) | 0;
      for (let y = Math.max(0, ry - RR); y <= Math.min(N - 1, ry + RR); y++)
        for (let x = Math.max(0, rx - RR); x <= Math.min(N - 1, rx + RR); x++) mark[y * N + x] = 1;
    }
    for (let c = 0; c < end; c += 3) for (let i = ck[c], e = ck[c + 1]; i < e; i++) if (mark[i]) roadLv[i] += SKY.lvRamp;

    // Noise: highways v·(1 − d/(r+1)) for d ≤ r, skyways likewise; max-combined.
    roadNoise.fill(0);
    if (this.hwListLen > 0) this.stampNoise(this.hwList, this.hwListLen, NZ.highway, NZ.highwayRadius);
    if (skyCount > 0) this.stampNoise(skyList, skyCount, SKY.noise, SKY.noiseRadius);
  }

  private stampNoise(list: Uint32Array, len: number, v: number, r: number): void {
    const N = this.N;
    const out = this.roadNoise;
    const inv = 1 / (r + 1);
    for (let k = 0; k < len; k++) {
      const s = list[k];
      const sx = s % N;
      const sy = (s / N) | 0;
      for (let y = Math.max(0, sy - r); y <= Math.min(N - 1, sy + r); y++) {
        const dy = y > sy ? y - sy : sy - y;
        for (let x = Math.max(0, sx - r); x <= Math.min(N - 1, sx + r); x++) {
          const dx = x > sx ? x - sx : sx - x;
          const d = dx > dy ? dx : dy;
          const n = v * (1 - d * inv);
          const j = y * N + x;
          if (n > out[j]) out[j] = n;
        }
      }
    }
  }

  /** Docks: every sky tile over a skyAnchor building's footprint docks it into that tile's component (§3.7). */
  private findDocks(world: World): void {
    const docks = this.skyDocks;
    const dockOf = this.dockOf;
    dockOf.clear();
    for (let c = 0; c < this.skyCompCount; c++) docks[c] = 0;
    if (this.skyCount === 0) return;
    const { skyList, skyComp, bld } = this;
    for (let k = 0; k < this.skyCount; k++) {
      const i = skyList[k];
      const id = bld[i];
      if (id < 0 || dockOf.has(id)) continue;
      const b = world.buildings.get(id);
      if (!b || !ANCHOR[b.type]) continue;
      const c = skyComp[i];
      dockOf.set(id, c);
      docks[c]++;
    }
  }

  /** Does sky component `c` carry anything (an active ramp or a dock)? */
  skyLive(c: number): boolean {
    return c >= 0 && c < this.skyCompCount && (this.skyRamps[c] > 0 || this.skyDocks[c] > 0);
  }

  /**
   * The static terrain term of land value (water views + gentle noise), on owned land (O1): only owned water gives a
   * view and the view's BFS never crosses a locked tile, so the start slot reads exactly what the 64 map did.
   * Recomputed when the owned land grows (annex) or terrain changes (Pump House reclamation, MEGACITY §3.3); the
   * noise term is computed once per slot. Public for tests; scanBegin calls it.
   */
  syncTerrain(world: World): void {
    if (world.slotsVersion === this.terrainSlots && world.terrainVersion === this.terrainSeen) {
      this.tCount = 0;
      this.tRect.x1 = -1;
      return;
    }
    // A terrain change (a Pump House ring, MEGACITY §3.3) recomputes the terrain value within WATER_VIEW_RANGE of what
    // changed, when every change since the last sync came as a 'terrain' event; an annex or anything else, all of it.
    const r = this.tRect;
    const local =
      world.slotsVersion === this.terrainSlots &&
      this.tCount > 0 &&
      this.tCount === world.terrainVersion - this.terrainSeen &&
      r.x1 >= r.x0 &&
      (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) * 4 < this.area;
    this.terrainSlots = world.slotsVersion;
    this.terrainSeen = world.terrainVersion;
    if (local) this.terrainValueAround(world, r.x0, r.y0, r.x1, r.y1);
    else this.computeTerrainValue(world);
    this.tCount = 0;
    r.x1 = -1;
  }

  /** 'terrain' events since the last syncTerrain: how many, and the union of their rects (x1 < x0: none). */
  private tCount = 0;
  private readonly tRect = { x0: 0, y0: 0, x1: -1, y1: -1 };

  private noteTerrain(e: { x0: number; y0: number; x1: number; y1: number }): void {
    const r = this.tRect;
    if (r.x1 < r.x0) {
      r.x0 = e.x0;
      r.y0 = e.y0;
      r.x1 = e.x1;
      r.y1 = e.y1;
    } else {
      if (e.x0 < r.x0) r.x0 = e.x0;
      if (e.y0 < r.y0) r.y0 = e.y0;
      if (e.x1 > r.x1) r.x1 = e.x1;
      if (e.y1 > r.y1) r.y1 = e.y1;
    }
    this.tCount++;
  }

  /**
   * computeTerrainValue on the tiles within WATER_VIEW_RANGE of a changed rect only: their water distance is a path of
   * at most that many owned tiles from water, so seeds and paths lie within twice the range of the rect, and the BFS
   * restricted to that box gives exactly the whole-map distances there. The noise term never changes.
   */
  private terrainValueAround(world: World, rx0: number, ry0: number, rx1: number, ry1: number): void {
    const { N, layout } = this;
    const R = layout.R;
    const mask = layout.mask;
    const V = WATER_VIEW_RANGE;
    const ix0 = Math.max(0, rx0 - V);
    const iy0 = Math.max(0, ry0 - V);
    const ix1 = Math.min(N - 1, rx1 + V);
    const iy1 = Math.min(N - 1, ry1 + V);
    const ox0 = Math.max(0, ix0 - V);
    const oy0 = Math.max(0, iy0 - V);
    const ox1 = Math.min(N - 1, ix1 + V);
    const oy1 = Math.min(N - 1, iy1 + V);
    const q = this.queue;
    const dist = this.mark;
    const tiles = world.tiles;
    let head = 0;
    let tail = 0;
    for (let y = oy0; y <= oy1; y++) {
      const row = y * N;
      dist.fill(NO_ROAD, row + ox0, row + ox1 + 1);
      for (let x = ox0; x <= ox1; x++) {
        const i = row + x;
        if (mask[i] && tiles[i].terrain === Terrain.Water) {
          dist[i] = 0;
          q[tail++] = i;
        }
      }
    }
    while (head < tail) {
      const i = q[head++];
      const d = dist[i];
      if (d >= V) continue;
      const x = i % N;
      const y = (i / N) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < oy0 || ny > oy1) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < ox0 || nx > ox1) continue;
          const j = ny * N + nx;
          if (dist[j] !== NO_ROAD || !mask[j]) continue;
          dist[j] = d + 1;
          q[tail++] = j;
        }
      }
    }
    const tv = this.terrainValue;
    const nz = this.lvNoise;
    const fc = this.floodCap;
    for (let y = iy0; y <= iy1; y++)
      for (let x = ix0; x <= ix1; x++) {
        const i = y * N + x;
        if (!mask[i]) continue;
        const d = dist[i];
        let v = 0;
        if (d > 0 && d <= V) v += LV_WATER * (1 - (d - 1) / V);
        v += nz[i];
        tv[i] = v;
        const cap = DISTRICTS[world.districts.kinds[(y >> 6) * R + (x >> 6)]]?.mods.floodplainMaxLevel;
        fc[i] = cap !== undefined && d === 1 ? cap : 3;
      }
  }

  private computeTerrainValue(world: World): void {
    const { N, layout } = this;
    const R = layout.R;
    const mask = layout.mask;
    const { ck, rowAt } = layout.all;
    const end = rowAt[N];
    const q = this.queue;
    const dist = this.mark;
    dist.fill(NO_ROAD);
    let head = 0;
    let tail = 0;
    const tiles = world.tiles;
    for (let c = 0; c < end; c += 3)
      for (let i = ck[c], e = ck[c + 1]; i < e; i++)
        if (tiles[i].terrain === Terrain.Water) {
          dist[i] = 0;
          q[tail++] = i;
        }
    while (head < tail) {
      const i = q[head++];
      const d = dist[i];
      if (d >= WATER_VIEW_RANGE) continue;
      const x = i % N;
      const y = (i / N) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= N) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= N) continue;
          const j = ny * N + nx;
          if (dist[j] !== NO_ROAD || !mask[j]) continue;
          dist[j] = d + 1;
          q[tail++] = j;
        }
      }
    }
    // The noise term, once per owned slot. Art coordinates (MEGACITY §3.2 artXY): the same on the start slot of
    // either region as on the 64 map.
    const seed = (world.seed % 10007) + 77;
    const o = 64 * ((world.region - 1) >> 1);
    const nz = this.lvNoise;
    for (let s = 0; s < R * R; s++) {
      if (!layout.own[s] || this.noiseDone[s]) continue;
      this.noiseDone[s] = 1;
      const sx = (s % R) << 6;
      const sy = ((s / R) | 0) << 6;
      for (let y = sy; y < sy + 64; y++)
        for (let x = sx; x < sx + 64; x++) nz[y * N + x] = (fbm((x - o) * 0.11, (y - o) * 0.11, seed, 3) - 0.5) * 2 * LV_NOISE;
    }
    const tv = this.terrainValue;
    for (let c = 0; c < end; c += 3)
      for (let i = ck[c], e = ck[c + 1]; i < e; i++) {
        const d = dist[i];
        let v = 0;
        if (d > 0 && d <= WATER_VIEW_RANGE) v += LV_WATER * (1 - (d - 1) / WATER_VIEW_RANGE);
        v += nz[i];
        tv[i] = v;
      }
    // Floodplain caps (land within 1 of owned water in a district with floodplainMaxLevel).
    const fc = this.floodCap;
    fc.fill(3);
    for (let s = 0; s < R * R; s++) {
      if (!layout.own[s]) continue;
      const cap = DISTRICTS[world.districts.kinds[s]]?.mods.floodplainMaxLevel;
      if (cap === undefined) continue;
      const sx = (s % R) << 6;
      const sy = ((s / R) | 0) << 6;
      for (let y = sy; y < sy + 64; y++)
        for (let x = sx; x < sx + 64; x++) {
          const i = y * N + x;
          if (dist[i] === 1) fc[i] = cap;
        }
    }
  }
}

/** Capacity (trips at ~63% congestion) per road kind, indexed by RoadKind (§3.1). */
export const KIND_CAPACITY: readonly number[] = ROAD_KINDS.map((d) => d.capacity);
/** ROAD_POLLUTION multiplier per road kind. */
export const KIND_POLLUTION: readonly number[] = ROAD_KINDS.map((d) => d.pollution);

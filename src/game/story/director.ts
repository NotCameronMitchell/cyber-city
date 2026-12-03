// ─────────────────────────────────────────────────────────────────────────────
// StoryDirector: chapter flow, deck, standing, Trace, deals, endings, view()
// and visual (docs/STORY.md §5–§7, §9, §10.9, §11). Owner: WP-A.
//
// Lifecycle: Game builds a new director whenever game.world is replaced (new
// city, load, restore), after the Simulation exists and before its first
// recomputeAll(). Never cache game.story across a 'world' event.
//
// Clocks: sim days (world.tick; onDay after each sim.step, onMonth on the
// rollover) and real seconds (update(dt)). The pacing clocks count unpaused
// seconds and are saved in world.story, so a reload neither resets nor skips
// them: chapterSec (chapter floor), sinceStartSec (quiet window after a
// title), deckSec (deck gap), frontSec (gap between story cards). The numbers
// come from the story pace (Settings.storyPace → STORY_PACE, docs/PACING.md).
// `activeSec` (unpaused, per session) times the no-answer default; `realSec`
// (all seconds) the boot and title timers.
//
// Cards (docs/PACING.md "Interruptions"):
//   front cards (beats, Silt Logs, endings, chapter rewards): only the boot,
//     key-choice beats, the count, endings and direct replies to a choice open
//     by themselves (blocking). Every other one arrives as the waiting story
//     message (story.waiting, one at a time, banner + goal chip) and opens when
//     the player taps it; chapter progress waits until it is read;
//   deck cards are drawn monthly (pacing.ts): faction, ⚑ and non-urgent system
//     cards wait in COMMS as the pending card (‡ default after 20 d and the
//     pace's seconds); urgent system cards (bailout, the Clip) open at once;
//     whisper cards only go to the COMMS log and the ticker.
// Everything that must survive a save lives in world.story.
// ─────────────────────────────────────────────────────────────────────────────

import { isUnlocked, lockedReason } from '../actions';
import {
  ANNEX,
  BUILDINGS,
  BUILD_REACTION_LIMIT,
  BUILD_REACTION_LIMIT_BY_TYPE,
  bailoutScale,
  DISTRICTS,
  FACTION_BUILD_REACTIONS,
  FACTION_IDS,
  FACTION_LABELS,
  GALLERY_KEY,
  OTHER_REACTIONS,
  SALT,
  STORY_PACE,
  STORY_PACING,
  TRACE,
  UNLOCK_FALLBACK_POP,
  paceOf,
  type PaceTuning,
} from '../config';
import { Rng } from '../rng';
import { storageGet, storageSet } from '../storage';
import { DAYS_PER_MONTH, MONTHS_PER_YEAR, START_YEAR, type BuildingType, type DistrictKind, type StoryPace } from '../types';
import type { World } from '../world';
import {
  evalCond,
  findHold,
  firstMetric,
  formatMetric,
  formatMetricVs,
  logNumber,
  metric,
  metricFmt,
  storyContent,
  updateHolds,
  useStoryContent,
  type ContentIndex,
  type MetricFmt,
} from './conditions';
import {
  addTrace,
  applyEffects,
  applySurge,
  describePatch,
  districtOf,
  effectsText,
  fillTokens,
  findSpot,
  grantLand,
  hintsFor,
  logId,
  signPactEffect,
  whisperBand,
  writeLocals,
  type EffectCtx,
  type EffectHost,
} from './effects';
import { pruneUnknownCards } from './encode';
import {
  changeFavor,
  driftFavor,
  endingRules,
  isActive,
  isRetired,
  isVisible,
  moodDrivers,
  patronOf,
  powerShare,
  shownState,
  standing,
  standings,
  tier,
  tierAtLeast,
  tierOf,
  updateMoods,
} from './factions';
import { NOTE_CROSSINGS_PER_BRIDGE, STORY_CONTENT } from './content';
import { EPILOGUE_DECK, LANDMARK_CARD_ENDING } from './content/cards/epilogue';
import { epilogueTokens, GENERIC_REVIEW_LINE, LANDMARK_SET_COPY, nextReviewLine, reviewLine } from './content/epilogue';
import { goalPay } from '../districts/goals';
import { deriveMarks, landmarkSet, pinSeamMark } from '../marks';
import { clampMods, combine, composeLayers, composeLayersSteps } from './mods';
import { cardEligible, cardFaction, deckGate, defaultChoice, drawCard, FRONT_KINDS, pendingExpired, URGENT_SYSTEM } from './pacing';
import { resolveMods, tierPatches } from './resolve';
import { CHAPTER_NUMERALS, coherenceFor, LONG_AGO_SEC } from './state';
import * as turf from './turf';
import type {
  ActionView,
  Card,
  CardView,
  Chapter,
  ChapterRecapView,
  Choice,
  Effect,
  Ending,
  EndingId,
  FactionId,
  ModPatch,
  FlagValue,
  GangId,
  MessageView,
  Result,
  StoryState,
  StoryView,
  Tier,
  Unlockable,
  VisualState,
} from './types';
import * as vertical from './vertical';

// The story content (pure data) is registered once, when the director module loads.
// Tests may register other content with useStoryContent() before building a director.
useStoryContent(STORY_CONTENT);

const P = STORY_PACING;
/** Real seconds the chapter title card stays up before the trigger beat may open. */
const TITLE_SEC = 3;
/**
 * Longest the UI may hold story cards behind a chapter title it still shows (holdTitle):
 * the title with a summary stays about 14 s (15 with reduced motion), or until tapped.
 */
const TITLE_HOLD_MAX_SEC = 20;
/** Real seconds the incoming banner stays in the view. */
const BANNER_SEC = 6;
/** Choice indices recorded for the ending screen's key-choice icons. */
const KEY_CARDS: readonly string[] = ['ch1.lark', 'ch2.vote', 'ch3.pier', 'ch4.brine', 'ch5.choice'];
/** Chapter of each key choice (the goal drawer's "Story so far"). */
const KEY_CHAPTER: Record<string, number> = { 'ch1.lark': 1, 'ch2.vote': 2, 'ch3.pier': 3, 'ch4.brine': 4, 'ch5.choice': 5 };
/**
 * Story cards that open by themselves and pause (docs/PACING.md): the boot (the
 * story's first card, before COMMS exists), the key choices and the count that
 * opens Charter Night. Endings and Log 6 after them do too; every other story
 * card waits as a message unless it directly answers the choice just made.
 */
const SELF_OPEN: ReadonlySet<string> = new Set(['ch1.boot', ...KEY_CARDS, 'ch6.count']);
/** The Charter Claim each faction row shows in Ch6 (§8.6). */
const FACTION_ENDING: Record<FactionId, EndingId> = {
  board: 'ledger',
  basalt: 'ironwork',
  nacre: 'pearl',
  undertow: 'lowcrown',
  kites: 'lowcrown',
  tuning: 'quiet',
};
const CONTINUE: Choice = { label: 'Continue.', fx: [] };
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const REWARD_PREFIX = 'reward.';

/** What the director needs from Game (Game satisfies it). */
export interface DirectorHost {
  readonly world: World;
  /** The in-progress gesture; beats wait while one is live. */
  readonly preview?: unknown;
  /**
   * `preview` is only a mouse hover's ghost (a PC holding a build tool over the map): beats do not wait for it, or a
   * PC player who keeps a tool in hand would never see a story card (MEGACITY Step 9, S9e).
   */
  readonly previewIsHover?: boolean;
  /** Player settings: the story pace is read live, so a change applies at once (missing = 'relaxed'). */
  readonly settings?: { readonly storyPace?: StoryPace };
}

/** Endings gallery kept across saves (§6.3), stored under GALLERY_KEY. */
export interface StoryGallery {
  v: 1;
  endings: EndingId[];
  lamplight: boolean;
  fullRecall: boolean;
}

/** Read the endings gallery (missing or unreadable storage → empty). */
export function readGallery(): StoryGallery {
  const empty: StoryGallery = { v: 1, endings: [], lamplight: false, fullRecall: false };
  try {
    const raw = storageGet(GALLERY_KEY);
    if (!raw) return empty;
    const g = JSON.parse(raw) as Partial<StoryGallery>;
    return {
      v: 1,
      endings: Array.isArray(g.endings) ? g.endings.filter((e): e is EndingId => typeof e === 'string') : [],
      lamplight: !!g.lamplight,
      fullRecall: !!g.fullRecall,
    };
  } catch {
    return empty;
  }
}

/** Read, patch and write the gallery (storage errors are swallowed by the helpers). */
function writeGallery(patch: (g: StoryGallery) => void): void {
  const g = readGallery();
  patch(g);
  storageSet(GALLERY_KEY, JSON.stringify(g));
}

const ENDING_IDS: readonly EndingId[] = ['ironwork', 'pearl', 'lowcrown', 'ledger', 'quiet'];
const isEndingId = (v: unknown): v is EndingId => ENDING_IDS.includes(v as EndingId);

/** Story RNG that keeps its state in world.story.rng (turf.ts shares the same stream). */
class StoryRng extends Rng {
  constructor(private readonly world: World) {
    super(world.story.rng);
  }
  override next(): number {
    this.state = this.world.story.rng;
    const v = super.next();
    this.world.story.rng = this.state;
    return v;
  }
}

const dateOf = (tick: number) =>
  `${MONTHS[Math.floor(tick / DAYS_PER_MONTH) % MONTHS_PER_YEAR]} ${START_YEAR + Math.floor(tick / (DAYS_PER_MONTH * MONTHS_PER_YEAR))}`;
const num = (n: number) => Math.round(n).toLocaleString('en-US');
const round100 = (v: number) => Math.round(v / 100) * 100;
const short = (f: FactionId) => FACTION_LABELS[f].short;


/** The day of each month the director re-derives the skybridges and the Ribbon (MEGACITY §3.3: off the month tick). */
export const VERTICAL_DAY = 2;
/** The Charter Review card, which gains one callback line (MEGACITY §9.4). */
const REVIEW_CARD = 'ep.review';
/** The urgent bailout (docs/PACING.md); its cash and bond grow with the city (config bailoutScale, carry 40). */
const BAILOUT_CARD = 'sys.bailout';
/**
 * Urgent system cards that are ordinary COMMS cards once an ending is held (drawDeck, deliver): they wait for a full
 * deck slot, never the urgent gate, and never open by themselves. The bailout (a broke post-ending city is not
 * interrupted once a sim year) and the Clip (Trace 100 reached after the ending, carry 40).
 */
const POST_ENDING_COMMS: readonly string[] = [BAILOUT_CARD, 'sys.revealed'];
/**
 * Choices that last (MEGACITY §9): the marks re-derive at once after a story change, and after tile changes at most
 * every this many real seconds (growth changes tiles every frame at speed 3); never on the month tick.
 */
const MARKS_THROTTLE_SEC = 2;
/** The ending each ending landmark belongs to (§9.2). */
const LANDMARK_ENDING: Partial<Record<BuildingType, EndingId>> = { gantry: 'ironwork', glasssmile: 'pearl', breadpier: 'lowcrown', recordtower: 'ledger', stillsquare: 'quiet' };
/** A whisper's line may come straight back only when its faction's standing moved at least this much (Step 9). */
export const WHISPER_REPEAT_MOVE = 5;

/** The card id ('wh:<faction>:<band>') of the most recent whisper in the story log, or null. */
export function lastWhisper(log: readonly { card: string }[]): string | null {
  for (let k = log.length - 1; k >= 0; k--) if (log[k].card.startsWith('wh:')) return log[k].card;
  return null;
}

/** Bread Pier's stalls (§9.2): an untaxed monthly line while the Low Crown is current. */
const PIER_STALLS = { label: 'Pier stalls', perMonth: 900 } as const;
/** The Quiet Hand's Nudge cooldown with the Still Square standing under it (§9.2), against STORY_PACING.nudgeEvery. */
const STILL_SQUARE_NUDGE_DAYS = 270;
/** The Spire's build reaction by its sponsor (MEGACITY §6.2, §8.4); a Nacre (or old, unsponsored) Spire keeps today's row. */
const SPIRE_REACTIONS: Record<'basalt' | 'none', Partial<Record<FactionId, number>>> = {
  basalt: { basalt: 6, nacre: 2, undertow: -2 },
  none: { board: 3 },
};
export class StoryDirector implements EffectHost {
  /** Everything story-specific the renderer reads, once per frame (§9). Mutated in place. */
  readonly visual: VisualState = {
    presence: 0,
    traceFlicker: 0,
    palette: null,
    candles: 0,
    lureCold: false,
    revealed: false,
    mural: false,
    crackdowns: [],
    marks: { list: [], version: 0 },
  };

  /** Unpaused real seconds this session (not saved). */
  activeSec = 0;
  /** All real seconds this session, paused or not (boot and title timers). */
  realSec = 0;

  readonly world: World;
  readonly rng: Rng;
  private readonly host: DirectorHost;
  private readonly idx: ContentIndex;
  private cached: StoryView | null = null;

  // Session timers (not saved).
  private justClosed = false;
  private chainLen = 0;
  private pendingSec = 0;
  private bootAt: number | null = null;
  private chapterStartSec = -1e9;
  private titleUntil = -1;
  /** The UI still shows the chapter title card (holdTitle): story and urgent cards wait for it. */
  private titleShown = false;
  private banner: (NonNullable<StoryView['banner']> & { until: number }) | null = null;
  /** Story cards queued as a direct reply to the choice being resolved: they open right after it closes. */
  private readonly replies = new Set<string>();
  /** > 0 while a player's choice is being applied (replies are recorded). */
  private resolving = 0;
  /** The open card is the first this faction speaks on: its intro shows (CardView.firstMeet). */
  private meetCard: string | null = null;
  private firstUpdate = true;
  private charterDue = false;
  /** The ending screen waits for the final card and Log 6 (mirrors story.flags.endingScreen, which is saved). */
  private endingDue: EndingId | null = null;
  private applying = 0;
  /** The Full Recall star was checked against the gallery this session. */
  private recallChecked = false;
  /** Choices that last (§9): the marks need re-deriving (a story change), world.version they were derived at, seconds since. */
  private marksDirty = true;
  private marksAt = -1;
  private marksSec = 0;
  /** landmarkTermsKey() when the landmark terms were last re-resolved from refreshMarks (null before the first). */
  private landmarkTermsAt: string | null = null;
  /** localsKey() at the last local layer write (onMonth skips an unchanged rewrite). */
  private localsAt = '';
  /** COMMS and Silt Log rows, rebuilt only when the log changes (stable identity for the UI). */
  private commsMemo: { key: string; rows: StoryView['comms'] } | null = null;
  private logsMemo: { key: string; rows: StoryView['logs'] } | null = null;

  constructor(game: DirectorHost) {
    this.host = game;
    this.world = game.world;
    this.rng = new StoryRng(this.world);
    this.idx = storyContent();
    const w = this.world;
    pruneUnknownCards(w.story, (id) => this.knownCard(id));
    // A save from before story.met: every faction that already spoke on a card counts as met.
    if (!Array.isArray(w.story.met)) w.story.met = this.metSoFar();
    // ds.tarmac waits for Tarmac Reach itself (flag apronFamilies, set by Game.annex): a city that annexed it on a build
    // without the flag owns its apron families all the same.
    if (!w.story.flags.apronFamilies && w.districts.owned.some((s) => w.districts.kinds[s] === 'tarmac' && w.variantOf(s) === 0)) w.story.flags.apronFamilies = true;
    if (this.idx.endings.length) turf.setEndingRulesSource((world) => endingRules(world));
    // Derived on load (§10.8): turf stats, vertical caches, local layers, then mods, layers, ledger.
    // The turf layers read world.mods (turfCrimeMul) and standings, so they are written
    // again once the mods are resolved (resolveMods itself reads the turf counts).
    turf.refreshStats(w);
    vertical.refresh(w);
    this.writeLocalLayer();
    this.refreshMods();
    turf.refreshStats(w);
    this.refreshLedger();
    this.refreshVisual();
    // Choices that last (§9.6): the marks are derived on load, never saved; a Charter Review already delivered by a
    // build without callback lines gets its line now.
    this.refreshMarks();
    if ((w.story.pending?.card === REVIEW_CARD || w.story.open?.card === REVIEW_CARD) && !w.story.callbacks?.length) this.pickReviewLine();
    // Ch1 on a city that already has roads (migrated save, or saved before boot): 20 s after load.
    if (w.story.chapter === 1 && w.story.phase === 'waiting' && w.tiles.some((t) => t.road)) {
      this.bootAt = Math.max(0, P.bootLoadDelaySec - TITLE_SEC);
    }
    // An ending screen still owed when the game was saved (final card or Log 6 still up).
    const due = w.story.flags.endingScreen;
    if (isEndingId(due) && w.story.ending) this.endingDue = due;
    else delete w.story.flags.endingScreen;
  }

  /** A card is open (or Charter Night is up) and the sim must pause. */
  get blocking(): boolean {
    return this.world.story.open !== null || this.charterOpen;
  }

  private get charterOpen(): boolean {
    return !!this.world.story.flags.charterNightOpen;
  }

  /** The story pace in effect (read live from the host's settings). */
  get paceId(): StoryPace {
    return paceOf(this.host.settings?.storyPace);
  }

  /** Pacing numbers for the current pace (docs/PACING.md). */
  get pace(): PaceTuning {
    return STORY_PACE[this.paceId];
  }

  /**
   * The UI says whether the chapter title card is still on screen. While it is (for
   * at most TITLE_HOLD_MAX_SEC after the chapter starts), no story card and no urgent
   * deck card opens, so the title never sits over an open card (one modal at a time).
   * Headless runs never call this: the trigger beat then waits TITLE_SEC, as before.
   */
  holdTitle(on: boolean): void {
    this.titleShown = on;
  }

  /** The UI still shows the chapter title (within the hold cap). */
  private titleHeld(): boolean {
    return this.titleShown && this.realSec - this.chapterStartSec < TITLE_HOLD_MAX_SEC;
  }

  // ── Frame update ──────────────────────────────────────────────────────────

  /** Per frame: real-time gates, boot / title / banner timers, the no-answer default, front cards. */
  update(dt: number, paused: boolean): void {
    if (!(dt > 0)) dt = 0;
    const w = this.world;
    const st = w.story;
    this.realSec += dt;
    if (!paused) {
      this.activeSec += dt;
      if (st.chapter <= 6) st.chapterSec = (st.chapterSec ?? 0) + dt;
      // The saved pacing clocks (quiet window, deck gap, story-card gap); capped so they stay small numbers.
      st.sinceStartSec = Math.min(LONG_AGO_SEC, (st.sinceStartSec ?? LONG_AGO_SEC) + dt);
      st.deckSec = Math.min(LONG_AGO_SEC, (st.deckSec ?? 0) + dt);
      st.frontSec = Math.min(LONG_AGO_SEC, (st.frontSec ?? LONG_AGO_SEC) + dt);
      if (st.pending && st.open?.card !== st.pending.card) this.pendingSec += dt;
      // The settle countdown (view.chapter.closesInSec) runs in real seconds, not sim days:
      // rebuild the view when its whole second changes (at most once a second).
      const c = this.cached?.chapter.closesInSec;
      if (c !== undefined && this.closesIn() !== c) this.cached = null;
    }
    if (this.firstUpdate) {
      this.firstUpdate = false;
      if (st.open) w.events.emit('card', { id: st.open.card });
      if (st.pending) w.events.emit('pending', { id: st.pending.card });
      if (this.charterOpen) w.events.emit('charterNight');
      if (this.endingDue && !st.open && !this.endingCardsQueued()) this.emitEnding();
    }
    if (st.chapter === 1 && st.phase === 'waiting') {
      if (this.bootAt === null && this.roadPlaced()) this.bootAt = this.realSec + Math.max(0, P.bootDelaySec - TITLE_SEC);
      if (this.bootAt !== null && this.realSec >= this.bootAt && !st.open) this.startChapter(1);
    }
    if (this.banner && this.realSec >= this.banner.until) {
      this.banner = null;
      this.cached = null;
    }
    if (this.titleUntil >= 0 && this.realSec >= this.titleUntil) {
      this.titleUntil = -1;
      this.cached = null;
    }
    this.checkPending();
    this.tryOpenFront();
    // Choices that last (§9): after a story change at once, after tile changes throttled; never on the month tick.
    this.marksSec += dt;
    if (this.marksDirty || (w.version !== this.marksAt && this.marksSec >= MARKS_THROTTLE_SEC)) this.refreshMarks();
    // MOTH breathing: presence eases toward 1 while a MOTH-speaker card is open.
    let target = 0;
    if (st.open) {
      const id = st.open.card;
      const c = id.startsWith(REWARD_PREFIX) ? null : this.idx.cards.get(id);
      target = !c || c.speaker === 'moth' || c.kind === 'log' ? 1 : 0; // chapter rewards are Silt Logs
    }
    const v = this.visual;
    v.presence += (target - v.presence) * Math.min(1, dt * 1.5);
    if (Math.abs(v.presence - target) < 0.001) v.presence = target;
  }

  private roadPlaced(): boolean {
    for (const s of this.world.signals) if (s.t === 'action' && s.tool === 'road') return true;
    return false;
  }

  // ── Daily ─────────────────────────────────────────────────────────────────

  /** After each sim.step(): signals, holds, goals, triggers, queue, pending timeout; onMonth on rollover. */
  onDay(): void {
    const it = this.dayParts();
    while (!it.next().done);
  }

  /**
   * onDay in parts (MEGACITY §11.1, Step 9): on a month tick it yields between the month's story parts (the turf
   * steps, the moods and trace, the local layer, the layer merge in four shares, the mods and the deck: each ≤ 1 ms at
   * 25 districts in Node), on day 2 between vertical.refresh's steps, so Game can spread them over frames on a
   * handheld (storyDayInParts); on other days it never yields. Run out, it is onDay exactly. While it is part-way, nothing else may run on
   * this world (no sim day, no story frame update, no player action): Game runs it out before any of those.
   */
  *dayParts(): Generator<void, void> {
    const w = this.world;
    if (vertical.onDay(w)) this.markDirty(); // a stage completed: crown mods resolve
    // Timed mods, incomes, locals, pacts and rail cuts end on their day, not at the
    // next rollover: an income runs exactly its months, a 60 d mod 60 days.
    if (this.expireTimed()) this.markDirty();
    this.drainSignals();
    this.fallbackUnlocks();
    this.checkTuning();
    this.stepChapter();
    this.deliverWhispers();
    this.checkPending();
    this.checkCountdown();
    this.checkReviews();
    this.ambient();
    // MEGACITY §3.3 (month end, spread): the skybridges and the Ribbon re-derive on day 2 of each month, off the
    // month tick (≈ 3 ms at 25 districts); player actions still refresh them at once.
    if (w.tick % DAYS_PER_MONTH === VERTICAL_DAY) yield* vertical.refreshSteps(w);
    if (w.tick % DAYS_PER_MONTH === 0) yield* this.monthParts();
    this.checkComplete();
    this.refreshVisual();
    this.cached = null; // live numbers (goals, countdown, pending) changed
  }

  /** Month rollover, after the sim's settleMonth (§11 onMonth order). */
  onMonth(): void {
    const it = this.monthParts();
    while (!it.next().done);
  }

  /** onMonth in parts (see dayParts): yields between its steps; run out, it is onMonth exactly. */
  private *monthParts(): Generator<void, void> {
    const w = this.world;
    const st = w.story;
    // 1. Expire mods, incomes, locals, pacts and rail cuts (onDay already did; deal records
    //    are kept for cooldowns). turf.update owns story.crackdowns' lifetime.
    this.expireTimed(true);
    st.credits = st.credits.filter((c) => c.n > 0);
    // 2–3. Turf (vertical refreshes on day 2, onDay). Its layers merge once, with the locals' below (step 6).
    yield* turf.updateSteps(w, false);
    yield;
    // 4. Mood, standings, drift, favorMonthly; tier events and pulses.
    const before = standings(w);
    updateMoods(w);
    driftFavor(w, w.mods.favorMonthly);
    for (const f of FACTION_IDS) {
      const now = standing(w, f);
      if (now !== before[f]) w.events.emit('standing', { faction: f, delta: now - before[f], value: now });
    }
    this.pulses();
    // 5. Trace: −1 if nothing raised it this month, then traceMonthly.
    this.monthlyTrace();
    yield;
    // 6. Mods, layers, ledger. The local layer part is rewritten only when its inputs changed since the last write
    //    (MEGACITY §11.1 month-end frame: at 25 districts the rewrite is ≈ 2 ms of the month's story parts); the one
    //    compose of the month (turf.update left its merge to this step) runs either way.
    if (this.localsKey() !== this.localsAt) {
      this.writeLocalLayer(false);
      yield;
    }
    yield* composeLayersSteps(w, false, 4);
    yield;
    this.refreshMods();
    this.refreshLedger();
    this.outages();
    // 7. Goals and triggers run daily; the card draw runs here.
    this.drawDeck();
    this.refreshVisual();
    this.cached = null;
  }

  /**
   * Drop timed mods, incomes, locals, pacts and rail cuts whose `until` has come.
   * Returns true if anything ended. A pact ending re-derives the turf layers and a
   * rail cut ending the live network, unless `monthly` (onMonth refreshes both).
   */
  private expireTimed(monthly = false): boolean {
    const w = this.world;
    const st = w.story;
    const tick = w.tick;
    const timed = (m: { until: number }) => m.until < 0 || m.until > tick;
    const live = (m: { until: number }) => m.until > tick;
    const n = st.mods.length + st.incomes.length + st.locals.length;
    if (st.mods.some((m) => !timed(m))) st.mods = st.mods.filter(timed);
    if (st.incomes.some((m) => !live(m))) st.incomes = st.incomes.filter(live);
    if (st.locals.some((m) => !timed(m))) st.locals = st.locals.filter(timed);
    let any = st.mods.length + st.incomes.length + st.locals.length !== n;
    if (st.pacts.some((p) => !live(p))) {
      st.pacts = st.pacts.filter(live);
      if (!monthly) turf.refreshStats(w);
      any = true;
    }
    if (st.railOut.some((r) => !live(r))) {
      st.railOut = st.railOut.filter(live);
      if (!monthly) vertical.refresh(w);
      any = true;
    }
    return any;
  }

  private drainSignals(): void {
    const w = this.world;
    const st = w.story;
    if (!w.signals.length) return;
    for (const s of w.signals) {
      switch (s.t) {
        case 'action':
          if (s.tool === 'road' && st.chapter === 1 && st.phase === 'waiting' && this.bootAt === null) {
            this.bootAt = this.realSec + Math.max(0, P.bootDelaySec - TITLE_SEC);
          }
          break;
        case 'built':
          this.buildReaction(s.type, s.id);
          break;
        case 'bulldozed':
          if (s.fabTiles >= OTHER_REACTIONS.bulldozeFab.fabTiles) this.favorMap(OTHER_REACTIONS.bulldozeFab.favor);
          break;
        case 'milestone':
          this.favorMap(OTHER_REACTIONS.milestone);
          break;
        case 'gangSurge':
          applySurge(w, s.gang, s.x, s.y);
          break;
        case 'corpGrant':
          changeFavor(w, standing(w, 'nacre') > standing(w, 'basalt') ? 'nacre' : 'basalt', OTHER_REACTIONS.corpGrant);
          break;
      }
    }
    w.signals.length = 0;
  }

  private favorMap(m: Partial<Record<FactionId, number>>): void {
    for (const [f, v] of Object.entries(m) as [FactionId, number][]) changeFavor(this.world, f, v);
  }

  /**
   * One-off build reactions (§2.6): only the first N of a type count. The first memorial adds approval +3 for good. A
   * Spire's reaction follows its sponsor (MEGACITY §6.2): Basalt +6 / Nacre +2 / Undertow −2 for a Basalt Spire, Board
   * +3 for an Independent one, today's row for a Nacre one; the per-type limit counts every Spire.
   */
  private buildReaction(type: BuildingType, id = -1): void {
    const st = this.world.story;
    const limit = BUILD_REACTION_LIMIT_BY_TYPE[type] ?? BUILD_REACTION_LIMIT;
    const n = st.builtCounts[type] ?? 0;
    st.builtCounts[type] = n + 1;
    // An ending landmark or a memorial changes the landmark terms (§9.2) and the marks.
    if (LANDMARK_ENDING[type] || type === 'memorial') this.marksDirty = true;
    if (n >= limit) return;
    const sponsor = type === 'spire' ? this.world.buildings.get(id)?.sponsor : undefined;
    const r = sponsor === 'basalt' || sponsor === 'none' ? SPIRE_REACTIONS[sponsor] : FACTION_BUILD_REACTIONS[type];
    if (r) this.favorMap(r);
    if (type === 'memorial' && n === 0 && !st.mods.some((m) => m.id === 'memorial')) {
      st.mods.push({ id: 'memorial', label: 'Sunk Memorial', until: -1, mods: { approvalAdd: 3 } });
      this.refreshMods();
    }
  }

  /** Population fallbacks (§5.0) become explicit unlocks, with their news line and 'unlock' event. */
  private fallbackUnlocks(): void {
    const w = this.world;
    for (const [what, pop] of Object.entries(UNLOCK_FALLBACK_POP) as [Unlockable, number][]) {
      if (w.maxPopulation >= pop && !w.story.unlocks.includes(what)) this.unlockNow(what);
    }
  }

  private unlockNow(what: Unlockable): void {
    applyEffects(this, [{ t: 'unlock', what }], { spot: -1 });
    this.cached = null;
  }

  /** The Tuning wakes at Trace ≥ 40 or when revealed (Ch4 Publish sets the flag itself). */
  private checkTuning(): void {
    const st = this.world.story;
    if (!st.flags.tuningActive && (st.trace >= TRACE.tuningActive || st.revealed)) {
      st.flags.tuningActive = true;
      this.flagSet('tuningActive', true);
    }
  }

  // ── Chapters (§5.0) ───────────────────────────────────────────────────────

  private chapterDef(): Chapter | undefined {
    return this.idx.chapters.get(this.world.story.chapter);
  }

  private stepChapter(): void {
    const w = this.world;
    const st = w.story;
    const tick = w.tick;
    if (st.phase === 'waiting') {
      const ch = this.chapterDef();
      if (!ch || st.open || this.frontDue()) return;
      const waited = tick - st.waitingSince;
      if (st.chapter === 1) {
        // Ch1 opens from the boot timer (update); the day fallbacks apply only while it is
        // unarmed (no road yet), so an old city still gets its load delay.
        if (this.bootAt !== null) return;
        if (waited >= P.hardFallbackDays || (waited >= P.fallbackDays && evalCond(w, ch.fallback))) this.startChapter(1);
        return;
      }
      if (evalCond(w, ch.trigger) || (waited >= P.fallbackDays && evalCond(w, ch.fallback)) || waited >= P.hardFallbackDays) {
        this.startChapter(st.chapter);
      }
      return;
    }
    if (st.phase !== 'active' && st.phase !== 'countdown') return;
    const ch = this.chapterDef();
    if (!ch) return;
    let changed = false;
    for (const g of ch.goals) {
      if (st.goalsDone.includes(g.id) || st.goalsWaived.includes(g.id)) continue;
      updateHolds(w, g.cond);
      if (evalCond(w, g.cond)) {
        st.goalsDone.push(g.id);
        w.events.emit('goal', { id: g.id, done: true });
        changed = true;
      }
    }
    // Waivers: once the chapter has run 720 d AND its real-time floor is met (so no goal
    // is waived while the chapter still has minutes to run), one unmet goal per 360 d
    // counts as done.
    const days = tick - st.chapterTick;
    if (days >= P.waiverAfterDays && this.chapterSettled()) {
      if (st.waiveFrom === null || st.waiveFrom === undefined) st.waiveFrom = tick;
      const allowed = 1 + Math.floor((tick - st.waiveFrom) / P.waiverEveryDays);
      while (st.goalsWaived.length < allowed) {
        const g = ch.goals.find((k) => !st.goalsDone.includes(k.id) && !st.goalsWaived.includes(k.id));
        if (!g) break;
        st.goalsWaived.push(g.id);
        w.addNews(`${g.label}: the city moved on without it.`, 'info');
        w.events.emit('toast', { text: 'The city moved on without it.', kind: 'info' });
        w.events.emit('goal', { id: g.id, done: true });
        changed = true;
      }
    }
    if (changed) this.markChanged();
  }

  private startChapter(n: number): void {
    const w = this.world;
    const st = w.story;
    const ch = this.idx.chapters.get(n);
    if (!ch) return;
    st.chapter = n;
    st.phase = 'active';
    st.chapterTick = w.tick;
    st.beatsShown = [];
    st.goalsDone = [];
    st.goalsWaived = [];
    st.waiveFrom = null;
    st.sinceStartSec = 0; // the quiet build window starts with the title
    for (const g of ch.goals) {
      const h = findHold(g.cond);
      if (h) st.holds[h.key] = 0;
    }
    this.bootAt = null;
    if (n === 1) st.chapterSec = 0; // the boot counts as a completion: Ch1 gets the floor too
    this.chapterStartSec = this.realSec;
    this.titleUntil = this.realSec + TITLE_SEC;
    if (n === 3) turf.forceSeed(w); // §5 Ch3 on start: both gangs seed, the Seam is set
    applyEffects(this, ch.onStart, { spot: -1 });
    // The story UI reads the view inside the 'chapter' handler (title card, summary): rebuild it first.
    this.cached = null;
    w.events.emit('chapter', { n, title: ch.title });
    this.markChanged();
  }

  /** The chapter's next required beat if it is due now (or null). */
  private nextBeat(): string | null {
    const w = this.world;
    const st = w.story;
    if (st.phase !== 'active' && st.phase !== 'countdown') return null;
    const ch = this.chapterDef();
    if (!ch) return null;
    let prevTick = st.chapterTick;
    for (const b of ch.beats) {
      if (b.optional) continue;
      if (st.beatsShown.includes(b.card)) {
        prevTick = st.seen[b.card] ?? prevTick;
        continue;
      }
      if (!this.idx.cards.has(b.card)) continue; // missing content never strands a chapter
      if (st.waiting?.card === b.card) return null; // delivered, unread: the next beat waits for it
      if (b.after === 'trigger') return b.card;
      // Ch6's count also waits for the chapter floor, so the last chapter gets its time to build too.
      if (st.countdownEnd !== null) return w.tick >= st.countdownEnd && (st.chapter !== 6 || this.chapterSettled()) ? b.card : null;
      if (b.after === 'chain') return b.card;
      if ('days' in b.after) return w.tick >= prevTick + b.after.days ? b.card : null;
      const due = evalCond(w, b.after.cond) || w.tick - st.chapterTick >= P.beatFallbackDays;
      return due ? b.card : null;
    }
    return null;
  }

  /** Every required beat of the chapter has been shown. */
  private beatsDone(ch: Chapter): boolean {
    const st = this.world.story;
    for (const b of ch.beats) {
      if (b.optional || !this.idx.cards.has(b.card)) continue;
      if (!st.beatsShown.includes(b.card)) return false;
    }
    return true;
  }

  private checkComplete(): void {
    const w = this.world;
    const st = w.story;
    if (st.phase !== 'active' || st.chapter >= 6) return;
    const ch = this.chapterDef();
    if (!ch || st.open || this.charterOpen || this.frontDue()) return;
    for (const g of ch.goals) if (!st.goalsDone.includes(g.id) && !st.goalsWaived.includes(g.id)) return;
    if (!this.beatsDone(ch)) return;
    // Optional beats count once queued: wait for any still in the queue.
    for (const q of st.queue) if (this.idx.beatChapter.get(q.card) === ch.n) return;
    if (!this.chapterSettled()) return;
    this.completeChapter(ch);
  }

  /** The chapter floor (§5.0): the pace's chapterMinSec unpaused seconds since the last chapter closed. */
  private chapterSettled(): boolean {
    return (this.world.story.chapterSec ?? 0) >= this.pace.chapterMinSec;
  }

  private completeChapter(ch: Chapter): void {
    const w = this.world;
    const st = w.story;
    st.chapterSec = 0;
    applyEffects(
      this,
      ch.reward.filter((e) => !(e.t === 'log' && e.n === ch.log)),
      { spot: -1 },
    );
    this.ownLog(ch.log);
    st.queue.push({ card: `${REWARD_PREFIX}${ch.n}`, tick: w.tick });
    // Completed by the choice just made: the reward card follows it at once.
    if (this.resolving) this.replies.add(`${REWARD_PREFIX}${ch.n}`);
    st.chapter = ch.n + 1;
    st.phase = 'waiting';
    st.waitingSince = w.tick;
    this.markChanged();
  }

  // ── Front cards (beats, logs, endings, rewards) ───────────────────────────

  /** Is a front card due (queued and due, or the chapter's next beat), or a story message waiting? */
  private frontDue(): boolean {
    return !!this.world.story.waiting || this.nextFront() !== null;
  }

  private nextFront(): { card: string; queueIndex: number } | null {
    const st = this.world.story;
    const tick = this.world.tick;
    for (let k = 0; k < st.queue.length; k++) {
      const q = st.queue[k];
      if (q.tick > tick || q.card === st.waiting?.card) continue;
      if (q.card.startsWith(REWARD_PREFIX)) return { card: q.card, queueIndex: k };
      const c = this.idx.cards.get(q.card);
      if (c && (FRONT_KINDS.has(c.kind) || this.idx.beatChapter.has(c.id))) return { card: q.card, queueIndex: k };
    }
    const b = this.nextBeat();
    return b ? { card: b, queueIndex: -1 } : null;
  }

  /**
   * Deliver the next due front card if the gates allow. Right after a close, a
   * direct reply to that choice (or, on a pace that chains, the next due card)
   * opens in place. Otherwise the pace's gap since the last card must have passed,
   * nothing may wait already, no gesture may be live, and the title card gets its seconds.
   * Then the card opens by itself if it is a self-opening one (SELF_OPEN, endings,
   * Log 6), else it becomes the waiting story message.
   */
  private tryOpenFront(): void {
    const st = this.world.story;
    const justClosed = this.justClosed;
    this.justClosed = false;
    if (st.open || this.charterOpen || this.applying) return;
    if (this.host.preview && !this.host.previewIsHover) return;
    const next = this.nextFront();
    if (!next) return;
    const card = this.cardFor(next.card);
    if (!card) {
      if (next.queueIndex >= 0) st.queue.splice(next.queueIndex, 1);
      return;
    }
    const reply = justClosed && this.replies.has(next.card);
    const chained = reply || (justClosed && this.chainLen < this.pace.maxChain);
    // One story message at a time: while one waits unread, only cards that open by themselves may come.
    if (st.waiting && !chained && !this.selfOpens(next.card, card)) return;
    if (!chained) {
      if ((st.frontSec ?? LONG_AGO_SEC) < this.pace.beatGapSec) return;
      // The chapter's own beats wait for the title; while the UI still shows it, every story card does.
      if (this.titleHeld()) return;
      if (this.realSec - this.chapterStartSec < TITLE_SEC && this.idx.beatChapter.get(next.card) === st.chapter) return;
    }
    if (next.queueIndex >= 0) st.queue.splice(next.queueIndex, 1);
    this.replies.delete(next.card);
    if (chained || this.selfOpens(next.card, card)) {
      this.chainLen = chained ? this.chainLen + 1 : 1;
      this.openFront(next.card);
    } else this.deliverWaiting(next.card, card);
  }

  /** Does this story card open by itself (and pause)? The boot, key choices, the count, endings and Log 6. */
  private selfOpens(id: string, card: Card): boolean {
    return SELF_OPEN.has(id) || card.kind === 'ending' || id === `${REWARD_PREFIX}6`;
  }

  private openFront(id: string): void {
    const w = this.world;
    const card = this.cardFor(id);
    if (!card) return;
    const spot = card.spot ? findSpot(w, card.spot, this.rng) : -1;
    this.showFront(id, card, spot);
  }

  /** Mark a story card shown (beat bookkeeping, seen, onShow) and open it. */
  private showFront(id: string, card: Card, spot: number): void {
    const w = this.world;
    const st = w.story;
    if (this.idx.beatChapter.has(id)) {
      if (!st.beatsShown.includes(id)) st.beatsShown.push(id);
      st.lastBeatTick = w.tick;
      if (st.countdownEnd !== null && w.tick >= st.countdownEnd) st.countdownEnd = null;
    }
    st.seen[id] = w.tick;
    st.open = { card: id, spot };
    this.titleUntil = -1;
    this.meet(card);
    this.applying++;
    applyEffects(this, card.onShow, { spot });
    this.applying--;
    w.events.emit('card', { id });
    this.markChanged();
  }

  /**
   * A story card that does not open by itself becomes the waiting message: the
   * incoming banner and the goal chip say so, and it opens when the player taps
   * (openWaiting). It counts as shown only then; chapter progress waits for it.
   */
  private deliverWaiting(id: string, card: Card): void {
    const w = this.world;
    const st = w.story;
    const spot = card.spot ? findSpot(w, card.spot, this.rng) : -1;
    st.waiting = { card: id, tick: w.tick, spot };
    st.frontSec = 0;
    const f = cardFaction(w, card);
    this.banner = {
      id,
      title: fillTokens(w, card.title, spot),
      faction: f,
      kind: card.kind,
      from: this.speakerName(card, f),
      slot: 'story',
      until: this.realSec + BANNER_SEC,
    };
    w.events.emit('incoming', { id });
    this.markChanged();
  }

  /**
   * Factions already met in a save from before story.met existed: each visible faction
   * that spoke on a card already shown (not the COMMS card or story message still unread).
   */
  private metSoFar(): FactionId[] {
    const w = this.world;
    const st = w.story;
    const unread = new Set<string>();
    if (st.pending) unread.add(st.pending.card);
    if (st.waiting && !st.waiting.read) unread.add(st.waiting.card);
    const met = new Set<FactionId>();
    for (const id of Object.keys(st.seen)) {
      if (unread.has(id) && !st.log.some((e) => e.card === id)) continue;
      const card = this.idx.cards.get(id);
      const f = card ? cardFaction(w, card) : null;
      if (f && isVisible(w, f)) met.add(f);
    }
    return FACTION_IDS.filter((f) => met.has(f));
  }

  /** The first card a visible faction speaks on shows its intro (Faction.about) open. */
  private meet(card: Card): void {
    const st = this.world.story;
    const f = cardFaction(this.world, card);
    this.meetCard = null;
    if (!f || !isVisible(this.world, f)) return;
    const met = (st.met ??= []);
    if (met.includes(f)) return;
    met.push(f);
    this.meetCard = card.id;
  }

  // ── Deck (§7.1) ───────────────────────────────────────────────────────────

  private drawDeck(): void {
    const w = this.world;
    const st = w.story;
    const pace = this.pace;
    const gate = deckGate(w, {
      // The chapter title still on screen counts as open: an urgent card waits for it too.
      open: this.blocking || this.titleHeld(),
      pending: st.pending !== null,
      frontDue: this.nextFront() !== null,
      waiting: !!st.waiting,
      sinceCardSec: st.deckSec ?? 0,
      sinceFrontSec: st.frontSec ?? LONG_AGO_SEC,
      sinceStartSec: st.sinceStartSec ?? LONG_AGO_SEC,
      pace,
    });
    if (gate === 'none') return;
    // The optional epilogue cards of the ending landmarks (MEGACITY §9.4) draw only while their ending holds: for this
    // one draw they read as just shown (their `once` keeps them out), then their record is put back.
    const hidden: string[] = [];
    if (st.chapter >= 7)
      for (const [id, e] of Object.entries(LANDMARK_CARD_ENDING)) if (st.ending !== e && st.seen[id] === undefined) hidden.push(id);
    // After the ending the bailout and the Clip are ordinary COMMS cards (deliver): they wait for a full deck slot, never
    // the urgent gate, so a post-ending city is not interrupted and its queued Charter Review still comes.
    if (st.ending && gate === 'urgent') hidden.push(...POST_ENDING_COMMS);
    const hiddenSeen = hidden.map((id) => st.seen[id]);
    for (const id of hidden) st.seen[id] = w.tick;
    // A Charter Review is queued every 1,080 sim days (about a minute at speed 3), so one is always due when a Relaxed deck
    // slot opens: alone it would take every slot after the ending and no epilogue card could come (MEGACITY §9.4). It never
    // takes two slots running: after a slot that delivered one, it waits while another deck card can take this slot. That
    // slot was the review's anyway, so the draw skips the chance roll and a callback card (EPILOGUE_DECK) that is ready
    // goes first, unless a follow-up, a system card or a ⚑ claims the slot; one card a slot still, never more.
    let held: { k: number; q: { card: string; tick: number } } | null = null;
    if (gate === 'all' && st.seen[REVIEW_CARD] !== undefined && st.seen[REVIEW_CARD] === st.lastCardTick) {
      const k = st.queue.findIndex((q) => q.card === REVIEW_CARD && q.tick <= w.tick);
      if (k >= 0) held = { k, q: st.queue.splice(k, 1)[0] };
    }
    let res: ReturnType<typeof drawCard>;
    try {
      const rate = held ? 1 / P.cardChance : w.mods.cardRateMul * pace.cardChanceMul;
      res = drawCard(w, this.rng, isUnlocked(w, 'comms'), rate, gate === 'urgent');
      const step = res.pick?.step;
      if (held && (!step || step === 'seasonal' || step === 'random') && w.tick - st.lastCardTick >= P.minDaysBetween) {
        const ready: Card[] = [];
        for (const c of EPILOGUE_DECK) {
          const card = this.idx.cards.get(c.id);
          if (card && cardEligible(w, card)) ready.push(card);
        }
        if (ready.length) res = { pick: { card: ready[Math.floor(this.rng.next() * ready.length)], step: 'random' }, drop: res.drop };
      }
    } finally {
      hidden.forEach((id, k) => {
        if (hiddenSeen[k] === undefined) delete st.seen[id];
        else st.seen[id] = hiddenSeen[k]!;
      });
    }
    let { pick } = res;
    const remove = [...res.drop];
    if (pick?.queueIndex !== undefined) remove.push(pick.queueIndex);
    remove.sort((a, b) => b - a);
    for (const k of remove) st.queue.splice(k, 1);
    if (held) {
      const before = remove.filter((k) => k < held!.k).length;
      const at = Math.min(st.queue.length, held.k - before);
      // Nothing else could take the slot (the 60 d gap aside): the review takes it after all.
      const review = this.idx.cards.get(REVIEW_CARD);
      if (!pick && review && w.tick - st.lastCardTick >= P.minDaysBetween && cardEligible(w, review, true)) pick = { card: review, step: 'queue' };
      else st.queue.splice(at, 0, held.q);
    }
    if (pick) this.deliver(pick.card);
  }

  /** Deliver a deck card: urgent system cards open now; faction, ⚑ and other system cards wait in COMMS (banner). */
  private deliver(card: Card): void {
    const w = this.world;
    const st = w.story;
    const tick = w.tick;
    // A Charter Review gains one callback line (MEGACITY §9.4), picked as it arrives so it never changes while it waits.
    if (card.id === REVIEW_CARD) this.pickReviewLine();
    const spot = card.spot ? findSpot(w, card.spot, this.rng) : -1;
    st.seen[card.id] = tick;
    st.lastCardTick = tick;
    st.deckSec = 0;
    const f = cardFaction(w, card);
    if (f) st.lastSpeaker = f;
    if (card.kind === 'hostile' && f) {
      st.lastHostileBy[f] = tick;
      st.lastHostileTick = tick;
    }
    this.applying++;
    applyEffects(this, card.onShow, { spot });
    this.applying--;
    if (!(card.kind === 'system' && URGENT_SYSTEM.has(card.id)) || (st.ending && POST_ENDING_COMMS.includes(card.id))) {
      st.pending = { card: card.id, tick, spot };
      this.pendingSec = 0;
      this.banner = {
        id: card.id,
        title: fillTokens(w, card.title, spot),
        faction: f,
        kind: card.kind,
        from: this.speakerName(card, f),
        slot: 'comms',
        until: this.realSec + BANNER_SEC,
      };
      w.events.emit('incoming', { id: card.id });
      w.events.emit('pending', { id: card.id });
    } else {
      st.open = { card: card.id, spot };
      this.chainLen = 1;
      this.meet(card);
      w.events.emit('card', { id: card.id });
    }
    this.markChanged();
  }

  /** No-answer default (§7.1): 20 sim days AND the pace's unpaused seconds, never while the card is open. */
  private checkPending(): void {
    const w = this.world;
    const st = w.story;
    const p = st.pending;
    // Never while any card is open (the player may be reading it, or a beat holds the screen).
    if (!p || st.open || this.applying) return;
    if (!pendingExpired(w, p.tick, this.pendingSec, this.pace)) return;
    const card = this.idx.cards.get(p.card);
    st.pending = null;
    w.events.emit('pending', null);
    if (!card) return;
    const i = defaultChoice(w, card);
    this.resolve(card, p.card, i, p.spot, true);
    const f = cardFaction(w, card);
    w.events.emit('toast', { text: `No answer. ${f ? short(f) : 'The city'} took that as a yes.`, kind: 'info' });
  }

  // ── Player choices ────────────────────────────────────────────────────────

  /** Answer the open card. A locked choice only toasts its reason. */
  choose(choiceIndex: number): void {
    const w = this.world;
    const st = w.story;
    const open = st.open;
    if (!open || this.applying) return;
    const card = this.cardFor(open.card);
    if (!card) {
      st.open = null;
      w.events.emit('card', null);
      return;
    }
    const choices = this.choicesOf(card);
    const ch = choices[choiceIndex];
    if (!ch) return;
    if (ch.requires && !evalCond(w, ch.requires)) {
      w.events.emit('toast', { text: fillTokens(w, ch.lockedHint ?? 'Not available', open.spot), kind: 'error' });
      return;
    }
    const wasPending = st.pending?.card === open.card;
    // Opened from a button (openOnDemand), not delivered: it is neither the COMMS card nor a story message.
    const onDemand = !!card.onDemand && !wasPending && st.waiting?.card !== open.card;
    st.open = null;
    if (wasPending) {
      st.pending = null;
      w.events.emit('pending', null);
    }
    if (st.waiting?.card === open.card) st.waiting = null;
    this.resolve(card, open.card, choiceIndex, open.spot, false, onDemand);
  }

  /**
   * Apply a choice, log it, close the card and run the follow-ups (chains, Charter Night, ending).
   * `onDemand` (a card the player opened from a button, EXPANSION §2.2): the close moves no
   * pacing clock and starts no chain (frontSec, the chain counter and the beat gap stay as
   * they were); anything its choice queues arrives through the normal gates.
   */
  private resolve(card: Card, id: string, i: number, spot: number, auto: boolean, onDemand = false): void {
    const w = this.world;
    const st = w.story;
    const choices = this.choicesOf(card);
    const ch = choices[i] ?? CONTINUE;
    const ctx: EffectCtx = { spot };
    const direct = !auto && !onDemand;
    if (direct) this.resolving++;
    this.applying++;
    applyEffects(this, ch.fx, ctx);
    this.applying--;
    st.log.push({ tick: w.tick, card: id, choice: card.choices.length ? i : null, ...(auto ? { auto: true } : {}) });
    if (st.log.length > P.logKeep) st.log.splice(0, st.log.length - P.logKeep);
    if (KEY_CARDS.includes(id)) st.keyChoices[id] = i;
    if (!auto) {
      // The card was on screen: it closes now, and a direct reply (or a chain) may follow.
      if (direct) {
        w.story.frontSec = 0;
        this.justClosed = true;
      }
      if (this.meetCard === id) this.meetCard = null;
      w.events.emit('card', null);
    }
    this.afterClose();
    // Completion first, so a chapter's reward card follows right after its last beat.
    this.checkComplete();
    if (direct) this.resolving--;
    if (!auto) this.tryOpenFront();
  }

  private afterClose(): void {
    const w = this.world;
    // A choice may have set a flag a mark reads (§9.3): the marks re-derive on the next frame.
    this.marksDirty = true;
    this.writeLocalLayer();
    this.refreshMods();
    this.refreshLedger();
    this.refreshVisual();
    if (this.charterDue && !w.story.open) {
      this.charterDue = false;
      w.events.emit('charterNight');
    }
    // The ending screen follows the final card and Log 6 (§6.1).
    if (this.endingDue && !w.story.open && !this.endingCardsQueued()) this.emitEnding();
    this.markChanged();
    w.events.emit('stats');
  }

  /** Show the ending screen now (once); the saved reminder goes with it. */
  private emitEnding(): void {
    const id = this.endingDue;
    this.endingDue = null;
    delete this.world.story.flags.endingScreen;
    if (id) this.world.events.emit('ending', { id });
  }

  private endingCardsQueued(): boolean {
    for (const q of this.world.story.queue) {
      if (q.card.startsWith(REWARD_PREFIX)) return true;
      const k = this.idx.cards.get(q.card)?.kind;
      if (k === 'ending' || k === 'log') return true;
    }
    return false;
  }

  /**
   * Open a card marked `onDemand` from a button (EXPANSION §2.2, §8.3: the Spaceport's
   * "Launch rights · Choose"). It opens when nothing is open, Charter Night is not up, the
   * card is drawable (its `when` holds, it is not a spent `once`, its faction is visible, its
   * spot resolves). If it already waits as the pending COMMS card, that card opens instead
   * (openPending). It never takes a deck slot: deckSec, frontSec, the chain counter, the beat
   * gap, lastCardTick and the pending slot stay as they were, and its close starts no chain.
   * It marks the card seen (a `once` card is spent) and blocks like any open card; there is
   * no Later (the button is explicit).
   */
  openOnDemand(id: string): Result {
    const w = this.world;
    const st = w.story;
    const card = this.idx.cards.get(id);
    if (!card || !card.onDemand) return { ok: false, reason: 'Not available', cost: 0 };
    if (st.open || this.charterOpen || this.applying) return { ok: false, reason: 'Answer the open message first', cost: 0 };
    if (st.pending?.card === id) {
      this.openPending();
      return { ok: true, cost: 0 };
    }
    if (!cardEligible(w, card)) return { ok: false, reason: 'Not available right now', cost: 0 };
    const spot = card.spot ? findSpot(w, card.spot, this.rng) : -1;
    st.seen[id] = w.tick;
    st.open = { card: id, spot };
    this.meet(card);
    this.applying++;
    applyEffects(this, card.onShow, { spot });
    this.applying--;
    w.events.emit('card', { id });
    this.markChanged();
    return { ok: true, cost: 0 };
  }

  /** Open the pending COMMS card. */
  openPending(): void {
    const w = this.world;
    const st = w.story;
    if (!st.pending || st.open || this.charterOpen) return;
    st.open = { card: st.pending.card, spot: st.pending.spot };
    if (this.banner?.id === st.pending.card) this.banner = null;
    this.chainLen = 1;
    const card = this.idx.cards.get(st.pending.card);
    if (card) this.meet(card);
    w.events.emit('card', { id: st.pending.card });
    this.markChanged();
  }

  /** Open the waiting story message (from the banner, the goal chip or COMMS). The first open marks it shown. */
  openWaiting(): void {
    const w = this.world;
    const st = w.story;
    const wt = st.waiting;
    if (!wt || st.open || this.charterOpen || this.applying) return;
    const card = this.cardFor(wt.card);
    if (!card) {
      st.waiting = null;
      this.markChanged();
      return;
    }
    if (this.banner?.id === wt.card) this.banner = null;
    this.chainLen = 1;
    if (!wt.read) {
      wt.read = true;
      this.showFront(wt.card, card, wt.spot);
      return;
    }
    st.open = { card: wt.card, spot: wt.spot };
    w.events.emit('card', { id: wt.card });
    this.markChanged();
  }

  /** Send the open COMMS card or story message back (a COMMS card keeps its no-answer timer). */
  later(): void {
    const w = this.world;
    const st = w.story;
    if (!st.open) return;
    if (st.pending?.card !== st.open.card && st.waiting?.card !== st.open.card) return;
    st.open = null;
    w.events.emit('card', null);
    this.markChanged();
  }

  // ── Deals, pacts, salt, nudge (§2.6, §3.6, §6.1) ──────────────────────────

  private dealReason(f: FactionId): string | null {
    const w = this.world;
    const st = w.story;
    const deal = this.idx.factions[f]?.deal;
    if (!deal) return 'No deal on offer';
    if (!isVisible(w, f)) return 'Not available';
    if (isRetired(w, f)) return endingRules(w)?.retiredLabel ?? 'Not available';
    const gang = f === 'undertow' || f === 'kites';
    if (gang) {
      if (endingRules(w)?.lockPacts) return 'Pacts are closed';
      if (!isUnlocked(w, 'pact')) return `Locked: reach ${num(UNLOCK_FALLBACK_POP.pact ?? 0)} residents`;
    } else if (!isUnlocked(w, 'deals')) return `Locked: reach ${num(UNLOCK_FALLBACK_POP.deals ?? 0)} residents`;
    const need = deal.minTier === 'allied' ? 'allied' : 'friendly';
    if (!tierAtLeast(w, f, need)) return `Needs ${short(f)} ${need === 'allied' ? 'Allied' : 'Friendly'}`;
    if (!gang) {
      const d = st.deals[deal.id];
      if (d && d.until > w.tick) return `Active · ${d.until - w.tick}d left`;
      if (d && d.cooldownUntil > w.tick) return `Cooldown ${d.cooldownUntil - w.tick}d`;
    }
    const cost = this.dealCost(deal.fx);
    if (cost > 0 && w.funds < cost) return `Not enough credits (need ${num(cost)})`;
    return null;
  }

  private dealCost(fx: readonly Effect[]): number {
    let c = 0;
    for (const e of fx) if (e.t === 'funds' && e.v < 0) c -= e.v;
    return c;
  }

  /** Take a Friendly faction's deal. For the gangs the deal is the pact. */
  takeDeal(f: FactionId): Result {
    if (f === 'undertow' || f === 'kites') return this.signPact(f);
    const w = this.world;
    const reason = this.dealReason(f);
    if (reason) return { ok: false, reason, cost: 0 };
    const deal = this.idx.factions[f]!.deal!;
    const until = w.tick + deal.months * DAYS_PER_MONTH;
    const funds = w.funds;
    applyEffects(this, deal.fx, { spot: -1, dealUntil: until });
    w.story.deals[deal.id] = { until, cooldownUntil: w.tick + deal.cooldownDays };
    this.afterAction();
    return { ok: true, cost: Math.max(0, Math.round(funds - w.funds)) };
  }

  /** Sign (or renew) a gang's pact (§3.6): Friendly or better, no cooldown. */
  signPact(g: GangId): Result {
    const w = this.world;
    const deal = this.idx.factions[g]?.deal;
    let reason = deal ? this.dealReason(g) : null;
    if (!deal) {
      if (endingRules(w)?.lockPacts) reason = 'Pacts are closed';
      else if (!isUnlocked(w, 'pact')) reason = `Locked: reach ${num(UNLOCK_FALLBACK_POP.pact ?? 0)} residents`;
      else if (!tierAtLeast(w, g, 'friendly')) reason = `Needs ${short(g)} Friendly`;
    }
    if (reason) return { ok: false, reason, cost: 0 };
    const months = deal?.months ?? 12;
    const until = w.tick + months * DAYS_PER_MONTH;
    const funds = w.funds;
    if (deal) {
      const fx = deal.fx.some((e) => e.t === 'pact') ? deal.fx : [{ t: 'pact', gang: g, months } as Effect, ...deal.fx];
      applyEffects(this, fx, { spot: -1, dealUntil: until });
      w.story.deals[deal.id] = { until, cooldownUntil: w.tick };
    } else signPactEffect(w, g, months);
    this.afterAction();
    return { ok: true, cost: Math.max(0, Math.round(funds - w.funds)) };
  }

  /** Salt cost now: round100(600 + 0.008 × pop). Never scales with the treasury (money is the reward). */
  saltCost(): number {
    const w = this.world;
    return round100(SALT.base + SALT.perPop * w.stats.population);
  }

  private saltReason(f: FactionId): string | null {
    const w = this.world;
    if (!isUnlocked(w, 'factions')) return `Locked: reach ${num(UNLOCK_FALLBACK_POP.factions ?? 0)} residents`;
    const def = this.idx.factions[f];
    if (f === 'tuning' || (def && !def.salt)) return f === 'tuning' ? "The Tuning won't take salt." : `${short(f)} won't take salt.`;
    if (!isVisible(w, f)) return 'Not available';
    if (isRetired(w, f)) return endingRules(w)?.retiredLabel ?? 'Not available';
    if (endingRules(w)?.lockSalt) return 'The Ledger is open: no more salt';
    const ready = w.story.saltReady[f] ?? 0;
    if (ready > w.tick) return `Cooldown ${ready - w.tick}d`;
    const cost = this.saltCost();
    if (w.funds < cost) return `Not enough credits (need ${num(cost)})`;
    return null;
  }

  /** Send salt (§2.6): favor +8, Trace +3, 90 d cooldown per faction. */
  sendSalt(f: FactionId): Result {
    const w = this.world;
    const reason = this.saltReason(f);
    if (reason) return { ok: false, reason, cost: 0 };
    const cost = this.saltCost();
    w.funds -= cost;
    changeFavor(w, f, SALT.favor);
    addTrace(w, SALT.trace);
    w.story.saltReady[f] = w.tick + SALT.cooldown;
    w.events.emit('toast', { text: `Salt sent. ${short(f)} remembers.`, kind: 'good' });
    this.afterAction();
    return { ok: true, cost };
  }

  private nudgeReason(f: FactionId): string | null {
    const w = this.world;
    if (!endingRules(w)?.nudge) return 'Not available';
    if (!isActive(w, f)) return 'Not available';
    if (w.story.nudgeReady > w.tick) return `Cooldown ${w.story.nudgeReady - w.tick}d`;
    return null;
  }

  /** Quiet Hand Nudge: +15 favor to one faction, once per 360 d (270 d with the Still Square standing, §9.2). */
  nudge(f: FactionId): Result {
    const w = this.world;
    const reason = this.nudgeReason(f);
    if (reason) return { ok: false, reason, cost: 0 };
    changeFavor(w, f, P.nudgeFavor);
    const square = w.story.ending === 'quiet' && this.landmarks().some((l) => l.type === 'stillsquare');
    w.story.nudgeReady = w.tick + (square ? Math.min(P.nudgeEvery, STILL_SQUARE_NUDGE_DAYS) : P.nudgeEvery);
    this.afterAction();
    return { ok: true, cost: 0 };
  }

  private afterAction(): void {
    this.marksDirty = true;
    this.writeLocalLayer();
    this.refreshMods();
    this.refreshLedger();
    this.refreshVisual();
    this.markChanged();
  }

  // ── Endings (§6) ──────────────────────────────────────────────────────────

  private claimsHold(e: Ending): boolean {
    if (e.id === 'quiet') return true;
    return e.claims.every((c) => evalCond(this.world, c.cond));
  }

  /** Hold the charter for an ending (Charter Night). The Quiet Hand is always allowed. */
  chooseEnding(id: EndingId): Result {
    const w = this.world;
    if (!this.charterOpen) return { ok: false, reason: 'The count is not open', cost: 0 };
    const e = this.idx.ending.get(id);
    if (!e) return { ok: false, reason: 'Unknown ending', cost: 0 };
    if (!this.claimsHold(e)) {
      const miss = e.claims.find((c) => !evalCond(w, c.cond));
      return { ok: false, reason: miss ? `Claim not met: ${miss.label}` : 'Claims not met', cost: 0 };
    }
    if (w.story.ending === id) {
      // Charter Review: keep the charter as it is.
      w.story.flags.charterNightOpen = false;
      w.story.nextReview = w.tick + P.reviewEvery;
      this.afterAction();
      return { ok: true, cost: 0 };
    }
    this.setEnding(e);
    return { ok: true, cost: 0 };
  }

  private setEnding(e: Ending): void {
    const w = this.world;
    const st = w.story;
    const v = e.rules.variant;
    const prev = st.ending;
    const prevVariant = st.endingVariant;
    const prevTick = st.endingTick;
    st.ending = e.id;
    st.endingTick = w.tick;
    st.endingVariant = v && evalCond(w, v.when) ? v.id : null;
    // Megacity (MEGACITY §9.6): the ending history (each ending held and for how long); a review that keeps the
    // ending adds nothing. The first ending also brings a land grant (§8.2); a review swap does not.
    const hist = (st.endingHistory ??= prev ? [{ id: prev, variant: prevVariant, from: prevTick ?? w.tick, to: null }] : []);
    const last = hist[hist.length - 1];
    if (!last || last.id !== e.id || last.variant !== st.endingVariant || last.to !== null) {
      if (last && last.to === null) last.to = w.tick;
      hist.push({ id: e.id, variant: st.endingVariant, from: w.tick, to: null });
      if (hist.length > 32) hist.splice(0, hist.length - 32);
    }
    if (!prev) grantLand(w, 1, 'ending');
    st.nextReview = w.tick + P.reviewEvery;
    st.flags.charterNightOpen = false;
    this.charterDue = false;
    st.countdownEnd = null;
    st.chapter = 7;
    st.phase = 'ended';
    if (this.idx.cards.has(e.card)) st.queue.push({ card: e.card, tick: w.tick });
    if (!st.logs.includes(6)) {
      this.ownLog(6);
      st.queue.push({ card: `${REWARD_PREFIX}6`, tick: w.tick });
    }
    writeGallery((g) => {
      if (!g.endings.includes(e.id)) g.endings.push(e.id);
      if (st.endingVariant === 'lamplight') g.lamplight = true;
    });
    // Saved too, so a reload while the final card or Log 6 is up still ends on the screen.
    this.endingDue = e.id;
    st.flags.endingScreen = e.id;
    // The final card follows the confirm at once, and Log 6 follows the final card.
    this.replies.add(e.card);
    this.replies.add(`${REWARD_PREFIX}6`);
    this.justClosed = true;
    turf.refreshStats(w);
    this.afterAction();
    this.tryOpenFront();
    if (!st.open && !this.endingCardsQueued()) this.emitEnding();
  }

  /** Charter Night: six more months. */
  recount(): void {
    const w = this.world;
    const st = w.story;
    if (!this.charterOpen) return;
    st.flags.charterNightOpen = false;
    st.countdownEnd = w.tick + 180;
    if (st.chapter === 6) st.phase = 'countdown';
    this.markChanged();
  }

  /** Countdown ended with no beat left to show: the count reopens (Recount). */
  private checkCountdown(): void {
    const w = this.world;
    const st = w.story;
    if (st.countdownEnd === null || w.tick < st.countdownEnd) return;
    const ch = this.chapterDef();
    if (ch && !this.beatsDone(ch)) return; // the chapter's count beat opens instead
    st.countdownEnd = null;
    this.charterNight();
  }

  /** Charter Review every 1,080 d after an ending, and the Full Recall coda (§6.3). */
  private checkReviews(): void {
    const w = this.world;
    const st = w.story;
    if (!st.ending) return;
    if (st.nextReview !== null && w.tick >= st.nextReview) {
      st.nextReview = w.tick + P.reviewEvery;
      if (this.idx.cards.has('ep.review') && !st.queue.some((q) => q.card === 'ep.review')) this.queue('ep.review', 0);
    }
    // The coda draws itself (system card, `when` logs ≥ 12 & chapter ≥ 7); queue it only if the content gives no `when`.
    const coda = this.idx.cards.get('coda.recall');
    if (coda && !coda.when && st.logs.length >= 12 && !st.flags.fullRecall && st.seen['coda.recall'] === undefined) {
      if (!st.queue.some((q) => q.card === 'coda.recall')) this.queue('coda.recall', 0);
    }
    // A save that earned Full Recall elsewhere (or before storage worked): star it once per session.
    if (st.flags.fullRecall && !this.recallChecked) {
      this.recallChecked = true;
      if (!readGallery().fullRecall) writeGallery((g) => (g.fullRecall = true));
    }
  }

  // ── EffectHost ────────────────────────────────────────────────────────────

  /** Schedule a card (beat, deck follow-up, whisper or log) `days` from now. */
  queue(card: string, days: number): void {
    const st = this.world.story;
    if (!this.knownCard(card)) return;
    const tick = this.world.tick + Math.max(0, days);
    // `+0d` from a choice the player just made: a direct reply, it follows the card at once.
    if (this.resolving && days <= 0) this.replies.add(card);
    if (st.queue.some((q) => q.card === card && q.tick === tick)) return;
    st.queue.push({ card, tick });
  }

  /** Own Silt Log n and show its card next. */
  log(n: number): void {
    if (this.ownLog(n) && this.idx.logCards.has(n)) this.queue(this.idx.logCards.get(n)!.id, 0);
  }

  private ownLog(n: number): boolean {
    const st = this.world.story;
    if (!(n >= 1 && n <= 12) || st.logs.includes(n)) return false;
    st.logs.push(n);
    this.world.events.emit('log', { n });
    return true;
  }

  flagSet(key: string, v: FlagValue): void {
    const st = this.world.story;
    if (key === 'tuningActive' && v && !st.flags.hymnQueued) {
      st.flags.hymnQueued = true;
      this.queue('tu.hymn', 15);
    }
    if (key === 'fullRecall' && v) {
      this.recallChecked = true;
      writeGallery((g) => (g.fullRecall = true));
    }
  }

  countdown(days: number): void {
    const st = this.world.story;
    st.countdownEnd = this.world.tick + days;
    if (st.chapter === 6) st.phase = 'countdown';
  }

  charterNight(): void {
    this.world.story.flags.charterNightOpen = true;
    if (this.world.story.open || this.applying) this.charterDue = true;
    else this.world.events.emit('charterNight');
    this.markChanged();
  }

  /**
   * Annex reactions (MEGACITY §8.2): each lobbyist of the annexed district +ANNEX.lobbyFavor (+repeat when a district
   * of this kind was owned before); each lobbyist of the other current candidates (kinds not yet owned) rivalLobbyFavor
   * once per faction (a faction that lobbied for the annexed one too gets only the plus); the Tarmac lease: the chosen
   * corp leaseFavor, the other leaseRivalFavor. The hidden Tuning is never a lobbyist before it is active (the kind's
   * lobbyFallback speaks instead). Ordinary favor changes; no card opens.
   */
  onAnnex(kind: DistrictKind, lease: 'nacre' | 'basalt' | undefined, repeat: boolean, rivalKinds: readonly DistrictKind[] = []): void {
    const w = this.world;
    const owned = new Set(w.districts.owned.map((s) => w.districts.kinds[s]));
    const lobbyOf = (k: DistrictKind): FactionId[] => {
      const def = DISTRICTS[k];
      if (!def) return [];
      return def.lobby.flatMap((f) => (f === 'tuning' && !w.story.flags.tuningActive ? (def.lobbyFallback ? [def.lobbyFallback] : []) : [f]));
    };
    const mine = new Set(lobbyOf(kind));
    const plus = repeat ? ANNEX.repeatLobbyFavor : ANNEX.lobbyFavor;
    const minus = repeat ? ANNEX.repeatRivalLobbyFavor : ANNEX.rivalLobbyFavor;
    for (const f of mine) changeFavor(w, f, plus);
    const hit = new Set<FactionId>();
    for (const k of rivalKinds) {
      if (k === kind || owned.has(k)) continue;
      for (const f of lobbyOf(k)) if (!mine.has(f)) hit.add(f);
    }
    for (const f of hit) changeFavor(w, f, minus);
    if (lease) {
      changeFavor(w, lease, ANNEX.leaseFavor);
      changeFavor(w, lease === 'nacre' ? 'basalt' : 'nacre', ANNEX.leaseRivalFavor);
    }
    this.markDirty();
  }

  ending(id: EndingId): void {
    const e = this.idx.ending.get(id);
    if (e) this.setEnding(e);
  }

  // ── Monthly helpers ───────────────────────────────────────────────────────

  /** Hostile pulses: each Hostile faction's pulse fx every pulseEvery days (the clock starts on entering Hostile). */
  private pulses(): void {
    const w = this.world;
    const st = w.story;
    for (const f of FACTION_IDS) {
      const def = this.idx.factions[f];
      const hostile = isActive(w, f) && tierOf(standing(w, f)) === 'hostile';
      if (!hostile || !def?.hostile.pulse?.length || !def.hostile.pulseEvery) {
        delete st.lastPulseBy[f];
        continue;
      }
      const last = st.lastPulseBy[f];
      if (last === undefined) {
        st.lastPulseBy[f] = w.tick;
        continue;
      }
      if (w.tick - last < def.hostile.pulseEvery) continue;
      st.lastPulseBy[f] = w.tick;
      applyEffects(this, def.hostile.pulse, { spot: -1 });
    }
  }

  private monthlyTrace(): void {
    const w = this.world;
    const st = w.story;
    if (!st.traceRaisedThisMonth) addTrace(w, -TRACE.monthlyDecay);
    const tm = w.mods.traceMonthly;
    if (tm) addTrace(w, tm);
    st.traceRaisedThisMonth = false;
  }

  /** `outageChance` (Go to ground): each service building may go offline 10 d each month. */
  private outages(): void {
    const w = this.world;
    const p = w.mods.outageChance;
    if (!(p > 0)) return;
    let news = false;
    for (const b of w.buildings.values()) {
      if (BUILDINGS[b.type]?.category !== 'services' || b.offline > 0) continue;
      if (this.rng.next() >= p) continue;
      b.offline = 10;
      w.markChanged(b.x, b.y, b.x + b.size - 1, b.y + b.size - 1);
      if (!news) {
        news = true;
        w.addNews(`Lamps stutter in ${districtOf(w, b.y * w.N + b.x)}. Something else is in the wires.`, 'bad');
      }
    }
  }

  /** world.ledger: story incomes by label, the Off-ledger take, skybridge and rail upkeep (§11 onMonth 6). */
  private refreshLedger(): void {
    const w = this.world;
    const st = w.story;
    const L = w.ledger;
    L.income.length = 0;
    L.expense.length = 0;
    const byLabel = new Map<string, number>();
    for (const inc of st.incomes) if (inc.until > w.tick) byLabel.set(inc.label, (byLabel.get(inc.label) ?? 0) + inc.perMonth);
    // Bread Pier's stalls (MEGACITY §9.2): untaxed, only while the Low Crown holds the charter.
    if (st.ending === 'lowcrown' && this.landmarks().some((l) => l.type === 'breadpier')) byLabel.set(PIER_STALLS.label, (byLabel.get(PIER_STALLS.label) ?? 0) + PIER_STALLS.perMonth);
    if (!endingRules(w)?.endOffLedger) {
      let off = turf.pactCut(w);
      for (const b of w.buildings.values()) if (b.type === 'tidemarket' && b.powered && b.offline <= 0) off += 250;
      if (off > 0) byLabel.set('Off-ledger', (byLabel.get('Off-ledger') ?? 0) + off);
    }
    for (const [label, v] of byLabel) {
      const amount = Math.round(Math.abs(v));
      if (!amount) continue;
      (v > 0 ? L.income : L.expense).push({ label, amount });
    }
    const up = vertical.upkeep(w);
    if (up.skybridges > 0) L.expense.push({ label: 'Skybridges', amount: Math.round(up.skybridges) });
    if (up.rail > 0) L.expense.push({ label: 'Ribbon Rail', amount: Math.round(up.rail) });
  }

  // ── Whispers, callbacks and MOTH notes (§7.9) ─────────────────────────────

  private deliverWhispers(): void {
    const w = this.world;
    const st = w.story;
    for (let k = st.queue.length - 1; k >= 0; k--) {
      const q = st.queue[k];
      if (q.tick > w.tick) continue;
      const c = this.idx.cards.get(q.card);
      if (!c || c.kind !== 'whisper') continue;
      st.queue.splice(k, 1);
      st.seen[c.id] = w.tick;
      st.log.push({ tick: w.tick, card: c.id, choice: null });
      w.addNews(fillTokens(w, c.body), 'flavor');
      this.markChanged();
    }
    if (st.log.length > P.logKeep) st.log.splice(0, st.log.length - P.logKeep);
  }

  private ambient(): void {
    const w = this.world;
    const st = w.story;
    const awake = st.chapter > 1 || st.phase !== 'waiting';
    if (!awake) return;
    // Whispers every 60 d: the visible faction whose standing moved most since the last one. Nothing moved, nothing
    // to whisper; and the last whisper's line never comes straight back unless its faction moved by WHISPER_REPEAT_MOVE
    // (Step 9: a still city after an ending heard the same Sallow line every two months).
    if (w.tick - st.lastWhisperTick >= P.whisperEvery && isUnlocked(w, 'comms')) {
      st.lastWhisperTick = w.tick;
      let best: FactionId | null = null;
      let move = 0;
      const now = standings(w);
      const last = lastWhisper(st.log);
      for (const f of FACTION_IDS) {
        if (!isActive(w, f) || !this.idx.whispers[f]) continue;
        const d = Math.abs(now[f] - (st.whisperSnap[f] ?? 0));
        if (last === `wh:${f}:${whisperBand(now[f])}` && d < WHISPER_REPEAT_MOVE) continue;
        if (d > move) {
          move = d;
          best = f;
        }
      }
      st.whisperSnap = { ...now };
      if (best) {
        const band = whisperBand(now[best]);
        const line = this.idx.whispers[best]![band];
        if (line) {
          st.log.push({ tick: w.tick, card: `wh:${best}:${band}`, choice: null });
          if (st.log.length > P.logKeep) st.log.splice(0, st.log.length - P.logKeep);
          w.addNews(fillTokens(w, line), 'flavor');
          this.markChanged();
        }
      }
    }
    // MOTH notes every 45 d, rotating from noteIdx.
    const notes = this.idx.notes;
    if (notes.length && w.tick - st.lastNoteTick >= P.noteEvery) {
      st.lastNoteTick = w.tick;
      for (let k = 0; k < notes.length; k++) {
        const j = (st.noteIdx + k) % notes.length;
        const note = notes[j];
        if (!evalCond(w, note.when) || (note.log !== undefined && !st.logs.includes(note.log))) continue;
        st.noteIdx = (j + 1) % notes.length;
        w.addNews(this.fillNote(note.text), 'flavor');
        break;
      }
    }
  }

  private fillNote(text: string): string {
    const w = this.world;
    let lit = 0;
    let worst = -1;
    for (let i = 0; i < w.tiles.length; i++) {
      const t = w.tiles[i];
      if (t.road) lit++;
      if (t.zone && t.level > 0 && !t.abandoned && (worst < 0 || w.fields.crime[i] > w.fields.crime[worst])) worst = i;
    }
    return fillTokens(w, text, worst, {
      lit: num(lit),
      dark: num(w.stats.unpoweredTiles),
      pop: num(w.stats.population),
      crime: String(Math.round((worst >= 0 ? w.fields.crime[worst] : 0) * 100)),
      trace: String(Math.round(w.story.trace)),
      // The people who walked the sky today, as inspect counts them (vertical.walkersToday); the flat rate per bridge
      // when the payoff counts none (bridges not yet active).
      n: num(vertical.walkersToday(w) || NOTE_CROSSINGS_PER_BRIDGE * w.vertical.metrics.skybridges),
    });
  }

  // ── Mods, visual, dirty ───────────────────────────────────────────────────

  /** Re-resolve mods and rebuild the view (WP-C calls it after a crackdown, pact or stage change). */
  markDirty(): void {
    this.marksDirty = true;
    this.writeLocalLayer();
    this.refreshMods();
    this.refreshLedger();
    this.refreshVisual();
    this.markChanged();
  }

  /** The view changed: drop the cache and tell the UI. */
  private markChanged(): void {
    this.cached = null;
    this.world.events.emit('story');
  }

  /** world.mods ← resolveMods (+ the ending landmarks' terms, §9.2); world.layers ← composeLayers(layerParts). */
  private refreshMods(): void {
    const m = resolveMods(this.world);
    const lm = this.landmarkPatches();
    if (lm.length) {
      for (const p of lm) combine(m, p);
      clampMods(m);
    }
    this.world.mods = m;
    composeLayers(this.world);
  }

  // ── Choices that last (MEGACITY §9) ───────────────────────────────────────

  /**
   * The sandbox's landmark set (MEGACITY §3.8, §9.2): once every landmark and, through Charter Reviews, all five ending
   * landmarks stand after the ending, one ticker line and a late goal's pay (§3.7's rule), once a city (flag
   * `landmarkSet`). Read from the marks' count, so it runs when they re-derive, never on the month tick; nothing opens.
   */
  private checkLandmarkSet(): void {
    const w = this.world;
    const st = w.story;
    if (!st.ending || st.flags.landmarkSet || !landmarkSet(w).done) return;
    st.flags.landmarkSet = true;
    const pay = goalPay(w, 0);
    w.funds += pay;
    w.addNews(LANDMARK_SET_COPY.news.replace('{pay}', pay.toLocaleString('en-US')), 'good');
  }

  /**
   * Re-derive the marks (never saved). Only the ending landmarks (and the Lower Wards memorial) feed the mods, the
   * local layer and the ledger, so those re-resolve only when that set or its current / dormant state changes, not on
   * every changed mark (the dark blocks and the Seam marks move with turf and growth: at 25 districts that was a
   * 5–10 ms re-resolve every 2 s outside the frame guard).
   */
  private refreshMarks(): void {
    const w = this.world;
    const before = this.visual.marks.version;
    const was = this.visual.marks;
    pinSeamMark(w); // the Seam's marks stay where Chapter III's choice was made (marks.ts seamMarkTile)
    this.visual.marks = deriveMarks(w);
    this.marksDirty = false;
    this.marksAt = w.version;
    this.marksSec = 0;
    this.checkLandmarkSet();
    const key = this.landmarkTermsKey();
    if (key !== this.landmarkTermsAt) {
      const first = this.landmarkTermsAt === null;
      this.landmarkTermsAt = key;
      if (!first) {
        this.writeLocalLayer();
        this.refreshMods();
        this.refreshLedger();
      }
    }
    if (was !== this.visual.marks && before !== 0 && this.visual.marks.version !== before) this.markChanged();
  }

  /** What the ending landmarks' terms are derived from (landmarkPatches, writeLocalLayer, refreshLedger). */
  private landmarkTermsKey(): string {
    const w = this.world;
    const st = w.story;
    let k = `${st.ending}|${st.endingVariant}|${st.seen['ch4.logs'] !== undefined ? 1 : 0}`;
    for (const l of this.landmarks()) k += `|${l.type}@${l.b.x},${l.b.y}`;
    for (const b of w.buildings.values())
      if (b.type === 'memorial' && w.kindAt(b.x, b.y) === 'sunk' && w.isOwned(b.x, b.y)) {
        k += '|lowerWards';
        break;
      }
    return k;
  }

  /** The ending landmarks that stand, and whether their ending is current (§9.2). */
  private landmarks(): { type: BuildingType; b: { x: number; y: number }; current: boolean }[] {
    const w = this.world;
    const out: { type: BuildingType; b: { x: number; y: number }; current: boolean }[] = [];
    for (const b of w.buildings.values()) {
      const e = LANDMARK_ENDING[b.type];
      if (e && !out.some((o) => o.type === b.type)) out.push({ type: b.type, b, current: w.story.ending === e });
    }
    return out;
  }

  /**
   * The ending landmarks' city-wide terms (§9.2), derived each time the mods resolve. Kept after a review swap (the
   * landmark is history): approval (Record Tower +3, Still Square +1, +2 under Lamplight) and, from the Lower Wards
   * memorial row of §9.3, +1 for a Sunk Memorial inside the Sunk once Chapter IV's logs were read. Only while the
   * landmark's ending is current: the Gantry's industrial demand and its reactor / Stratablock / Foundry Spine price
   * cut, the Record Tower's upkeep cut. (Faction power is factions.ts', visitors sim/tuning.ts', the Pier's stalls
   * the ledger's and its turf terms landmarkTerms.ts' (turf.ts reads them), land value the local layer's; the Nudge
   * cooldown is nudge()'s.)
   */
  private landmarkPatches(): ModPatch[] {
    const w = this.world;
    const st = w.story;
    const out: ModPatch[] = [];
    for (const l of this.landmarks()) {
      if (l.type === 'recordtower') {
        out.push({ approvalAdd: 3 });
        if (l.current) out.push({ upkeepMul: 0.98 });
      } else if (l.type === 'stillsquare') out.push({ approvalAdd: l.current && st.endingVariant === 'lamplight' ? 2 : 1 });
      else if (l.type === 'gantry' && l.current) out.push({ demandInd: 0.05, costMul: { reactor: 0.95, stack: 0.95, foundry: 0.95 } });
    }
    if (st.seen['ch4.logs'] !== undefined) {
      for (const b of w.buildings.values())
        if (b.type === 'memorial' && w.kindAt(b.x, b.y) === 'sunk' && w.isOwned(b.x, b.y)) {
          out.push({ approvalAdd: 1 });
          break;
        }
    }
    return out;
  }

  /** What the local layer part is written from: the live locals and the ending landmarks' land value terms. */
  private localsKey(): string {
    const w = this.world;
    let k = `${w.area}`;
    for (const l of w.story.locals) if (l.until < 0 || l.until > w.tick) k += `|${l.id}:${l.x},${l.y},${l.r},${l.crimeAdd},${l.lvAdd}`;
    for (const l of this.landmarks()) if (l.type === 'glasssmile' || l.type === 'recordtower') k += `|${l.type}:${l.b.x},${l.b.y}`;
    return k;
  }

  /**
   * The local layer part: the story's locals (effects.ts writeLocals) plus the ending landmarks' land value (§9.2,
   * kept after a swap): the Glass Smile +0.04 r14, the Record Tower +0.03 r12. Derived: they ride along for this one
   * write and are never saved.
   */
  private writeLocalLayer(compose = true): void {
    const w = this.world;
    const st = w.story;
    this.localsAt = this.localsKey();
    let n = 0;
    for (const l of this.landmarks()) {
      const lv = l.type === 'glasssmile' ? 0.04 : l.type === 'recordtower' ? 0.03 : 0;
      if (!lv) continue;
      const size = BUILDINGS[l.type].size;
      st.locals.push({ id: `lm.${l.type}`, x: l.b.x + size / 2, y: l.b.y + size / 2, r: l.type === 'glasssmile' ? 14 : 12, until: -1, crimeAdd: 0, lvAdd: lv });
      n++;
    }
    try {
      writeLocals(w, compose);
    } finally {
      if (n) st.locals.splice(st.locals.length - n, n);
    }
  }

  /** Pick the Charter Review's callback line (§9.4) and record it: one per review, never repeated; the generic last. */
  private pickReviewLine(): void {
    const st = this.world.story;
    const line = nextReviewLine(st);
    const cb = (st.callbacks ??= []);
    const k = cb.indexOf(line.id);
    if (k >= 0) cb.splice(k, 1); // only the generic line can come again: it moves to the end
    cb.push(line.id);
    if (cb.length > 64) cb.splice(0, cb.length - 64);
  }

  /** The line the current Charter Review shows: the last one picked. */
  private currentReviewLine(): string | null {
    const cb = this.world.story.callbacks;
    const id = cb?.length ? cb[cb.length - 1] : GENERIC_REVIEW_LINE;
    return reviewLine(id)?.text ?? null;
  }

  private refreshVisual(): void {
    const w = this.world;
    const st = w.story;
    const v = this.visual;
    const rules = endingRules(w);
    v.traceFlicker = st.flags.traceFrozen || rules?.retireTrace ? 0 : Math.max(0, Math.min(1, st.trace / TRACE.max));
    v.palette = st.ending ? (st.endingVariant ?? st.ending) : null;
    v.candles =
      st.endingVariant === 'lamplight' ? 1 : st.flags.tuningActive ? Math.max(0, Math.min(1, standing(w, 'tuning') / 60)) : 0;
    v.lureCold = st.flags.lure === 'running';
    v.revealed = st.revealed;
    v.mural = !!st.flags.mural;
    let n = 0;
    for (const c of st.crackdowns) {
      if (c.until < w.tick) continue;
      const z = v.crackdowns[n] ?? (v.crackdowns[n] = { x: 0, y: 0, r: 0 });
      z.x = c.x;
      z.y = c.y;
      z.r = c.r;
      n++;
    }
    v.crackdowns.length = n;
  }

  // ── Content helpers ───────────────────────────────────────────────────────

  private knownCard(id: string): boolean {
    if (id.startsWith(REWARD_PREFIX)) return this.idx.chapters.has(Number(id.slice(REWARD_PREFIX.length)));
    return this.idx.cards.has(id);
  }

  /** The card for an open / queued id (chapter rewards resolve to their Silt Log card). */
  private cardFor(id: string): Card | undefined {
    if (id.startsWith(REWARD_PREFIX)) {
      const ch = this.idx.chapters.get(Number(id.slice(REWARD_PREFIX.length)));
      const log = ch ? this.idx.logCards.get(ch.log) : undefined;
      if (!ch) return undefined;
      return log
        ? { ...log, id, sys: ch.rewardSys || log.sys }
        : { id, kind: 'log', speaker: 'moth', title: ch.title, sys: ch.rewardSys, body: ch.epigraph, choices: [] };
    }
    return this.idx.cards.get(id);
  }

  private choicesOf(card: Card): readonly Choice[] {
    if (card.id === BAILOUT_CARD) return this.bailoutChoices(card);
    return card.choices.length ? card.choices : [CONTINUE];
  }

  /** The bailout's choices for this city's size: cash and bond × bailoutScale(owned) (one district: as written). */
  private bailoutChoices(card: Card): readonly Choice[] {
    const n = this.world.districts.owned.length;
    const k = bailoutScale(n);
    if (k === 1) return card.choices;
    const memo = this.bailoutMemo;
    if (memo && memo.n === n && memo.card === card) return memo.choices;
    const scale = (e: Effect): Effect =>
      e.t === 'funds' ? { ...e, v: Math.round((e.v * k) / 100) * 100 } : e.t === 'income' ? { ...e, perMonth: Math.round((e.perMonth * k) / 10) * 10 } : e;
    const choices = card.choices.map((c) => ({ ...c, fx: c.fx.map(scale) }));
    this.bailoutMemo = { n, card, choices };
    return choices;
  }
  private bailoutMemo: { n: number; card: Card; choices: readonly Choice[] } | null = null;

  // ── View (§10.9) ──────────────────────────────────────────────────────────

  /** Cached plain-data view for the UI, every token filled. */
  view(): StoryView {
    return (this.cached ??= this.buildView());
  }

  private buildView(): StoryView {
    const w = this.world;
    const st = w.story;
    const ch = this.chapterDef();
    const rules = endingRules(w);
    return {
      chapter: this.chapterView(ch),
      goals: this.goalsView(ch),
      countdownDays: st.countdownEnd !== null ? Math.max(0, st.countdownEnd - w.tick) : null,
      claims: st.chapter >= 6 || this.charterOpen ? this.claimsView() : [],
      factions: FACTION_IDS.map((f) => this.factionView(f)),
      trace: {
        value: Math.round(st.trace),
        revealed: st.revealed,
        frozen: !!st.flags.traceFrozen,
        retired: !!rules?.retireTrace,
      },
      card: st.open ? this.cardView(st.open.card, st.open.spot) : null,
      pending: this.pendingView(),
      banner: this.bannerView(),
      messages: this.messagesView(),
      storySoFar: this.storySoFarView(),
      pace: this.paceId,
      comms: this.commsView(),
      logs: this.logsView(),
      coherence: coherenceFor(st.logs.length),
      unlocked: {
        factions: isUnlocked(w, 'factions'),
        comms: isUnlocked(w, 'comms'),
        turfOverlay: isUnlocked(w, 'turfOverlay'),
      },
      ending: st.ending
        ? {
            id: st.ending,
            variant: st.endingVariant,
            keyChoices: Object.entries(st.keyChoices).map(([card, choice]) => ({ card, choice })),
          }
        : null,
      titleCard:
        this.titleUntil >= 0 && ch
          ? {
              numeral: CHAPTER_NUMERALS[st.chapter] ?? '',
              title: ch.title,
              epigraph: fillTokens(w, ch.epigraph),
              question: ch.question,
              coherence: coherenceFor(st.logs.length),
              ...(ch.summary ? { summary: fillTokens(w, ch.summary) } : {}),
            }
          : null,
    };
  }

  private bannerView(): StoryView['banner'] {
    const b = this.banner;
    if (!b) return null;
    const { until: _until, ...view } = b;
    return view;
  }

  /** Messages waiting for the player: the story message (required for progress), then the COMMS card. */
  private messagesView(): MessageView[] {
    const w = this.world;
    const st = w.story;
    const out: MessageView[] = [];
    const add = (id: string, spot: number, slot: MessageView['slot']) => {
      const card = this.cardFor(id);
      if (!card) return;
      const f = cardFaction(w, card);
      out.push({ id, slot, kind: card.kind, title: fillTokens(w, card.title, spot), faction: f, from: this.speakerName(card, f), required: slot === 'story' });
    };
    if (st.waiting) add(st.waiting.card, st.waiting.spot, 'story');
    if (st.pending) add(st.pending.card, st.pending.spot, 'comms');
    return out;
  }

  /** Finished chapters with their recap and the key choice made in each (the goal drawer's "Story so far"). */
  private storySoFarView(): ChapterRecapView[] {
    const w = this.world;
    const st = w.story;
    const last = st.chapter >= 7 ? 6 : st.chapter - 1;
    const out: ChapterRecapView[] = [];
    for (let n = 1; n <= last; n++) {
      const ch = this.idx.chapters.get(n);
      if (!ch) continue;
      const choices: string[] = [];
      for (const [id, i] of Object.entries(st.keyChoices)) {
        if (KEY_CHAPTER[id] !== n) continue;
        const label = this.idx.cards.get(id)?.choices[i]?.label;
        if (label) choices.push(fillTokens(w, label));
      }
      if (n === 6 && st.ending) {
        const e = this.idx.ending.get(st.ending);
        if (e) choices.push(e.title);
      }
      out.push({ n, numeral: CHAPTER_NUMERALS[n] ?? '', title: ch.title, recap: ch.recap ? fillTokens(w, ch.recap) : '', choices });
    }
    return out;
  }

  private chapterView(ch: Chapter | undefined): StoryView['chapter'] {
    const st = this.world.story;
    const out: StoryView['chapter'] = {
      n: st.chapter,
      numeral: CHAPTER_NUMERALS[st.chapter] ?? '',
      title: ch?.title ?? (st.chapter >= 7 ? 'Epilogue' : ''),
      question: ch?.question ?? '',
      phase: st.phase,
    };
    // Not before the chapter's title card: while it waits to start, its summary would be an early reveal.
    if (ch?.summary && st.phase !== 'waiting') out.summary = fillTokens(this.world, ch.summary);
    // Ch6: the countdown has run out but the chapter floor still holds the count.
    if (ch && st.chapter === 6 && st.countdownEnd !== null && this.world.tick >= st.countdownEnd && !this.chapterSettled()) {
      out.closesInSec = this.closesIn();
    }
    // Settling: every goal, required beat and queued optional beat done, only the
    // chapter floor holds it open (the same gates as checkComplete, in that order).
    if (ch && st.phase === 'active' && st.chapter < 6 && !this.chapterSettled() && this.beatsDone(ch)) {
      const goalsDone = ch.goals.every((g) => st.goalsDone.includes(g.id) || st.goalsWaived.includes(g.id));
      const owed = st.queue.some((q) => this.idx.beatChapter.get(q.card) === ch.n);
      if (goalsDone && !owed) out.closesInSec = this.closesIn();
    }
    return out;
  }

  /** Whole unpaused seconds until the chapter floor lets the chapter close (≥ 1). */
  private closesIn(): number {
    return Math.max(1, Math.ceil(this.pace.chapterMinSec - (this.world.story.chapterSec ?? 0)));
  }

  /** Memo key for rows that only change with the log (and the patron, which titles may name). */
  private memoKey(n: number, head?: { tick: number; card: string }, last?: { tick: number; card: string; choice?: number | null; auto?: boolean }): string {
    const tail = last ? `${last.tick}|${last.card}|${last.choice ?? ''}|${last.auto ? 1 : 0}` : '';
    return `${n}|${head ? `${head.tick}|${head.card}` : ''}|${tail}|${patronOf(this.world)}`;
  }

  private commsView(): StoryView['comms'] {
    const log = this.world.story.log;
    const key = this.memoKey(log.length, log[0], log[log.length - 1]);
    if (this.commsMemo?.key !== key) this.commsMemo = { key, rows: log.map((e) => this.commsRow(e)) };
    return this.commsMemo.rows;
  }

  private logsView(): StoryView['logs'] {
    const logs = this.world.story.logs;
    const key = `${logs.join(',')}|${patronOf(this.world)}|${this.world.cityName}`;
    if (this.logsMemo?.key !== key) this.logsMemo = { key, rows: Array.from({ length: 12 }, (_, k) => this.logRow(k + 1)) };
    return this.logsMemo.rows;
  }

  private goalsView(ch: Chapter | undefined): StoryView['goals'] {
    if (!ch || this.world.story.phase === 'waiting') return [];
    const w = this.world;
    const st = w.story;
    return ch.goals.map((g) => {
      const done = st.goalsDone.includes(g.id);
      const waived = st.goalsWaived.includes(g.id);
      const out = { id: g.id, label: g.label, done: done || waived, waived, now: '', need: '', progress: 0 };
      const hold = findHold(g.cond);
      const simple = firstMetric(g.cond);
      if (hold && !g.show) {
        const held = Math.min(hold.days, st.holds[hold.key] ?? 0);
        out.now = `${held}/${hold.days} days`;
        out.need = `${hold.days} days`;
        out.progress = held / hold.days;
      } else if (g.show || simple) {
        const m = g.show?.m ?? simple!.m;
        const target = g.show?.target ?? simple!.v;
        const fmt: MetricFmt = g.show?.fmt ?? metricFmt(m);
        const op = simple && simple.m === m ? simple.op : '>=';
        const v = metric(w, m);
        const atMost = op === '<=' || op === '<';
        out.now = formatMetricVs(v, target, fmt, atMost);
        out.need = `${atMost ? '≤' : '≥'} ${formatMetric(target, fmt)}`;
        out.progress = atMost ? (v <= target ? 1 : target > 0 ? Math.max(0, Math.min(1, target / v)) : 0) : target > 0 ? Math.max(0, Math.min(1, v / target)) : 1;
      } else {
        out.now = done ? '✓' : '✗';
      }
      if (done || waived) out.progress = 1;
      if (waived) out.now = 'waived';
      return out;
    });
  }

  private claimsView(): StoryView['claims'] {
    const w = this.world;
    return this.idx.endings.map((e) => {
      const rows = e.claims.map((c) => {
        const ok = evalCond(w, c.cond);
        const row: { label: string; ok: boolean; gap?: string } = { label: fillTokens(w, c.label), ok };
        if (c.show) {
          const fmt = metricFmt(c.show.m);
          row.gap = `${formatMetricVs(metric(w, c.show.m), c.show.target, fmt)} / ${formatMetric(c.show.target, fmt)}`;
        }
        return row;
      });
      return { id: e.id, title: e.title, becomes: e.becomes, ok: e.id === 'quiet' || rows.every((r) => r.ok), rows };
    });
  }

  private factionView(f: FactionId): StoryView['factions'][number] {
    const w = this.world;
    const st = w.story;
    const def = this.idx.factions[f];
    const shown = shownState(w, f);
    const s = standing(w, f);
    const t: Tier = tier(w, f);
    const visible = shown === 'yes';
    const retired = isRetired(w, f);
    const rules = endingRules(w);
    const row: StoryView['factions'][number] = {
      id: f,
      name: visible ? (def?.name ?? FACTION_LABELS[f].name) : '???',
      leader: visible ? (def?.leader ?? '') : shown === 'silhouette' ? 'lamps in windows' : '',
      callsYou: visible ? (def?.callsYou ?? '') : '',
      shown,
      tier: t,
      standing: visible ? s : 0,
      power: f === 'tuning' || (def && !def.inPowerBar) ? null : Math.round(powerShare(w, f)),
      drivers: visible
        ? moodDrivers(w, f)
            .map((d) => ({ label: d.label, value: Math.round(d.value) + 0 }))
            .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
        : [],
      deal: visible && def?.deal ? this.dealView(f) : null,
      salt: visible ? this.saltView(f) : null,
      nudge: visible && rules?.nudge ? this.actionView('Nudge', 0, this.nudgeReason(f), [{ k: 'favor', f, dir: 1, pips: 2 }], st.nudgeReady - w.tick) : null,
      exclusive: null,
      penalties: visible ? this.penalties(f) : [],
    };
    if (visible && def?.about) row.about = fillTokens(w, def.about);
    if (visible && def?.exclusive) {
      const reason = lockedReason(w, def.exclusive);
      row.exclusive = { type: def.exclusive, buildable: !reason, ...(reason ? { reason } : {}) };
    }
    if (retired) row.retiredLabel = rules?.retiredLabel ?? 'Retired';
    if (st.chapter >= 6 && visible) {
      const e = this.idx.ending.get(FACTION_ENDING[f]);
      if (e) {
        const miss = e.id === 'quiet' ? undefined : e.claims.find((c) => !evalCond(w, c.cond));
        let gap = '';
        if (miss?.show) gap = ` ${formatMetricVs(metric(w, miss.show.m), miss.show.target, metricFmt(miss.show.m))} / ${formatMetric(miss.show.target, metricFmt(miss.show.m))}`;
        row.claim = miss ? `${e.title}: ${fillTokens(w, miss.label)}${gap}` : `${e.title}: every claim holds`;
      }
    }
    return row;
  }

  private actionView(label: string, cost: number, reason: string | null, hints: ActionView['hints'], cooldown = 0): ActionView {
    const v: ActionView = { label, cost, enabled: !reason, hints };
    if (reason) v.reason = reason;
    if (cooldown > 0) v.cooldownDays = cooldown;
    return v;
  }

  private dealView(f: FactionId): ActionView {
    const w = this.world;
    const deal = this.idx.factions[f]!.deal!;
    const d = w.story.deals[deal.id];
    const cd = d && d.cooldownUntil > w.tick && d.until <= w.tick ? d.cooldownUntil - w.tick : 0;
    const v = this.actionView(fillTokens(w, deal.name), this.dealCost(deal.fx), this.dealReason(f), hintsFor(w, deal.fx), cd);
    return v;
  }

  private saltView(f: FactionId): ActionView {
    const w = this.world;
    const ready = w.story.saltReady[f] ?? 0;
    return this.actionView(
      'Send salt',
      this.saltCost(),
      this.saltReason(f),
      [
        { k: 'favor', f, dir: 1, pips: 1 },
        { k: 'trace', v: SALT.trace },
      ],
      ready - w.tick,
    );
  }

  /** Active penalty chips, e.g. "Cold: build costs ×1.15". */
  private penalties(f: FactionId): string[] {
    const out: string[] = [];
    const gang = f === 'undertow' || f === 'kites';
    for (const t of tierPatches(this.world)) {
      if (t.f !== f || t.kind === 'perk') continue;
      const text = describePatch(t.patch);
      if (t.kind === 'cold') out.push(`Cold: ${text || (gang ? 'turf spreads ×1.5' : 'no deals')}`);
      else if (text) out.push(`Hostile: ${text}`);
    }
    return out;
  }

  private cardView(id: string, spot: number): CardView | null {
    const w = this.world;
    const st = w.story;
    const card = this.cardFor(id);
    if (!card) return null;
    const f = cardFaction(w, card);
    // The epilogue tokens {seamPast} {votePast} {logsPast} (MEGACITY §9.4) resolve from the key choices.
    const tok = st.chapter >= 7 ? epilogueTokens(st) : undefined;
    let body = fillTokens(w, card.body, spot, tok);
    if (card.kind === 'ending' && st.endingVariant === 'lamplight') {
      const v = this.idx.ending.get(st.ending ?? 'quiet')?.rules.variant;
      const extra = v && v.card !== card.id ? this.idx.cards.get(v.card) : undefined;
      if (extra && this.idx.ending.get(st.ending!)?.card === card.id) body += `\n\n${fillTokens(w, extra.body, spot)}`;
    }
    // The Charter Review's second paragraph: the callback line this review picked (§9.4), the way Lamplight adds its own.
    if (id === REVIEW_CARD) {
      const line = this.currentReviewLine();
      if (line) body += `\n\n${fillTokens(w, line, spot)}`;
    }
    const pending = st.pending?.card === id ? st.pending : null;
    const message = !!pending || st.waiting?.card === id;
    const view: CardView = {
      id,
      kind: card.kind,
      faction: f,
      speakerName: this.speakerName(card, f),
      title: fillTokens(w, card.title, spot, tok),
      body,
      canLater: message,
      choices: this.choicesOf(card).map((c) => {
        const locked = c.requires && !evalCond(w, c.requires) ? fillTokens(w, c.lockedHint ?? 'Not available', spot, tok) : undefined;
        return {
          label: fillTokens(w, c.label, spot, tok),
          hints: hintsFor(w, c.fx),
          effectsText: effectsText(w, c.fx),
          ...(locked ? { locked } : {}),
          isDefault: !!c.default,
        };
      }),
    };
    if (card.with) view.with = card.with;
    if (card.sys) view.sys = fillTokens(w, card.sys, spot);
    if (card.brief) view.brief = fillTokens(w, card.brief, spot, tok);
    if (this.meetCard === id) view.firstMeet = true;
    if (message) view.fromMessage = true;
    if (pending) {
      view.autoInDays = Math.max(0, P.pendingDays - (w.tick - pending.tick));
      view.autoInSec = Math.max(0, Math.ceil(this.pace.pendingMinSec - this.pendingSec));
    }
    return view;
  }

  private speakerName(card: Card, f: FactionId | null): string {
    if (card.name) return fillTokens(this.world, card.name);
    if (f) return this.idx.factions[f]?.leader ?? FACTION_LABELS[f].name;
    if (card.speaker === 'moth') return 'MOTH';
    if (card.speaker === 'lure') return 'LURE';
    return 'System';
  }

  private pendingView(): StoryView['pending'] {
    const w = this.world;
    const p = w.story.pending;
    if (!p) return null;
    const card = this.idx.cards.get(p.card);
    if (!card) return null;
    return {
      id: p.card,
      title: fillTokens(w, card.title, p.spot),
      faction: cardFaction(w, card) ?? 'board',
      daysLeft: Math.max(0, P.pendingDays - (w.tick - p.tick)),
      secLeft: Math.max(0, Math.ceil(this.pace.pendingMinSec - this.pendingSec)),
      secTotal: this.pace.pendingMinSec,
      kind: card.kind,
    };
  }

  private commsRow(e: StoryState['log'][number]): StoryView['comms'][number] {
    const w = this.world;
    const row: StoryView['comms'][number] = { tick: e.tick, date: dateOf(e.tick), card: e.card, title: '', choice: null, auto: !!e.auto };
    if (e.card.startsWith('wh:')) {
      const [, f, band] = e.card.split(':') as [string, FactionId, 'warm' | 'neutral' | 'cold'];
      row.title = FACTION_LABELS[f]?.short ?? f;
      row.whisper = fillTokens(w, this.idx.whispers[f]?.[band] ?? '');
      return row;
    }
    const card = this.cardFor(e.card);
    if (!card) return row;
    row.title = fillTokens(w, card.title);
    if (card.kind === 'whisper') {
      row.whisper = fillTokens(w, card.body);
      return row;
    }
    if (e.choice !== null && card.choices[e.choice]) row.choice = fillTokens(w, card.choices[e.choice].label);
    return row;
  }

  private logRow(n: number): StoryView['logs'][number] {
    const w = this.world;
    const owned = w.story.logs.includes(n);
    const card = this.idx.logCards.get(n);
    let source = `Chapter ${CHAPTER_NUMERALS[n] ?? n}`;
    if (n > 6) {
      const star = this.idx.starCards.get(n);
      const f = star ? cardFaction(w, star) : null;
      source = f ? `${short(f)} ★` : '★';
    }
    const row: StoryView['logs'][number] = {
      n,
      owned,
      source,
      title: card ? fillTokens(w, card.title) : `SILT LOG ${String(n).padStart(2, '0')}`,
    };
    if (owned && card) row.body = fillTokens(w, card.body);
    return row;
  }

  /** Tick a log card id would carry (for tests and tools). */
  static logCardId(n: number): string {
    return logId(n);
  }
}

/** Silt Log number from a card id (`log.07` → 7). Re-exported for UI convenience. */
export { logNumber };

# Story pacing and clarity

The owner's playtest: story cards came too quickly (about 40 an hour at speed 1)
and did not explain what was going on. This pass adds a **story pace** setting,
turns most cards into **messages that wait** instead of interruptions, and adds
plain-language **clarity surfaces**. Sim speed, growth and the economy are
unchanged; only the story's clocks and delivery changed.

## Story pace (Settings → Story pace)

`Settings.storyPace: 'relaxed' | 'normal' | 'brisk'`, default **relaxed**. Older
stored settings without it (or with an unknown value) read as relaxed. A change
applies at once: the director reads the pace live (`STORY_PACE` in
`src/game/config.ts`) and the view is rebuilt.

Every clock is **unpaused real seconds**, kept in `world.story` and saved, so
higher sim speeds never compress the story in real time and a reload neither
resets nor skips a gap.

| Knob (`PaceTuning`) | Relaxed | Normal | Brisk | What it does |
|---|---|---|---|---|
| `chapterMinSec` | 1,440 (24 min) | 840 (14 min) | 600 (10 min) | Chapter floor: unpaused seconds between chapter completions (the boot counts as one). Ch6's first count waits for it too. |
| `quietSec` | 300 | 180 | 0 | Quiet build window after a chapter title: no faction or ⚑ cards. |
| `minActiveSecBetween` | 900 | 540 | 120 | Deck gap between faction / ⚑ deliveries. |
| `beatGapSec` | 90 | 45 | 10 | Gap between story cards, from the last card closed (direct replies skip it). |
| `maxChain` | 1 | 1 | 2 | Cards in a row after a close. 1 = no chains, except direct replies. |
| `pendingMinSec` | 300 | 180 | 60 | Unpaused seconds before a COMMS card takes its ‡ default (and 20 sim days). |
| `cardChanceMul` | 0.5 | 0.6 | 1 | Multiplier on the random draw's 0.35 chance. |

Pace-independent: urgent system cards (bailout, the Clip) need only 120 s since
the last deck card (`STORY_PACING.systemGapSec`) and may come inside the quiet
window and while a story message waits unread (a message may wait for ever; the
bailout can't). Faction, ⚑ and other deck cards still wait for the message. Goal waivers start once a chapter has run 720 d **and** its floor is met
(so no goal is waived while the chapter still has minutes to run), then one per
360 d. A seasonal card never takes a deck slot it took in the last three deck
cards (on slow paces a slot opens about every two sim years, always in the same
month). Fallbacks (720 / 1,440 d), beat time-outs (360 d) and waivers still
finish the story for a city that never grows.

### Measured (headless, speed 1 = 0.5 s a day, steady and greedy builders × 3 seeds)

Median chapter starts, unpaused / wall minutes (wall adds a reading-time model:
15 s a beat or log, 12 s a faction card), and cards per wall hour up to the first
Charter Night. "All" counts every card delivered (banners plus cards that opened
by themselves); "forced" only the ones that opened by themselves and paused.

| Pace | Ch2 | Ch3 | Ch4 | Ch5 | Ch6 | Charter Night | Cards / h (all) | Forced / h |
|---|---|---|---|---|---|---|---|---|
| Before (one pace) | 10 / 11 | 20 / 23 | 30 / 34 | 48 / 54 | 63 / 71 | 66 / 75 | 40.7–40.9 | 20.1 |
| Brisk | 10 / 12 | 20 / 23 | 30 / 34 | 52 / 58 | 67–70 / 74–77 | 71–74 / 79–82 | 37.9–38.9 | 10.3–10.8 |
| Normal | 14 / 16 | 28 / 31 | 42–45 / 46–49 | 68–71 / 73–76 | 85–88 / 91–94 | 93–96 / 100–103 | 19.8–19.9 | 6.4 |
| Relaxed | 24 / 26 | 48 / 51 | 72 / 76 | 108 / 113 | 135–138 / 141–144 | 153–156 / 160–162 | 12.0–12.4 | 3.4–3.8 |

A chapter's own beats, logs and reward are about 25 cards over the main story,
which alone is ~10 an hour on relaxed; that is why relaxed keeps the deck to one
faction card per ~15 min and its chapters at 24 min.

## Interruptions

Only these open by themselves and pause the sim:

- `ch1.boot` (the story's first card, before COMMS exists);
- the key choices: `ch1.lark`, `ch2.vote`, `ch3.pier`, `ch4.brine`, `ch5.choice`,
  and `ch6.count` (it opens Charter Night);
- Charter Night, ending cards and Log 6 after them;
- urgent system cards: `sys.bailout`, `sys.revealed` (`URGENT_SYSTEM`), **until an
  ending is chosen**. After an ending both wait in COMMS as the pending card,
  like the Charter Review, and take their ‡ default after 20 sim days and the
  pace's `pendingMinSec` (`POST_ENDING_COMMS`, `story/director.ts`; MEGACITY
  §9.4): the sandbox never opens a card over the map by itself. The bailout's
  cash and bond scale with the city's districts when it is shown
  (`bailoutScale(owned)` = 1 + 0.35 per district past the first, config.ts):
  10,000 / 15,000 / 8,000 CR with one district, 34,500 / 51,700 / 27,600 with
  eight;
- a **direct reply** to the choice just made: a card queued `+0d` by that
  choice, its Silt Log, or the chapter reward when that choice completed the
  chapter. It opens right after the card closes, on every pace.

Everything else arrives as a **message** and the game keeps running:

- **Story messages** (other beats, Silt Logs, chapter rewards) wait in
  `story.waiting`, one at a time. The incoming banner shows ("Message · Basalt",
  "Silt Log recovered") with the usual chime, the goal chip reads
  "✉ 1 message waiting" (amber), and the banner repeats gently every 150 s of
  play while it stays unread. Tap the banner, the goal chip → **Read**, or the
  COMMS row to open it. It counts as shown only when opened (its onShow runs
  then), and the chapter waits for it: no completion, no next beat, no deck
  card, no next chapter until it is read. Story messages never auto-answer.
- **COMMS cards** (faction cards, ⚑ ultimatums, non-urgent system cards such as
  the Charter Review) wait as the pending card with a countdown ring and take
  their ‡ default after 20 sim days and the pace's `pendingMinSec`.

An opened message pauses while it is on screen and has **Later** (it goes back
to waiting; a COMMS card keeps its timer). One modal at a time, as before: while
the chapter title card is on screen the story UI holds the director
(`holdTitle`), so no story card or urgent card opens under it (at most 20 s after
the chapter starts), and a card already open waits behind it unshown. On a new
game the boot card opens once the title is tapped or times out.

## After the ending (Megacity)

The story keeps a slow pulse after the ending without interrupting (MEGACITY
§3.8, §9.4, §9.5); none of it pauses the game or opens by itself:

- **Epilogue land grants.** While a district is locked and no grant is unspent,
  Game counts unpaused real seconds (`districts.epilogueSec`, saved) and grants
  one more every `pace.chapterMinSec × REGION[R].epilogueGrantMul`: 1,440 /
  840 / 600 s on Relaxed / Normal / Brisk on a 3×3 region, half that (720 /
  420 / 300 s) on a 5×5. Each arrives as one ticker line ("A land grant
  arrives: the city may annex again.") and the ✦ token: no card, banner or
  pause. Buying a district never resets the clock. Measured (Step 9, MEGACITY
  §11.6): a Relaxed 3×3 city owns all 9 districts 48 min after Charter Night
  and a 5×5 city all 25 after 216 min without spending a credit; the longest
  stretch after the ending without a new district, a district goal or a
  milestone is 24.0 min (≤ 30).
- **Epilogue cards and Charter Reviews** arrive in COMMS. A Charter Review
  alternates with other cards, and the deck slot a review gives up goes to a
  ready epilogue card when there is one.
- **`sys.bailout` and `sys.revealed`** wait in COMMS after an ending (above).



- **What's going on** (`Card.brief`, ≤ 220 chars): a labelled plain-language box
  under the card title, visually distinct from the in-voice body. The text block
  (sys, title, brief, body) scrolls with a "more below" cue; the choices and the
  footer never move, so all choices stay visible at 360 × 640 and 844 × 390.
- **Who is this?**: the speaker line on a faction's card is a button. The first
  card a faction speaks on opens it (saved in `story.met`): name, leader, tier and
  standing, what they call you, and `Faction.about`. It sits under "What's going
  on", so a first card still opens on its title and brief; the one-time hint
  legend waits for a later card. A save from before `story.met` counts every
  faction that already spoke on a card as met (no "New contact" mid-story).
- **Choice summaries**: under every choice a plain line built from its hints,
  e.g. "Basalt ++ · Nacre − · Trace +3 · −1,200 CR" (signs repeat by strength),
  plus "buildings go offline", "empties blocks", "opens Charter Night" and "leads
  to a follow-up" (a queued card the player will read). "No visible effect" only
  for a choice that changes nothing (or only sets flags). The hidden Tuning is
  never named on a choice before it shows itself. Holding a choice still shows
  its exact effects.
- **Chapter summary** (`Chapter.summary`): on the chapter title card ("What's
  happening", the card stays ~14 s or until tapped) and at the top of the goal
  drawer once the chapter has started (not while it waits for its trigger).
- **Story so far**: the goal drawer lists every finished chapter with its
  `Chapter.recap` and the key choice made ("You chose: …"), and the ending held.
- **Glossary**: the "?" in the goal drawer's header lists `GLOSSARY`
  (`src/game/story/content/glossary.ts`).
- The goal drawer also shows the waiting messages (with **Read**) and the
  current pace with a link to Settings.

## Saved state (all optional; v1 and older v2 saves load)

`story.sinceStartSec` (missing = long ago), `story.deckSec` (missing = 0: one
deck gap after loading an old save), `story.frontSec` (missing = long ago),
`story.waiting` (missing = none; dropped if its card no longer exists),
`story.met` (missing = none), `story.waiveFrom` (missing = null). Negative or
malformed clocks are clamped on load.

## Measuring

The scratch harness drives a headless game day by day at 0.5 s a day, opens
story messages 15 s after they arrive and answers half the COMMS cards, and adds
the reading-time model above. Headless tests in `tests/story/pace.test.ts`,
`pacing.test.ts` and `playthrough.test.ts` check the pace setting, the quiet
window, the gaps, which cards may open by themselves, that every pace reaches
every chapter and an ending, and save continuity.

## Time words

Story copy avoids fixed spans ("thirty days", "a year") where the pace stretches
them: the chapter floors are real seconds, so on Relaxed the time between
`ch5.install` and `ch5.choice`, or between `ch6.eve` and the count, runs to
hundreds or thousands of sim days. `ch5.install`, `ch6.eve`, and the Ch5 and Ch6
summaries say "soon", "when its count runs out" and "until the count" instead.
`bd.grant` (which names the storm-order signer) waits for a flag `ch4.brine` sets.

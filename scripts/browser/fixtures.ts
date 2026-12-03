// Saves for the browser suite (scripts/browser/run.cjs bundles this with esbuild and runs it in Node):
//   node fixtures.mjs <outDir> [repoRoot]
// Writes one file per save, each the exact text a player's localStorage would hold under SAVE_KEY:
//   mega9.json      v4 3×3, all 9 districts built (tests/megacity-fixture.ts, seed 99)
//   mega25.json     v4 5×5, all 25 districts built
//   ring3.json      v4 3×3, 3 districts built ("Lantern Reach", seed 2091)
//   partial3.json   v4 3×3, the start district built, 2 more owned and open ("Partial Bay", seed 3131)
//   mega25-env.txt  mega25 packed as a compressed envelope (saveStore.packEnvelope), as a stale mirror holds it
//   v1-city.json, v2-city.json, v3-city.json   the pinned real saves of the old builds (tests/fixtures)
// The v4 saves have Chapter I's opening card marked seen, so no story card covers the sheets under test.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packEnvelope } from '../../src/game/saveStore';
import { World } from '../../src/game/world';
import type { SaveData } from '../../src/game/types';
import { fillSlot, megacitySim, megacityWorld } from '../../tests/megacity-fixture';

const out = process.argv[2];
if (!out) throw new Error('usage: node fixtures.mjs <outDir>');
mkdirSync(out, { recursive: true });

function text(w: World): string {
  megacitySim(w); // recomputed, as a city saved in play is
  w.maxPopulation = Math.round(w.stats.population); // the fixture's 1e9 (it unlocks every tool) would read as "1000M"
  const d = w.serialize() as SaveData & { story?: { story?: { beatsShown?: string[] } } };
  const st = d.story?.story;
  if (st) st.beatsShown = [...new Set([...(st.beatsShown ?? []), 'ch1.boot'])];
  return JSON.stringify(d);
}

const mega25 = text(megacityWorld(5, 25));
writeFileSync(join(out, 'mega9.json'), text(megacityWorld(3, 9)));
writeFileSync(join(out, 'mega25.json'), mega25);
const ring = megacityWorld(3, 3, 2091);
ring.cityName = 'Lantern Reach';
writeFileSync(join(out, 'ring3.json'), text(ring));
const part = new World(3131, 'Partial Bay', undefined, 3); // its own seed: the same seed reads as the same city (§13.8 row 10)
part.funds = 1e7;
fillSlot(part, 4);
for (const s of [1, 3]) part.annex(s);
writeFileSync(join(out, 'partial3.json'), text(part));
const d25 = JSON.parse(mega25) as SaveData;
const env = await packEnvelope(mega25, d25);
if (!env) throw new Error('no CompressionStream in this Node');
writeFileSync(join(out, 'mega25-env.txt'), env);
const fx = join(process.argv[3] ?? process.cwd(), 'tests', 'fixtures');
for (const [from, to] of [
  ['v1-city.json', 'v1-city.json'],
  ['v2-city.json', 'v2-city.json'],
  ['v3-mayor-2091-y8.json', 'v3-city.json'],
])
  writeFileSync(join(out, to), readFileSync(join(fx, from), 'utf8'));
console.log(`fixtures written to ${out}`);

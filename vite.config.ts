import { defineConfig } from 'vite';

/** Test files whose assertions are wall-clock budgets (vitest `timing` project). */
const TIMING = ['tests/perf.test.ts', 'tests/life-fx.test.ts'];

// base './' keeps asset URLs relative so the build works from any sub-path
// (GitHub Pages project sites, a local file server, or a single-file artifact).
export default defineConfig({
  base: './',
  build: {
    target: 'es2020',
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 800,
  },
  test: {
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    // A time limit only catches a hung test: correctness is asserted, and speed budgets live in the 'timing'
    // project. Several tests build 5×5 regions or run sim years and take 2–4 s here, so the 5 s default
    // timed out on GitHub's slower Pages runner.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Two projects: the wall-clock budget files (MEGACITY §11.1 in Node) run after every other file, one at a time,
    // so the parallel suite's load is not measured as the game's cost; the rest run in parallel as before.
    projects: [
      { extends: true, test: { name: 'unit', include: ['tests/**/*.test.ts'], exclude: ['**/node_modules/**', '**/dist/**', ...TIMING] } },
      { extends: true, test: { name: 'timing', include: TIMING, sequence: { groupOrder: 1 }, poolOptions: { forks: { singleFork: true } } } },
    ],
  },
} as any);

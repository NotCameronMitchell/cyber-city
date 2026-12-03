// A macrotask turn for long tests. Vitest's worker reads the replies to its RPC calls (onTaskUpdate) only between
// macrotasks, and its tests run back to back on microtasks: a file or a test that keeps the event loop busy for 60 s
// fails the run with 'Timeout calling "onTaskUpdate"' even when every assertion passes. setTimeout is captured when
// this module loads, so a test that fakes the timers does not stall the turn.
const realSetTimeout: typeof setTimeout = globalThis.setTimeout;

/** Let the event loop turn once (the worker answers its RPC calls). */
export const yieldToLoop = (): Promise<void> => new Promise<void>((resolve) => void realSetTimeout(resolve, 0));

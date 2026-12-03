// Vitest setup (vite.config.ts `setupFiles`): every test starts on a fresh macrotask, so a file of long synchronous
// tests never holds its worker's event loop past vitest's 60 s RPC timeout (tests/yield.ts).
import { beforeEach } from 'vitest';
import { yieldToLoop } from './yield';

beforeEach(async () => {
  await yieldToLoop();
});

import { defineConfig } from 'vitest/config'

// Black-box suite: it talks HTTP to a spawned server and never imports backend
// code, so the same files can verify any implementation of the API.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['contract/**/*.contract.ts'],
    globalSetup: ['contract/harness/globalSetup.ts'],
    maxWorkers: 4,
    minWorkers: 1,
    hookTimeout: 90_000,
    testTimeout: 30_000,
  },
})

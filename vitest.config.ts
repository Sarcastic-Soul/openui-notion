import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // One worker: the end-to-end tests pace real requests, and the machine is shared
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
  },
});

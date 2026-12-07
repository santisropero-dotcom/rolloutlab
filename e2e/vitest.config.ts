import { defineConfig } from "vitest/config";

// Each file starts real API, web and worker processes, so files run one at a time.
export default defineConfig({
  test: {
    include: ["src/**/*.e2e.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});

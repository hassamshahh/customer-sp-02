import { defineConfig } from "vitest/config";

// The whole suite runs against a throwaway PostgreSQL started in-process (no Docker, no cloud
// project, no credentials). Pure-logic tests (src/core) need no database and ignore it.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts", "evals/**/*.test.ts"],
    globalSetup: ["tests/setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});

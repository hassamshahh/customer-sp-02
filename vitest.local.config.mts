import { defineConfig } from "vitest/config";

// The whole suite runs against a throwaway PostgreSQL started in-process (no Docker, no cloud
// project, no credentials). Pure-logic tests (src/core) need no database and ignore it.
//
// One shared database and a single-tenant schema (no workspace_id) mean DB test files must not run
// in parallel: two files truncating and seeding the same tables at once deadlock and interfere.
// fileParallelism:false runs one file at a time; the suite is small, so the cost is a few seconds.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts", "evals/**/*.test.ts"],
    globalSetup: ["tests/setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});

import { existsSync } from "node:fs";
import { defineConfig } from "@trigger.dev/sdk";

// Trigger.dev v4 project config. Each client has their own Trigger.dev project; its ref (proj_…) is
// TRIGGER_PROJECT_REF in that client's .env. Tasks live in src/jobs/tasks.ts.
if (!process.env.TRIGGER_PROJECT_REF && existsSync(".env")) process.loadEnvFile(".env");
// The CLI needs the ref; Trigger.dev also loads this file inside its build container, where
// neither .env nor the ref exists and the value is not used. So fail only outside that container.
const project = process.env.TRIGGER_PROJECT_REF?.trim() ?? "";
if (!project && existsSync("package.json") && existsSync("src/jobs/tasks.ts")) {
  throw new Error("TRIGGER_PROJECT_REF is not set (the client's Trigger.dev project ref, proj_…).");
}

export default defineConfig({
  project,
  dirs: ["./src/jobs"],
  runtime: "node-24", // matches package.json engines
  // A message run is a couple of model calls; a sync is a few store pages. Generous, but bounded.
  maxDuration: 300,
  retries: {
    enabledInDev: false,
    default: { maxAttempts: 3, minTimeoutInMs: 2_000, maxTimeoutInMs: 30_000, factor: 2 },
  },
});

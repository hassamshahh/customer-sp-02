// The entry Vercel runs: it detects src/server.ts and serves its default-exported Hono app as a
// function. Everything is built in src/webhooks/server.ts, which tests import without starting it.
// Vercel finds the entry by looking for a file that imports hono itself, so import it here.
import type { Hono } from "hono";
import { createServer } from "./webhooks/server.ts";

const app: Hono = createServer();
export default app;

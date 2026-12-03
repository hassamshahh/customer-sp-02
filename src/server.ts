// The entry Vercel runs: it detects src/server.ts and serves its default-exported Hono app as a
// function. Everything is built in src/webhooks/server.ts, which tests import without starting it.
import { createServer } from "./webhooks/server.ts";

export default createServer();

import { createRequire } from "node:module";
import { expect, it } from "vitest";

// safe-fetch imports the undici package. undici 8 replaced the global dispatcher that Node's own
// fetch uses with a compatibility wrapper that drops every header of an HTTPS response, so gzipped
// replies (Supabase sign-in, Anthropic, Meta) arrived undecoded once the knowledge importer had
// been loaded anywhere in the process. A local HTTP server does not reproduce it, hence these
// checks on the cause rather than on a request.
it("keeps undici on the major version Node bundles", () => {
  const installed = createRequire(import.meta.url)("undici/package.json") as { version: string };
  expect(installed.version.split(".")[0]).toBe(process.versions.undici!.split(".")[0]);
});

it("leaves Node's own fetch dispatcher unwrapped after safe-fetch is loaded", async () => {
  await import("./safe-fetch");
  const dispatcher = (globalThis as Record<symbol, { constructor?: { name?: string } } | undefined>)[
    Symbol.for("undici.globalDispatcher.1")
  ];
  expect(dispatcher?.constructor?.name).not.toBe("Dispatcher1Wrapper");
});

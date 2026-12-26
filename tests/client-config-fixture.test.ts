import { describe, expect, it } from "vitest";
import * as fromTests from "../client/config.ts";
import { clientConfig as fromSrc } from "./fixtures/client-config.ts";

// Tests must not depend on a client's own client/config.ts (see vitest.local.config.mts): in a
// client repo, a real business name or staff list would otherwise break assertions written for the
// engine's placeholders.
describe("the client config tests run with", () => {
  it("is the fixed test fixture, not the repo's client/config.ts", () => {
    expect((fromTests as Record<string, unknown>).TEST_FIXTURE).toBe(true);
    expect(fromTests.clientConfig).toBe(fromSrc);
    expect(fromTests.clientConfig.businessName).toBe("Example Shop");
  });
});

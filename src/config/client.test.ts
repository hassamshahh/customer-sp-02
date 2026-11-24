import { describe, expect, it } from "vitest";
import { loadClientConfig } from "./client.ts";

const base = {
  businessName: "Test Shop",
  languages: ["en"],
  timezone: "Asia/Karachi",
  staff: [{ name: "Owner", email: "owner@example.com" }],
  handoff: "alert",
  modules: ["orders"],
};

describe("loadClientConfig", () => {
  it("accepts a valid config and defaults modules to empty", () => {
    const config = loadClientConfig({ ...base, modules: undefined });
    expect(config.businessName).toBe("Test Shop");
    expect(config.modules).toEqual([]);
  });

  it("rejects a staff contact with neither whatsapp nor email", () => {
    expect(() => loadClientConfig({ ...base, staff: [{ name: "Owner" }] })).toThrow(/client config/i);
  });

  it("rejects an empty business name", () => {
    expect(() => loadClientConfig({ ...base, businessName: "  " })).toThrow();
  });

  it("rejects an unknown language", () => {
    expect(() => loadClientConfig({ ...base, languages: ["klingon"] })).toThrow();
  });

  it("requires at least one staff contact", () => {
    expect(() => loadClientConfig({ ...base, staff: [] })).toThrow();
  });
});

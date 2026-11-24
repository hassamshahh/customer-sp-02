import { describe, expect, it } from "vitest";
import { anthropicWorkspaceHeaders, effortOf, fallback } from "./client.ts";

describe("anthropicWorkspaceHeaders", () => {
  it("names the workspace when one is configured", () => {
    expect(anthropicWorkspaceHeaders("wrkspc_123")).toEqual({ "anthropic-workspace-id": "wrkspc_123" });
  });

  it("trims stray whitespace from the env file", () => {
    expect(anthropicWorkspaceHeaders("  wrkspc_123 \r")).toEqual({ "anthropic-workspace-id": "wrkspc_123" });
  });

  // A key created inside a workspace needs no header; sending an empty one would be rejected.
  it.each([undefined, "", "   "])("sends no header for %j", (value) => {
    expect(anthropicWorkspaceHeaders(value)).toEqual({});
  });
});

describe("per-model request options", () => {
  const haiku = { model: "claude-haiku-4-5", refusalFallback: false, maxOutputTokens: 4000 } as const;
  const sonnet = { model: "claude-sonnet-5-5", effort: "medium", refusalFallback: true, maxOutputTokens: 8000 } as const;

  // Haiku 4.5 rejects both fields with a 400, which would send every message to a person.
  it("sends neither effort nor the fallback to a model that rejects them", () => {
    expect(effortOf(haiku)).toEqual({});
    expect(fallback(haiku)).toEqual({});
  });

  it("sends both to a model that accepts them", () => {
    expect(effortOf(sonnet)).toEqual({ effort: "medium" });
    expect(fallback(sonnet)).toEqual({ betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
  });
});

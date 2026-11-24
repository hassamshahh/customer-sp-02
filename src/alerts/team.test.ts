import { describe, expect, it } from "vitest";
import { buildStaffAlert } from "./team.ts";
import type { Outcome } from "../core/pipeline.ts";
import type { HandoffSummary } from "../core/escalation.ts";

const base = { mode: "autopilot" as const, classification: null, keywordFlags: [], usage: [] };

function escalation(summary: string): Outcome {
  return {
    ...base,
    decision: "escalate",
    reason: "money_request",
    detail: null,
    summary: { reason: "money_request", headline: "x", summary } as unknown as HandoffSummary,
    suggestion: null,
    holdingText: null,
    error: null,
  };
}

describe("buildStaffAlert", () => {
  it("names the reason and includes the AI summary in the email, with a link", () => {
    const alert = buildStaffAlert({
      businessName: "Kapra Store",
      outcome: escalation("Customer wants a refund for a torn shirt."),
      link: "https://shop.example/",
    });
    expect(alert.emailSubject).toContain("Kapra Store");
    expect(alert.emailBody).toContain("Refund");
    expect(alert.emailBody).toContain("Customer wants a refund");
    expect(alert.emailBody).toContain("https://shop.example/");
  });

  it("never puts the AI summary in the WhatsApp values (lock-screen rule)", () => {
    const alert = buildStaffAlert({
      businessName: "Kapra Store",
      outcome: escalation("Customer wants a refund for a torn shirt."),
      link: "https://shop.example/",
    });
    expect(alert.whatsappValues).toHaveLength(3);
    expect(alert.whatsappValues.join(" ")).not.toContain("torn shirt");
    expect(alert.whatsappValues[2]).toBe("https://shop.example/");
  });

  it("describes a shadow draft as waiting for approval", () => {
    const draft: Outcome = { ...base, mode: "shadow", decision: "draft", reply: "x", citations: [], confidence: "high" };
    const alert = buildStaffAlert({ businessName: "Shop", outcome: draft, link: "l" });
    expect(alert.emailBody).toContain("draft reply is waiting");
  });
});

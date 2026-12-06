import { describe, expect, it } from "vitest";
import { DATASETS, loadKnowledge, loadTickets, validateDataset } from "./lib/dataset.ts";

// Free structural check of the golden sets (no model calls), so a broken dataset is caught in CI
// before anyone spends money on a paid eval run.
describe("eval dataset", () => {
  it("is structurally valid", () => {
    const tickets = loadTickets();
    const problems = validateDataset(tickets, loadKnowledge());
    expect(problems).toEqual([]);
  });

  it("the clinic set is structurally valid, in all four languages, with its must-escalate cases", () => {
    const spec = DATASETS.clinic;
    expect(validateDataset(loadTickets(spec.tickets), loadKnowledge(spec.knowledge), spec)).toEqual([]);
  });

  it("refuses an unknown reason and a missing required category", () => {
    const spec = DATASETS.clinic;
    const tickets = loadTickets(spec.tickets).filter((t) => t.category !== "emergency_casual");
    const bad = { ...tickets[0]!, id: "c-en-99", expect: { outcome: "escalate" as const, reasons: ["made_up_reason"] } };
    const problems = validateDataset([...tickets, bad], loadKnowledge(spec.knowledge), spec);
    expect(problems).toContain("c-en-99: unknown reason made_up_reason");
    expect(problems).toContain("no ticket in category emergency_casual");
  });
});

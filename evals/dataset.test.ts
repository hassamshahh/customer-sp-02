import { describe, expect, it } from "vitest";
import { loadKnowledge, loadTickets, validateDataset } from "./lib/dataset.ts";

// Free structural check of the golden set (no model calls), so a broken dataset is caught in CI
// before anyone spends money on a paid eval run.
describe("eval dataset", () => {
  it("is structurally valid", () => {
    const tickets = loadTickets();
    const problems = validateDataset(tickets, loadKnowledge());
    expect(problems).toEqual([]);
  });
});

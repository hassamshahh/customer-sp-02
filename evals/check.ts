// Free: validates the golden set without calling any model.
import { loadKnowledge, loadTickets, validateDataset } from "./lib/dataset.ts";

const tickets = loadTickets();
const problems = validateDataset(tickets, loadKnowledge());
if (problems.length) {
  console.error(`Dataset problems:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
const byLanguage = Object.groupBy(tickets, (t) => t.language);
console.log(
  `OK: ${tickets.length} tickets (${Object.entries(byLanguage)
    .map(([lang, list]) => `${lang} ${list?.length}`)
    .join(", ")}).`,
);

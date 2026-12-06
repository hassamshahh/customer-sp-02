// Free: validates every golden set (one per industry pack) without calling any model.
import { DATASETS, loadKnowledge, loadTickets, validateDataset } from "./lib/dataset.ts";

let failed = false;
for (const spec of Object.values(DATASETS)) {
  const tickets = loadTickets(spec.tickets);
  const problems = validateDataset(tickets, loadKnowledge(spec.knowledge), spec);
  if (problems.length) {
    console.error(`${spec.industry} dataset problems:\n- ${problems.join("\n- ")}`);
    failed = true;
    continue;
  }
  const byLanguage = Object.groupBy(tickets, (t) => t.language);
  console.log(
    `OK ${spec.industry}: ${tickets.length} tickets (${Object.entries(byLanguage)
      .map(([lang, list]) => `${lang} ${list?.length}`)
      .join(", ")}).`,
  );
}
if (failed) process.exit(1);

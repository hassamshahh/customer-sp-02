// `npm run kb:import <kind> <arg>` — import a client's policies as DRAFT articles. They are never
// served until a human approves them on the settings page (invariant 1). This calls Anthropic, so
// it spends a little money.
//
//   npm run kb:import url https://shop.example
//   npm run kb:import text ./policies.txt     (or "-" to read stdin)
//   npm run kb:import pdf  ./returns.pdf
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { getPool, closePool } from "../src/db/client.ts";
import { AnthropicKnowledgeStructurer } from "../src/integrations/anthropic/knowledge-structurer.ts";
import { importFromPdf, importFromText, importFromUrl } from "../src/knowledge/import.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const [kind, arg] = process.argv.slice(2);
  if (!kind || (kind !== "url" && kind !== "text" && kind !== "pdf")) {
    console.error("Usage: npm run kb:import <url|text|pdf> <arg>");
    process.exit(2);
  }

  const db = getPool();
  const structurer = new AnthropicKnowledgeStructurer();
  const log = (m: string) => console.log(m);

  try {
    let result;
    if (kind === "url") {
      if (!arg) throw new Error("Give a website URL.");
      result = await importFromUrl(db, structurer, arg, log);
    } else if (kind === "text") {
      const text = !arg || arg === "-" ? await readStdin() : await readFile(arg, "utf8");
      if (!text.trim()) throw new Error("No text to import.");
      result = await importFromText(db, structurer, { origin: arg && arg !== "-" ? basename(arg) : "pasted text", text });
    } else {
      if (!arg) throw new Error("Give a PDF file path.");
      const buf = await readFile(arg);
      result = await importFromPdf(db, structurer, { origin: basename(arg), pdfBase64: buf.toString("base64"), byteLength: buf.byteLength });
    }
    console.log(
      `\nCreated ${result.articlesCreated} draft article(s)` +
        (result.pagesImported ? ` from ${result.pagesImported} page(s)` : "") +
        `. Tokens: ${result.usage.inputTokens} in / ${result.usage.outputTokens} out.`,
    );
    console.log("Review and approve them on the settings page before customers are answered from them.");
  } finally {
    await closePool();
  }
}

main().catch(async (error) => {
  console.error(`\nImport failed: ${error instanceof Error ? error.message : String(error)}`);
  await closePool();
  process.exit(1);
});

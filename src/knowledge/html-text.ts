import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

const BLOCK_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "UL", "OL", "TABLE", "TR", "BLOCKQUOTE",
  "DL", "DT", "DD", "DETAILS", "SUMMARY", "BR", "HR",
]);
const DROP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "FORM", "BUTTON"]);
const CHROME_TAGS = new Set(["NAV", "FOOTER", "ASIDE"]);

type DomNode = { nodeType: number; nodeName: string; textContent: string | null; childNodes: ArrayLike<DomNode> };

// Converts HTML to plain text but keeps headings (as ##) and list items (as -), which is the
// structure the model needs to split a page into articles.
function toStructuredText(root: DomNode, dropChrome: boolean): string {
  const out: string[] = [];
  const walk = (node: DomNode) => {
    if (node.nodeType === 3) {
      out.push((node.textContent ?? "").replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.nodeName.toUpperCase();
    if (DROP_TAGS.has(tag) || (dropChrome && CHROME_TAGS.has(tag))) return;

    if (/^H[1-6]$/.test(tag)) {
      out.push(`\n\n## ${(node.textContent ?? "").replace(/\s+/g, " ").trim()}\n\n`);
      return;
    }
    if (tag === "LI") out.push("\n- ");
    else if (tag === "TD" || tag === "TH") out.push(" | ");
    else if (BLOCK_TAGS.has(tag)) out.push("\n");

    Array.from(node.childNodes).forEach(walk);
    if (BLOCK_TAGS.has(tag)) out.push("\n");
  };
  walk(root);
  return out
    .join("")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function htmlToText(html: string, url: string, maxChars: number): { title: string; text: string } {
  const { document } = parseHTML(html);
  const pageTitle = document.querySelector("title")?.textContent?.trim() ?? "";

  // Readability finds the main content; FAQ pages built from accordions sometimes defeat it, so
  // fall back to the whole body minus navigation when it returns too little.
  let text = "";
  try {
    const article = new Readability(parseHTML(html).document as unknown as Document).parse();
    if (article?.content) {
      const { document: contentDoc } = parseHTML(`<html><body>${article.content}</body></html>`);
      text = toStructuredText(contentDoc.body as unknown as DomNode, false);
    }
  } catch {
    text = "";
  }
  if (text.length < 300 && document.body) {
    text = toStructuredText(document.body as unknown as DomNode, true);
  }

  return { title: pageTitle || url, text: text.slice(0, maxChars) };
}

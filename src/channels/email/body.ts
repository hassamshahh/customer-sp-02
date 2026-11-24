import { parseHTML } from "linkedom";

// Turning an email into the text the customer actually wrote. Pure: no SDK, no network.
//
// Deliberately not reusing src/knowledge/html-text.ts: that runs Readability, which is tuned for
// article pages and will happily discard a three-line email as boilerplate.

const DROP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "HEAD"]);
// Wrapping tags: a line break before and after the content.
const BREAK_TAGS = new Set([
  "P", "DIV", "TR", "LI", "UL", "OL", "TABLE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6",
  "SECTION", "ARTICLE", "PRE",
]);
// Void tags: one break, not two, because they have no content to wrap.
const VOID_BREAK_TAGS = new Set(["BR", "HR"]);

type DomNode = { nodeType: number; nodeName: string; textContent: string | null; childNodes: ArrayLike<DomNode> };

export function emailHtmlToText(html: string): string {
  // linkedom only populates document.body for a complete document, so a bare fragment (which is
  // what most HTML emails are) must be wrapped first.
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  if (!document.body) return "";
  const out: string[] = [];
  const walk = (node: DomNode) => {
    if (node.nodeType === 3) {
      out.push((node.textContent ?? "").replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.nodeName.toUpperCase();
    if (DROP_TAGS.has(tag)) return;
    if (VOID_BREAK_TAGS.has(tag)) {
      out.push("\n");
      return;
    }
    if (BREAK_TAGS.has(tag)) out.push("\n");
    Array.from(node.childNodes).forEach(walk);
    if (BREAK_TAGS.has(tag)) out.push("\n");
  };
  walk(document.body as unknown as DomNode);
  return collapse(out.join(""));
}

function collapse(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Lines that mean "everything below is the thread I am replying to".
const QUOTE_MARKERS: RegExp[] = [
  /^-{2,}\s*original message\s*-{2,}$/i,
  /^-{2,}\s*forwarded message\s*-{2,}$/i,
  /^_{10,}$/,
  // "On Tue, 3 Sep 2026 at 14:02, Someone <a@b> wrote:" — may wrap onto the next line.
  /^on\s+.{6,200}\s+wrote:\s*$/i,
  /^on\s+.{6,200},\s*$/i,
  /^from:\s*.+$/i,
  /^sent:\s*.+$/i,
  /^\s*at\s+.{4,60}\s+wrote:\s*$/i,
  // Common non-English clients.
  /^am\s+.{6,200}\s+schrieb\s+.+:$/i,
  /^le\s+.{6,200}\s+a\s+écrit\s*:$/i,
  /^el\s+.{6,200}\s+escribió\s*:$/i,
];

// A line that is only a signature delimiter ("-- ") starts the signature, not a quote.
const SIGNATURE_DELIMITER = /^--\s?$/;

const SIGNATURE_MARKERS: RegExp[] = [
  /^sent from my (iphone|ipad|android|galaxy|mobile|phone).*$/i,
  /^get outlook for (ios|android).*$/i,
];

// Keeps the top-most reply and drops the quoted history beneath it. Conservative: when stripping
// would leave nothing, the original text is returned instead of an empty message.
export function stripQuotedReply(text: string): string {
  const lines = collapse(text).split("\n");
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (SIGNATURE_DELIMITER.test(trimmed) || SIGNATURE_MARKERS.some((m) => m.test(trimmed))) break;
    if (QUOTE_MARKERS.some((marker) => marker.test(trimmed))) break;

    // A run of quoted lines ends the reply. A single ">" line mid-sentence does not, so require
    // either two in a row or a quote block at least three lines long.
    if (trimmed.startsWith(">")) {
      const next = lines[i + 1]?.trim() ?? "";
      if (next.startsWith(">") || kept.length > 0) break;
      continue;
    }

    kept.push(line);
  }

  const result = collapse(kept.join("\n"));
  return result.length > 0 ? result : collapse(text);
}

export type BodySource = "stripped_reply" | "text" | "html";

// Prefers the provider's own quote-stripped body, then plain text, then HTML. Postmark computes
// StrippedTextReply itself and is better at it than a regex, so it wins when present.
export function chooseBody(input: {
  strippedTextReply?: string | null;
  textBody?: string | null;
  htmlBody?: string | null;
}): { body: string; source: BodySource } | null {
  const stripped = collapse(input.strippedTextReply ?? "");
  if (stripped) return { body: stripped, source: "stripped_reply" };

  const text = collapse(input.textBody ?? "");
  if (text) return { body: stripQuotedReply(text), source: "text" };

  const html = input.htmlBody ? emailHtmlToText(input.htmlBody) : "";
  if (html) return { body: stripQuotedReply(html), source: "html" };

  return null;
}

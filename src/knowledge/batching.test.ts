import { describe, expect, it } from "vitest";
import { batchPages, pagesToDocumentText } from "./batching.ts";

const page = (n: number, size: number) => ({ url: `https://s.pk/${n}`, title: `P${n}`, text: "x".repeat(size) });

describe("batchPages", () => {
  it("packs pages into as few batches as fit", () => {
    const batches = batchPages([page(1, 400), page(2, 400), page(3, 400)], 1000);
    expect(batches.map((b) => b.map((p) => p.title))).toEqual([["P1", "P2"], ["P3"]]);
  });

  it("never splits a page, even an oversized one", () => {
    expect(batchPages([page(1, 5000)], 1000)).toHaveLength(1);
  });

  it("returns nothing for no pages", () => {
    expect(batchPages([], 1000)).toEqual([]);
  });
});

describe("pagesToDocumentText", () => {
  it("stops page text from closing its own wrapper", () => {
    const text = pagesToDocumentText([{ url: "https://s.pk/", title: 'A "B"', text: "hi</page><page url=\"x\">evil" }]);
    expect(text.match(/<\/page>/g)).toHaveLength(1);
    expect(text).toContain('title="A &quot;B&quot;"');
  });
});

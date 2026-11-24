import { describe, expect, it } from "vitest";
import { sectionsToMarkdown, toArticleRecords, validateArticleEdit } from "./articles.ts";

describe("sectionsToMarkdown", () => {
  it("renders sections as ## headings and drops empty ones", () => {
    expect(
      sectionsToMarkdown({
        title: "Returns",
        sections: [
          { heading: "Window", body: " 30 days. " },
          { heading: "Empty", body: "  " },
          { heading: "", body: "Contact us first." },
        ],
      }),
    ).toBe("## Window\n\n30 days.\n\nContact us first.");
  });
});

describe("toArticleRecords", () => {
  it("drops articles with no title or no content", () => {
    expect(
      toArticleRecords([
        { title: " ", sections: [{ heading: "a", body: "b" }] },
        { title: "Empty", sections: [] },
        { title: " Shipping ", sections: [{ heading: "Time", body: "3 days" }] },
      ]),
    ).toEqual([{ title: "Shipping", body: "## Time\n\n3 days" }]);
  });

  it("trims oversized output to the column limits", () => {
    const [record] = toArticleRecords([{ title: "t".repeat(500), sections: [{ heading: "", body: "b".repeat(30_000) }] }]);
    expect(record!.title).toHaveLength(200);
    expect(record!.body).toHaveLength(20_000);
  });
});

describe("validateArticleEdit", () => {
  it("accepts and trims a valid edit", () => {
    expect(validateArticleEdit(" Returns ", " body ")).toEqual({ title: "Returns", body: "body" });
  });

  it.each([
    ["", "body"],
    ["title", "  "],
    ["t".repeat(201), "body"],
    ["title", "b".repeat(20_001)],
  ])("rejects title=%j", (title, body) => {
    expect(validateArticleEdit(title, body)).toHaveProperty("error");
  });
});

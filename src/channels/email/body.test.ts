import { describe, expect, it } from "vitest";
import { chooseBody, emailHtmlToText, stripQuotedReply } from "./body.ts";

describe("emailHtmlToText", () => {
  it("keeps the text and drops the markup", () => {
    expect(emailHtmlToText("<p>Hello</p><p>World</p>")).toBe("Hello\n\nWorld");
  });

  it("drops scripts and styles", () => {
    expect(emailHtmlToText("<style>p{color:red}</style><p>Hi</p><script>alert(1)</script>")).toBe("Hi");
  });

  it("turns <br> into line breaks", () => {
    expect(emailHtmlToText("Line one<br>Line two")).toBe("Line one\nLine two");
  });

  it("collapses non-breaking spaces and runs of whitespace", () => {
    expect(emailHtmlToText("<p>a&nbsp;&nbsp;&nbsp;b</p>")).toBe("a b");
  });

  it("does not discard a short email the way an article extractor would", () => {
    // Readability treats three words as boilerplate; this must not.
    expect(emailHtmlToText("<div>Where is my order?</div>")).toBe("Where is my order?");
  });
});

describe("stripQuotedReply", () => {
  it("keeps the reply and drops an Outlook-style quoted block", () => {
    const text = [
      "That works, thank you.",
      "",
      "-----Original Message-----",
      "From: Support <support@shop.com>",
      "Our returns window is 30 days.",
    ].join("\n");
    expect(stripQuotedReply(text)).toBe("That works, thank you.");
  });

  it("drops a Gmail-style attribution line and everything after", () => {
    const text = ["Yes please.", "", "On Tue, 3 Sep 2026 at 14:02, Support <a@b.com> wrote:", "> Do you want a refund?"].join("\n");
    expect(stripQuotedReply(text)).toBe("Yes please.");
  });

  it("drops a signature after the standard delimiter", () => {
    expect(stripQuotedReply("Thanks!\n\n-- \nJane Doe\nCEO")).toBe("Thanks!");
  });

  it("drops a mobile signature", () => {
    expect(stripQuotedReply("Where is it?\n\nSent from my iPhone")).toBe("Where is it?");
  });

  it("drops a long quote block", () => {
    expect(stripQuotedReply("New question.\n> old line\n> another old line")).toBe("New question.");
  });

  // Stripping too much is worse than stripping too little: an empty message tells a human nothing.
  it("returns the original when stripping would leave nothing", () => {
    expect(stripQuotedReply("> Only quoted text here\n> and more")).toBe("> Only quoted text here\n> and more");
  });

  it("leaves a plain message untouched", () => {
    expect(stripQuotedReply("Hello, is the blue kurta in stock?")).toBe("Hello, is the blue kurta in stock?");
  });

  it("handles CRLF line endings", () => {
    expect(stripQuotedReply("Hi there\r\n\r\n-- \r\nSig")).toBe("Hi there");
  });

  it("keeps non-Latin text intact", () => {
    expect(stripQuotedReply("میرا آرڈر کہاں ہے؟\n\n-- \nAli")).toBe("میرا آرڈر کہاں ہے؟");
  });
});

describe("chooseBody", () => {
  it("prefers the provider's stripped reply", () => {
    expect(
      chooseBody({ strippedTextReply: "Just this", textBody: "Just this\n> quoted", htmlBody: "<p>x</p>" }),
    ).toEqual({ body: "Just this", source: "stripped_reply" });
  });

  it("falls back to plain text and strips it itself", () => {
    expect(chooseBody({ strippedTextReply: "  ", textBody: "Reply\n\n-- \nSig" })).toEqual({
      body: "Reply",
      source: "text",
    });
  });

  it("falls back to HTML last", () => {
    expect(chooseBody({ textBody: "", htmlBody: "<p>From html</p>" })).toEqual({
      body: "From html",
      source: "html",
    });
  });

  it("returns null when there is no body at all", () => {
    expect(chooseBody({})).toBeNull();
    expect(chooseBody({ strippedTextReply: "", textBody: "   ", htmlBody: "" })).toBeNull();
  });
});

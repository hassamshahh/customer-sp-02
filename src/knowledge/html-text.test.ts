import { describe, expect, it } from "vitest";
import { htmlToText } from "./html-text.ts";

describe("htmlToText", () => {
  it("keeps headings and list items, drops scripts and navigation", () => {
    const html = `<html><head><title>Returns | Shop</title><script>track()</script></head><body>
      <nav><a href="/">Home</a><a href="/cart">Cart</a></nav>
      <h2>Return window</h2>
      <p>You can return items within <b>30 days</b>.</p>
      <ul><li>Unworn</li><li>With tags</li></ul>
      <footer>© Shop</footer>
    </body></html>`;
    const { title, text } = htmlToText(html, "https://s.pk/returns", 10_000);
    expect(title).toBe("Returns | Shop");
    expect(text).toContain("## Return window");
    expect(text).toContain("You can return items within 30 days.");
    expect(text).toContain("- Unworn");
    expect(text).not.toContain("track()");
    expect(text).not.toContain("Cart");
  });

  it("keeps non-Latin text intact", () => {
    const { text } = htmlToText("<html><body><h1>واپسی کی پالیسی</h1><p>آپ 7 دن میں واپس کر سکتے ہیں۔</p></body></html>", "https://s.pk", 10_000);
    expect(text).toContain("واپسی کی پالیسی");
    expect(text).toContain("7 دن");
  });

  it("caps the output length", () => {
    const { text } = htmlToText(`<html><body><p>${"a ".repeat(5000)}</p></body></html>`, "https://s.pk", 100);
    expect(text.length).toBeLessThanOrEqual(100);
  });

  it("falls back to the URL when there is no title", () => {
    expect(htmlToText("<html><body><p>x</p></body></html>", "https://s.pk/x", 100).title).toBe("https://s.pk/x");
  });
});

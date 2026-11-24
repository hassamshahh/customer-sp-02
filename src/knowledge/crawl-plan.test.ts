import { describe, expect, it } from "vitest";
import { choosePages, extractLinks, extractSitemapUrls, normalizeSiteUrl, pageKey, scorePath } from "./crawl-plan.ts";

const u = (s: string) => new URL(s);
const allowAll = () => true;

describe("normalizeSiteUrl", () => {
  it("adds https to a bare domain", () => {
    expect(normalizeSiteUrl("  shop.example.com ")?.href).toBe("https://shop.example.com/");
  });

  it.each(["", "not a url", "ftp://shop.example.com", "https://user:pw@shop.example.com", "localhost"])(
    "rejects %j",
    (input) => {
      expect(normalizeSiteUrl(input)).toBeNull();
    },
  );
});

describe("scorePath", () => {
  it("ranks policy pages above generic ones", () => {
    expect(scorePath(u("https://s.pk/pages/shipping-policy"))).toBeGreaterThan(scorePath(u("https://s.pk/pages/lookbook")));
    expect(scorePath(u("https://s.pk/policies/refund-policy"))).toBeGreaterThan(0);
  });

  it("skips products, carts and assets", () => {
    for (const path of ["/products/shoe", "/cart", "/collections/sale/", "/logo.png", "/blogs/news/returns-tips"]) {
      expect(scorePath(u(`https://s.pk${path}`))).toBe(-1);
    }
  });
});

describe("choosePages", () => {
  const start = u("https://www.s.pk/");

  it("keeps the start page and adds the best same-site pages up to the cap", () => {
    const pages = choosePages(
      start,
      [
        u("https://s.pk/pages/faq"),
        u("https://www.s.pk/pages/returns"),
        u("https://other.com/pages/faq"),
        u("https://www.s.pk/pages/lookbook"),
        u("https://www.s.pk/products/shoe"),
      ],
      3,
      allowAll,
    );
    expect(pages.map((p) => p.href)).toEqual([
      "https://www.s.pk/",
      "https://s.pk/pages/faq",
      "https://www.s.pk/pages/returns",
    ]);
  });

  it("de-duplicates trailing slashes, queries and case", () => {
    const pages = choosePages(start, [u("https://www.s.pk/FAQ/"), u("https://www.s.pk/faq?utm=1"), u("https://www.s.pk/faq")], 10, allowAll);
    expect(pages).toHaveLength(2);
  });

  it("respects the robots check", () => {
    const pages = choosePages(start, [u("https://www.s.pk/pages/faq")], 10, (url) => !url.pathname.includes("faq"));
    expect(pages.map((p) => p.href)).toEqual(["https://www.s.pk/"]);
  });
});

describe("link extraction", () => {
  it("resolves relative links and ignores mailto/tel/anchors", () => {
    const html = `<a href="/pages/faq">FAQ</a><a href='returns'>R</a><a href="mailto:a@b.c">m</a><a href="#top">t</a>`;
    expect(extractLinks(html, u("https://s.pk/pages/")).map((l) => l.href)).toEqual([
      "https://s.pk/pages/faq",
      "https://s.pk/pages/returns",
    ]);
  });

  it("reads sitemap locations", () => {
    expect(extractSitemapUrls("<urlset><url><loc> https://s.pk/a </loc></url><url><loc>https://s.pk/b</loc></url></urlset>")).toEqual([
      "https://s.pk/a",
      "https://s.pk/b",
    ]);
  });

  it("builds a stable page key", () => {
    expect(pageKey(u("https://WWW.S.pk/Pages/FAQ/"))).toBe("s.pk/pages/faq");
  });
});

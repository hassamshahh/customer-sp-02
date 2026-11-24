import { describe, expect, it } from "vitest";
import { PermanentImportError } from "../core/types.ts";
import { fetchPageText, planCrawl } from "./crawl.ts";
import { BlockedUrlError, type Fetcher } from "./safe-fetch.ts";

type FakePage = { status?: number; contentType?: string; body: string; redirectTo?: string };

function fakeFetcher(pages: Record<string, FakePage>): Fetcher {
  return async (url) => {
    const page = pages[url.href];
    if (!page) return { url, status: 404, contentType: "text/html", body: "" };
    const finalUrl = page.redirectTo ? new URL(page.redirectTo) : url;
    return { url: finalUrl, status: page.status ?? 200, contentType: page.contentType ?? "text/html", body: page.body };
  };
}

const home = `<html><head><title>Shop</title></head><body>
  <a href="/pages/faq">FAQ</a><a href="/products/shoe">Shoe</a><a href="/pages/lookbook">Look</a>
</body></html>`;

describe("planCrawl", () => {
  it("combines homepage links and the sitemap, keeping policy pages", async () => {
    const plan = await planCrawl(
      "shop.example.com",
      fakeFetcher({
        "https://shop.example.com/": { body: home },
        "https://shop.example.com/robots.txt": {
          contentType: "text/plain",
          body: "User-agent: *\nDisallow: /pages/private\nSitemap: https://shop.example.com/sitemap.xml",
        },
        "https://shop.example.com/sitemap.xml": {
          contentType: "application/xml",
          body: "<sitemapindex><sitemap><loc>https://shop.example.com/sitemap_pages.xml</loc></sitemap></sitemapindex>",
        },
        "https://shop.example.com/sitemap_pages.xml": {
          contentType: "application/xml",
          body: "<urlset><url><loc>https://shop.example.com/policies/refund-policy</loc></url><url><loc>https://shop.example.com/pages/private-faq</loc></url></urlset>",
        },
      }),
    );
    expect(plan.site).toBe("https://shop.example.com");
    expect(plan.pages).toEqual([
      "https://shop.example.com/",
      "https://shop.example.com/policies/refund-policy",
      "https://shop.example.com/pages/faq",
    ]);
  });

  it("follows the site to its final address", async () => {
    const plan = await planCrawl(
      "http://shop.example.com",
      fakeFetcher({ "http://shop.example.com/": { body: home, redirectTo: "https://www.shop.example.com/" } }),
    );
    expect(plan.site).toBe("https://www.shop.example.com");
  });

  it("fails permanently when the site can't be opened", async () => {
    await expect(planCrawl("shop.example.com", fakeFetcher({}))).rejects.toThrow(PermanentImportError);
  });

  it("fails permanently for a non-HTML link", async () => {
    await expect(
      planCrawl("shop.example.com/menu.pdf", fakeFetcher({ "https://shop.example.com/menu.pdf": { contentType: "application/pdf", body: "%PDF" } })),
    ).rejects.toThrow(/isn't a web page/);
  });

  it("honours a robots.txt that blocks the start page", async () => {
    await expect(
      planCrawl(
        "shop.example.com",
        fakeFetcher({
          "https://shop.example.com/": { body: home },
          "https://shop.example.com/robots.txt": { contentType: "text/plain", body: "User-agent: *\nDisallow: /" },
        }),
      ),
    ).rejects.toThrow(/asks automated tools/);
  });

  it("stops if any fetch hits a blocked address", async () => {
    const fetcher: Fetcher = async () => {
      throw new BlockedUrlError("That address can't be imported.");
    };
    await expect(planCrawl("shop.example.com", fetcher)).rejects.toThrow(BlockedUrlError);
  });
});

describe("fetchPageText", () => {
  it("returns readable text for an HTML page", async () => {
    const page = await fetchPageText(
      "https://shop.example.com/pages/faq",
      fakeFetcher({
        "https://shop.example.com/pages/faq": {
          body: "<html><head><title>FAQ</title></head><body><h1>Shipping</h1><p>We ship in 3 days.</p></body></html>",
        },
      }),
    );
    expect(page).toMatchObject({ url: "https://shop.example.com/pages/faq", title: "FAQ" });
    expect(page?.text).toContain("## Shipping");
    expect(page?.text).toContain("We ship in 3 days.");
  });

  it("skips pages that fail or aren't HTML", async () => {
    const fetcher = fakeFetcher({ "https://shop.example.com/a.json": { contentType: "application/json", body: "{}" } });
    expect(await fetchPageText("https://shop.example.com/missing", fetcher)).toBeNull();
    expect(await fetchPageText("https://shop.example.com/a.json", fetcher)).toBeNull();
  });
});

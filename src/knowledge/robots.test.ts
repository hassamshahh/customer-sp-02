import { describe, expect, it } from "vitest";
import { isAllowedByRobots, parseRobots } from "./robots.ts";

const AGENT = "SupportKnowledgeImporter/1.0";
const allowed = (robots: string, path: string) => isAllowedByRobots(parseRobots(robots, AGENT), new URL(`https://s.pk${path}`));

describe("robots.txt", () => {
  it("allows everything when there are no rules", () => {
    expect(allowed("", "/pages/faq")).toBe(true);
  });

  it("applies the wildcard group", () => {
    const robots = "User-agent: *\nDisallow: /admin\nDisallow: /checkout";
    expect(allowed(robots, "/admin/settings")).toBe(false);
    expect(allowed(robots, "/pages/faq")).toBe(true);
  });

  it("lets a longer Allow override a Disallow", () => {
    const robots = "User-agent: *\nDisallow: /pages\nAllow: /pages/faq";
    expect(allowed(robots, "/pages/faq")).toBe(true);
    expect(allowed(robots, "/pages/about")).toBe(false);
  });

  it("supports * and $ patterns", () => {
    const robots = "User-agent: *\nDisallow: /*?variant=\nDisallow: /*.json$";
    expect(allowed(robots, "/products/a?variant=1")).toBe(false);
    expect(allowed(robots, "/data.json")).toBe(false);
    expect(allowed(robots, "/data.json.html")).toBe(true);
  });

  it("prefers a group naming our agent over the wildcard", () => {
    const robots = "User-agent: *\nDisallow: /\n\nUser-agent: SupportKnowledgeImporter\nDisallow: /private";
    expect(allowed(robots, "/pages/faq")).toBe(true);
    expect(allowed(robots, "/private/x")).toBe(false);
  });

  it("blocks everything under Disallow: /", () => {
    expect(allowed("User-agent: *\nDisallow: /", "/")).toBe(false);
  });

  it("collects sitemap lines", () => {
    expect(parseRobots("Sitemap: https://s.pk/sitemap.xml\nUser-agent: *", AGENT).sitemaps).toEqual(["https://s.pk/sitemap.xml"]);
  });
});

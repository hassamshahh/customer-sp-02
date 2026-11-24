// Minimal robots.txt support: the rules for `User-agent: *` (or our own agent), longest match wins.

export type RobotsRules = { allows: string[]; disallows: string[]; sitemaps: string[] };

export function parseRobots(text: string, agent: string): RobotsRules {
  const groups: { agents: string[]; allows: string[]; disallows: string[] }[] = [];
  const sitemaps: string[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const field = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], allows: [], disallows: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === "allow" && value) current.allows.push(value);
    if (field === "disallow" && value) current.disallows.push(value);
  }

  const lowerAgent = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && lowerAgent.includes(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  return {
    allows: chosen.flatMap((g) => g.allows),
    disallows: chosen.flatMap((g) => g.disallows),
    sitemaps,
  };
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = new RegExp(
    `^${body.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}${anchored ? "$" : ""}`,
  );
  return regex.test(path);
}

export function isAllowedByRobots(rules: RobotsRules, url: URL): boolean {
  const path = url.pathname + url.search;
  const longest = (patterns: string[]) =>
    Math.max(-1, ...patterns.filter((p) => matches(p, path)).map((p) => p.length));
  return longest(rules.allows) >= longest(rules.disallows);
}

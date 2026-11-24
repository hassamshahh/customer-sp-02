// The welcome menu: a numbered list the business writes, shown when a customer sends a greeting or
// a keyword ("menu"), and answered by the number they reply with. Every word is the business's own
// (or an approved article), so no model runs and nothing is spent. Pure: no I/O.

export const MENU_LIMITS = { options: 9, labelChars: 60, textChars: 1000, introChars: 500, keywords: 20, articleChars: 1500 } as const;

// A number reply only counts as a menu choice this soon after the menu was shown; later, "2" is just
// a message (maybe a quantity) and goes to the AI as usual.
export const MENU_CHOICE_WINDOW_MINUTES = 30;

export type MenuOption =
  | { label: string; action: "text"; text: string }
  | { label: string; action: "article"; articleId: string }
  | { label: string; action: "handoff" };

export type MenuSettings = { enabled: boolean; keywords: string[]; intro: string; options: MenuOption[] };

export const DEFAULT_MENU_KEYWORDS = ["menu", "hi", "hello", "salam", "assalam o alaikum", "aoa", "start"];

// Lower-case, no punctuation or emoji, single spaces: "Assalam-o-Alaikum!!" and "assalam o alaikum"
// are the same greeting.
export function normaliseKeyword(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function isMenuTrigger(message: string, keywords: string[]): boolean {
  const said = normaliseKeyword(message);
  return Boolean(said) && keywords.some((k) => normaliseKeyword(k) === said);
}

// "2", " 2. ", "2)", and the same in Urdu (۲) or Arabic (٢) digits. Anything longer is not a choice.
export function parseChoice(message: string): number | null {
  const ascii = message
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  const m = /^(\d{1,2})\s*[.)\-:]?$/.exec(ascii);
  return m ? Number(m[1]) : null;
}

export function renderMenu(intro: string, options: MenuOption[]): string {
  return [intro.trim(), "", ...options.map((o, i) => `${i + 1}. ${o.label.trim()}`)].join("\n");
}

export type MenuStep =
  | { kind: "show"; text: string }
  | { kind: "choice"; option: MenuOption; number: number }
  | null;

// What the menu does with an incoming message, if anything.
export function menuStep(input: { settings: MenuSettings | null; message: string; menuShownAt: string | null; now: Date }): MenuStep {
  const s = input.settings;
  if (!s?.enabled || !s.options.length) return null;
  if (isMenuTrigger(input.message, s.keywords)) return { kind: "show", text: renderMenu(s.intro, s.options) };
  const n = parseChoice(input.message);
  if (n === null || !input.menuShownAt) return null;
  const minutes = (input.now.getTime() - new Date(input.menuShownAt).getTime()) / 60_000;
  if (minutes < 0 || minutes > MENU_CHOICE_WINDOW_MINUTES) return null;
  const option = s.options[n - 1];
  return option ? { kind: "choice", option, number: n } : null;
}

// What an article option sends: its title and text, cut on a word boundary if long.
export function articleReply(title: string, body: string): string {
  const text = `${title.trim()}\n\n${body.trim()}`;
  if (text.length <= MENU_LIMITS.articleChars) return text;
  const cut = text.slice(0, MENU_LIMITS.articleChars - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > MENU_LIMITS.articleChars * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// Checks what an owner saved, so the menu can never be half-broken in front of a customer.
export function validateMenu(m: MenuSettings, approvedArticleIds: Set<string>): string | null {
  if (!m.intro.trim() || m.intro.length > MENU_LIMITS.introChars) return `The greeting must be 1 to ${MENU_LIMITS.introChars} characters.`;
  if (m.options.length > MENU_LIMITS.options) return `At most ${MENU_LIMITS.options} options.`;
  if (m.enabled && !m.options.length) return "Add at least one option before switching the menu on.";
  if (m.keywords.length > MENU_LIMITS.keywords) return `At most ${MENU_LIMITS.keywords} words that open the menu.`;
  if (m.enabled && !m.keywords.some((k) => normaliseKeyword(k))) return "Add at least one word that opens the menu, such as menu.";
  for (const [i, o] of m.options.entries()) {
    const n = i + 1;
    if (!o.label.trim() || o.label.length > MENU_LIMITS.labelChars) return `Option ${n}: the label must be 1 to ${MENU_LIMITS.labelChars} characters.`;
    if (o.action === "text" && (!o.text.trim() || o.text.length > MENU_LIMITS.textChars)) {
      return `Option ${n}: the reply must be 1 to ${MENU_LIMITS.textChars} characters.`;
    }
    if (o.action === "article" && !approvedArticleIds.has(o.articleId)) return `Option ${n}: choose an approved article.`;
  }
  return null;
}

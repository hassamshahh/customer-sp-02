import { describe, expect, it } from "vitest";
import { ADMIN, POLICY, articleCard, homeView, hoursText, modulesModal } from "./views.ts";
import { parseContacts } from "../outreach/contacts-file.ts";

const home = (isAdmin: boolean) =>
  JSON.stringify(
    homeView({
      businessName: "Zari",
      isAdmin,
      mode: "shadow",
      hours: null,
      modules: [{ name: "cod", on: true }],
      menu: null,
      cod: { reminderHours: 6, giveUpHours: 24, gateways: ["cod"], activeFrom: null },
      carts: null,
      broadcasts: true,
      status: [{ label: "WhatsApp", state: "failing", detail: "token <expired>" }],
    }),
  );

describe("control panel views", () => {
  it("App Home shows controls to admins only, and escapes details", () => {
    expect(home(true)).toContain(ADMIN.editCod);
    expect(home(true)).toContain(ADMIN.newBroadcast);
    expect(home(false)).not.toContain(ADMIN.editCod);
    expect(home(false)).not.toContain(ADMIN.newBroadcast);
    expect(home(true)).toContain("token &lt;expired&gt;");
  });

  it("policy cards offer the buttons for their status", () => {
    const card = (status: "draft" | "approved" | "archived") =>
      JSON.stringify(articleCard({ id: "a1", title: "Returns", body: "7 days", status, source_url: null }).blocks);
    expect(card("draft")).toContain(POLICY.approve);
    expect(card("draft")).toContain(POLICY.reject);
    expect(card("approved")).toContain(POLICY.unapprove);
    expect(card("approved")).not.toContain(POLICY.approve);
    expect(card("archived")).toContain(POLICY.restore);
  });

  it("describes business hours", () => {
    expect(hoursText(null)).toContain("Always open");
    expect(hoursText({ timezone: "Asia/Karachi", days: [2, 1], open: "09:00", close: "18:00" })).toBe("Mon, Tue, 09:00–18:00 (Asia/Karachi)");
  });

  it("omits initial options when nothing is switched on (Slack refuses an empty list)", () => {
    expect(JSON.stringify(modulesModal(["cod"], []))).not.toContain("initial_options");
  });

  it("reads a contacts file", () => {
    expect(parseContacts("phone,name\n923001110001,Asad\r\n\n923001110002")).toEqual([
      { phone: "923001110001", name: "Asad" },
      { phone: "923001110002", name: null },
    ]);
  });
});

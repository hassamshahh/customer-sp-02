import { describe, expect, it } from "vitest";
import { PermanentSendError, TransientSendError } from "../types.ts";
import { capBody, classifyGraphError, graphUrl, isWithinServiceWindow, normalisePhone } from "./outbound.ts";

describe("capBody", () => {
  it("leaves a normal reply alone", () => {
    expect(capBody("Short reply")).toBe("Short reply");
  });

  it("caps at WhatsApp's limit", () => {
    expect(capBody("x".repeat(5000)).length).toBeLessThanOrEqual(4096);
  });

  it("cuts on a word boundary when there is one", () => {
    const body = `${"word ".repeat(20)}tail`;
    const capped = capBody(body, 50);
    expect(capped.endsWith("…")).toBe(true);
    expect(capped).not.toMatch(/wor…$/);
  });

  it("still caps text with no spaces", () => {
    expect(capBody("x".repeat(100), 20)).toHaveLength(20);
  });

  it("does not add an ellipsis at exactly the limit", () => {
    expect(capBody("12345", 5)).toBe("12345");
  });
});

describe("normalisePhone", () => {
  it.each([
    ["+92 300 1234567", "923001234567"],
    ["92-300-1234567", "923001234567"],
    ["(92) 300 1234567", "923001234567"],
    ["923001234567", "923001234567"],
  ])("turns %j into %j", (input, expected) => {
    expect(normalisePhone(input)).toBe(expected);
  });

  it("returns an empty string when there are no digits", () => {
    expect(normalisePhone("not a number")).toBe("");
  });
});

describe("graphUrl", () => {
  it("builds the messages endpoint for a phone number id", () => {
    expect(graphUrl("123456", "v23.0")).toBe("https://graph.facebook.com/v23.0/123456/messages");
  });

  it("escapes the phone number id", () => {
    expect(graphUrl("a/b", "v23.0")).toBe("https://graph.facebook.com/v23.0/a%2Fb/messages");
  });
});

describe("classifyGraphError", () => {
  const classify = (status: number, code?: number) => {
    try {
      classifyGraphError(status, code === undefined ? undefined : { code, message: "test" });
    } catch (error) {
      return error as Error;
    }
    throw new Error("classifyGraphError must always throw");
  };

  // The 24-hour service window is the one every WhatsApp integration hits. Retrying never helps.
  it("treats the closed service window as permanent", () => {
    const error = classify(400, 131047);
    expect(error).toBeInstanceOf(PermanentSendError);
    expect((error as PermanentSendError).code).toBe("outside_service_window");
  });

  it.each([
    [131026, "undeliverable"],
    [133010, "number_not_registered"],
    [190, "credentials"],
  ])("treats code %i as permanent", (code, expected) => {
    const error = classify(400, code);
    expect(error).toBeInstanceOf(PermanentSendError);
    expect((error as PermanentSendError).code).toBe(expected);
  });

  it.each([4, 80007, 130429, 131000])("treats rate limit / outage code %i as transient", (code) => {
    expect(classify(400, code)).toBeInstanceOf(TransientSendError);
  });

  it("treats a bad token as permanent even without a code", () => {
    expect(classify(401)).toBeInstanceOf(PermanentSendError);
  });

  it.each([429, 500, 503])("treats HTTP %i as transient", (status) => {
    expect(classify(status)).toBeInstanceOf(TransientSendError);
  });

  // An unrecognised 4xx has already been refused; retrying only delays the human handoff.
  it("treats an unknown 4xx as permanent", () => {
    expect(classify(418)).toBeInstanceOf(PermanentSendError);
  });

  it("includes the status and code in the message", () => {
    expect(classify(400, 131047).message).toContain("131047");
    expect(classify(400, 131047).message).toContain("400");
  });
});

describe("isWithinServiceWindow", () => {
  const now = new Date("2026-09-29T12:00:00Z");

  it("allows a reply minutes after the customer wrote", () => {
    expect(isWithinServiceWindow(new Date("2026-09-29T11:55:00Z"), now)).toBe(true);
  });

  it("allows a reply just inside 24 hours", () => {
    expect(isWithinServiceWindow(new Date("2026-09-28T12:00:01Z"), now)).toBe(true);
  });

  it("refuses a reply just outside 24 hours", () => {
    expect(isWithinServiceWindow(new Date("2026-09-28T11:59:00Z"), now)).toBe(false);
  });

  // No inbound message means the window never opened: WhatsApp forbids messaging first.
  it("refuses when the customer has never written", () => {
    expect(isWithinServiceWindow(null, now)).toBe(false);
  });

  it("honours a different window length", () => {
    expect(isWithinServiceWindow(new Date("2026-09-29T10:00:00Z"), now, 1)).toBe(false);
    expect(isWithinServiceWindow(new Date("2026-09-29T11:30:00Z"), now, 1)).toBe(true);
  });
});

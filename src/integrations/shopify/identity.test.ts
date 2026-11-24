import { describe, expect, it } from "vitest";
import { isVerified, matchIdentity, normaliseEmail, normalisePhoneDigits, phoneTail } from "./identity.ts";

// Invariant 4. A false positive here shows one customer another customer's order, so the tests
// lean hard on the cases that must NOT match.

describe("normaliseEmail", () => {
  it.each([
    ["Jane@Example.COM", "jane@example.com"],
    ["  jane@example.com  ", "jane@example.com"],
  ])("normalises %j", (input, expected) => {
    expect(normaliseEmail(input)).toBe(expected);
  });

  it.each(["", "   ", "jane", "jane@", "@example.com", "jane@example", null, undefined])("rejects %j", (input) => {
    expect(normaliseEmail(input)).toBeNull();
  });
});

describe("normalisePhoneDigits", () => {
  it("keeps only digits", () => {
    expect(normalisePhoneDigits("+92 (300) 123-4567")).toBe("923001234567");
  });

  it("rejects anything too short to identify a subscriber", () => {
    expect(normalisePhoneDigits("12345678")).toBeNull();
    expect(normalisePhoneDigits("")).toBeNull();
  });

  it("accepts exactly nine digits", () => {
    expect(normalisePhoneDigits("123456789")).toBe("123456789");
  });
});

describe("phoneTail", () => {
  it("takes the last nine digits, so country code and trunk prefix do not matter", () => {
    expect(phoneTail("+923001234567")).toBe("001234567");
    expect(phoneTail("03001234567")).toBe("001234567");
    expect(phoneTail("923001234567")).toBe("001234567");
  });
});

describe("matchIdentity", () => {
  const contact = { email: "jane@example.com", phone: "+92 300 1234567" };

  it("matches on email", () => {
    expect(matchIdentity("jane@example.com", contact)).toBe("email");
  });

  it("matches on email regardless of case or spacing", () => {
    expect(matchIdentity("  JANE@Example.com ", contact)).toBe("email");
  });

  it("matches on phone across formats", () => {
    expect(matchIdentity("923001234567", contact)).toBe("phone");
    expect(matchIdentity("+92-300-1234567", contact)).toBe("phone");
    expect(matchIdentity("03001234567", contact)).toBe("phone");
  });

  // Everything below must stay unverified.
  it("refuses a different email", () => {
    expect(matchIdentity("someone@example.com", contact)).toBeNull();
  });

  it("refuses an email at a lookalike domain", () => {
    expect(matchIdentity("jane@examp1e.com", contact)).toBeNull();
  });

  it("refuses a different phone number", () => {
    expect(matchIdentity("923009999999", contact)).toBeNull();
  });

  it("refuses a phone number that only shares a prefix", () => {
    expect(matchIdentity("923001234000", contact)).toBeNull();
  });

  it("refuses an email sender when the order has no email", () => {
    expect(matchIdentity("jane@example.com", { email: null, phone: "+923001234567" })).toBeNull();
  });

  it("refuses a phone sender when the order has no phone", () => {
    expect(matchIdentity("923001234567", { email: "jane@example.com", phone: null })).toBeNull();
  });

  it.each([null, undefined, "", "   "])("refuses a missing sender handle %j", (handle) => {
    expect(matchIdentity(handle, contact)).toBeNull();
  });

  // A test chat has no real handle, so nothing about a real order may be revealed through it.
  it("refuses a handle that is neither an email nor a phone number", () => {
    expect(matchIdentity("Test customer", contact)).toBeNull();
  });

  it("refuses when the order has neither contact detail", () => {
    expect(matchIdentity("jane@example.com", { email: null, phone: null })).toBeNull();
  });

  // An email sender is never compared against a phone, or vice versa.
  it("does not cross-match an email against a phone field", () => {
    expect(matchIdentity("jane@example.com", { email: null, phone: "jane@example.com" })).toBeNull();
  });
});

describe("isVerified", () => {
  it("is true only for a real match", () => {
    expect(isVerified("email")).toBe(true);
    expect(isVerified("phone")).toBe(true);
    expect(isVerified(null)).toBe(false);
  });
});

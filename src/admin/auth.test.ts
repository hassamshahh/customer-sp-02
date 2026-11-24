import { describe, expect, it } from "vitest";
import { csrfOk, hashPassword, issueSession, readSession, verifyPassword } from "./auth.ts";

describe("password hashing", () => {
  it("verifies the right password and rejects the wrong one", () => {
    const hash = hashPassword("correct horse battery");
    expect(verifyPassword("correct horse battery", hash)).toBe(true);
    expect(verifyPassword("wrong", hash)).toBe(false);
  });

  it("rejects a malformed stored hash", () => {
    expect(verifyPassword("x", "not-a-hash")).toBe(false);
  });
});

describe("session cookie", () => {
  const secret = "session-secret";

  it("round-trips a freshly issued session", () => {
    const { session, cookie } = issueSession(secret);
    const read = readSession(cookie, secret);
    expect(read?.csrf).toBe(session.csrf);
  });

  it("rejects a tampered cookie", () => {
    const { cookie } = issueSession(secret);
    expect(readSession(cookie + "x", secret)).toBeNull();
    expect(readSession(cookie, "other-secret")).toBeNull();
  });

  it("rejects an expired session", () => {
    const past = new Date(Date.now() - 1000);
    const { cookie } = issueSession(secret, new Date(past.getTime() - 24 * 3600_000));
    expect(readSession(cookie, secret, past)).toBeNull();
  });

  it("checks the CSRF token in constant form", () => {
    const { session } = issueSession(secret);
    expect(csrfOk(session, session.csrf)).toBe(true);
    expect(csrfOk(session, "nope")).toBe(false);
    expect(csrfOk(session, undefined)).toBe(false);
  });
});

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { expectedSignature, verificationResponse, verifySignature } from "./signature";

const SECRET = "app-secret-value";
const BODY = '{"object":"whatsapp_business_account","entry":[]}';
const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

describe("verifySignature", () => {
  it("accepts a correct signature", () => {
    expect(verifySignature(BODY, sign(BODY), SECRET)).toBe(true);
  });

  it("matches the signature it computes itself", () => {
    expect(expectedSignature(BODY, SECRET)).toBe(sign(BODY));
  });

  it("tolerates surrounding whitespace in the header", () => {
    expect(verifySignature(BODY, `  ${sign(BODY)}  `, SECRET)).toBe(true);
  });

  // The signature covers the exact bytes. Re-serialising parsed JSON is the classic way to break it.
  it("rejects a body whose whitespace changed", () => {
    const reserialised = JSON.stringify(JSON.parse(BODY), null, 2);
    expect(verifySignature(reserialised, sign(BODY), SECRET)).toBe(false);
  });

  it("rejects a body altered by a single character", () => {
    expect(verifySignature(`${BODY} `, sign(BODY), SECRET)).toBe(false);
  });

  it("rejects a signature made with a different secret", () => {
    expect(verifySignature(BODY, sign(BODY, "wrong-secret"), SECRET)).toBe(false);
  });

  it.each([
    ["missing header", null],
    ["empty header", ""],
    ["no algorithm prefix", "abc123"],
    ["wrong algorithm", "sha1=abc123"],
    ["prefix only", "sha256="],
    ["short digest", "sha256=aa"],
  ])("rejects %s", (_label, header) => {
    expect(verifySignature(BODY, header, SECRET)).toBe(false);
  });

  it("verifies a body containing non-ASCII", () => {
    const body = '{"text":"میرا آرڈر کہاں ہے؟"}';
    expect(verifySignature(body, sign(body), SECRET)).toBe(true);
  });

  it("verifies an empty body", () => {
    expect(verifySignature("", sign(""), SECRET)).toBe(true);
  });
});

describe("verificationResponse", () => {
  it("echoes the challenge when the token matches", () => {
    expect(verificationResponse({ mode: "subscribe", token: "tok", challenge: "1234" }, "tok")).toBe("1234");
  });

  it.each([
    ["the wrong token", { mode: "subscribe", token: "nope", challenge: "1234" }],
    ["a token of a different length", { mode: "subscribe", token: "tok-longer", challenge: "1234" }],
    ["the wrong mode", { mode: "unsubscribe", token: "tok", challenge: "1234" }],
    ["no mode", { mode: null, token: "tok", challenge: "1234" }],
    ["no token", { mode: "subscribe", token: null, challenge: "1234" }],
    ["no challenge", { mode: "subscribe", token: "tok", challenge: null }],
  ])("refuses %s", (_label, query) => {
    expect(verificationResponse(query, "tok")).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { normaliseOrderReference, orderSearchQuery, quoteForSearch } from "./order-reference.ts";

describe("normaliseOrderReference", () => {
  it.each([
    ["1234", "1234"],
    ["#1234", "1234"],
    ["##1234", "1234"],
    ["order 1234", "1234"],
    ["Order #1234", "1234"],
    ["order no 1234", "1234"],
    ["order number: 1234", "1234"],
    ["ORD-1234", "ORD-1234"],
    ["ZT1234", "ZT1234"],
    ["1234-A", "1234-A"],
    ["  1234  ", "1234"],
  ])("reads %j as %j", (input, expected) => {
    expect(normaliseOrderReference(input)).toBe(expected);
  });

  it("strips characters that are not part of an order name", () => {
    expect(normaliseOrderReference("1234!?")).toBe("1234");
  });

  // A reference with no digit would match far too many orders.
  it.each(["", "   ", "my order", "#", "order", null, undefined])("rejects %j", (input) => {
    expect(normaliseOrderReference(input)).toBeNull();
  });

  it("rejects something absurdly long", () => {
    expect(normaliseOrderReference("1".repeat(100))).toBeNull();
  });

  it("keeps a non-Latin reference that contains a digit", () => {
    expect(normaliseOrderReference("آرڈر1234")).toBe("آرڈر1234");
  });
});

describe("quoteForSearch", () => {
  it("wraps the value in quotes", () => {
    expect(quoteForSearch("ORD-1")).toBe('"ORD-1"');
  });

  // Without stripping these, a reference could break out of the quoted phrase and change the query.
  it("removes quotes and backslashes", () => {
    expect(quoteForSearch('a" OR name:"b')).toBe('"a OR name:b"');
    expect(quoteForSearch("a\\b")).toBe('"ab"');
  });
});

describe("orderSearchQuery", () => {
  it("looks for the reference with and without a hash", () => {
    expect(orderSearchQuery("1234")).toBe('name:"#1234" OR name:"1234"');
  });

  it("quotes a reference containing a dash", () => {
    expect(orderSearchQuery("ORD-1234")).toBe('name:"#ORD-1234" OR name:"ORD-1234"');
  });
});

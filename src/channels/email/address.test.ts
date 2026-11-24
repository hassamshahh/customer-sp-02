import { describe, expect, it } from "vitest";
import { buildInboundAddress, generateInboundToken, isInboundToken, routingCandidates } from "./address.ts";

const config = { localPart: "support", domain: "inbound.example.com" };

// Deterministic "random" bytes so the token is predictable in tests.
const bytes = (values: number[]) => (n: number) => Uint8Array.from(Array.from({ length: n }, (_, i) => values[i % values.length]!));

describe("generateInboundToken", () => {
  it("produces a token of the expected shape", () => {
    const token = generateInboundToken(bytes([0]));
    expect(token).toBe("00000000000000");
    expect(isInboundToken(token)).toBe(true);
  });

  it("uses an alphabet with no easily confused characters", () => {
    const token = generateInboundToken(bytes([...Array(32).keys()]));
    expect(token).not.toMatch(/[ilou]/);
  });

  it("maps every byte value into the alphabet", () => {
    expect(isInboundToken(generateInboundToken(bytes([255, 254, 200, 7, 31, 32, 99])))).toBe(true);
  });
});

describe("isInboundToken", () => {
  it.each(["short", "", "0000000000000", "000000000000000", "0000000000000I", "0000000000000-"])(
    "rejects %j",
    (value) => {
      expect(isInboundToken(value)).toBe(false);
    },
  );
});

describe("buildInboundAddress", () => {
  it("puts the token in the mailbox hash", () => {
    expect(buildInboundAddress("abcdefgh234567", config)).toBe("support+abcdefgh234567@inbound.example.com");
  });

  it("lowercases", () => {
    expect(buildInboundAddress("ABCDEFGH234567", { localPart: "Support", domain: "Inbound.Example.COM" })).toBe(
      "support+abcdefgh234567@inbound.example.com",
    );
  });
});

describe("routingCandidates", () => {
  const token = "abcdefgh234567";
  const address = `support+${token}@inbound.example.com`;

  it("prefers the provider's mailbox hash", () => {
    expect(routingCandidates(token, [], config)[0]).toBe(address);
  });

  it("ignores a mailbox hash that is not one of our tokens", () => {
    expect(routingCandidates("not-a-token", [], config)).toEqual([]);
  });

  it("falls back to the recipient addresses", () => {
    expect(routingCandidates(null, ["Support@Other.example"], config)).toContain("support@other.example");
  });

  it("recovers the tagged address from a recipient with a plus tag", () => {
    expect(routingCandidates(null, [address], config)).toContain(address);
  });

  it("deduplicates when the hash and the recipient agree", () => {
    const candidates = routingCandidates(token, [address], config);
    expect(candidates).toEqual([address]);
  });

  it("skips values that are not addresses", () => {
    expect(routingCandidates(null, ["nonsense", ""], config)).toEqual([]);
  });

  it("returns nothing when there is nothing to route on", () => {
    expect(routingCandidates(null, [], config)).toEqual([]);
  });
});

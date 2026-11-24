import { describe, expect, it } from "vitest";
import { assertFetchableUrl, BlockedUrlError, isBlockedAddress, makeGuardedLookup } from "./safe-fetch.ts";

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "not-an-ip",
  ])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "104.18.2.1", "2606:4700::1111", "::ffff:8.8.8.8"])("allows public %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("assertFetchableUrl", () => {
  it.each([
    "file:///etc/passwd",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost/",
    "http://api.localhost/",
    "https://shop.example.com:8443/",
    "https://user:pw@shop.example.com/",
  ])("rejects %s", (url) => {
    expect(() => assertFetchableUrl(new URL(url))).toThrow(BlockedUrlError);
  });

  it("accepts a normal public URL", () => {
    expect(() => assertFetchableUrl(new URL("https://shop.example.com/pages/faq"))).not.toThrow();
  });
});

describe("connect-time DNS check", () => {
  function lookupWith(addresses: string[]) {
    const lookup = makeGuardedLookup((_host, _opts, cb) =>
      cb(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))),
    );
    return new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
      lookup("shop.example.com", {}, (err, address) => resolve({ err, address })),
    );
  }

  it("refuses a hostname that resolves to a private address", async () => {
    const { err } = await lookupWith(["10.0.0.5"]);
    expect(err?.code).toBe("EBLOCKED");
  });

  it("refuses when any one of several records is private", async () => {
    const { err } = await lookupWith(["93.184.216.34", "127.0.0.1"]);
    expect(err?.code).toBe("EBLOCKED");
  });

  it("passes public addresses through", async () => {
    const { err, address } = await lookupWith(["93.184.216.34"]);
    expect(err).toBeNull();
    expect(address).toBe("93.184.216.34");
  });
});

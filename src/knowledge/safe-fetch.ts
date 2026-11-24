// Fetches customer-supplied URLs without letting them reach our own network (SSRF).
// Every connection's resolved IP is checked at connect time, so redirects and DNS rebinding
// can't sneak past a check done only on the original URL.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch } from "undici";
import { KNOWLEDGE_LIMITS } from "../config/limits.ts";
import { PermanentImportError } from "../core/types.ts";

export const USER_AGENT = "SupportKnowledgeImporter/1.0";

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  // Not ::ffff:0:0/96: BlockList matches plain IPv4 against it, which would block every IPv4
  // address. IPv4-mapped IPv6 is unwrapped and checked as IPv4 in isBlockedAddress instead.
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

// ::ffff:a.b.c.d or ::ffff:XXXX:XXXX -> a.b.c.d
function unwrapMappedIpv4(address: string): string | null {
  const match = /^(?:0{0,4}:){0,5}:?ffff:(.+)$/i.exec(address) ?? /^::ffff:(.+)$/i.exec(address);
  const tail = match?.[1];
  if (!tail) return null;
  if (isIP(tail) === 4) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!hex) return null;
  const high = parseInt(hex[1]!, 16);
  const low = parseInt(hex[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = unwrapMappedIpv4(address);
    if (mapped) return isBlockedAddress(mapped);
  }
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

export class BlockedUrlError extends PermanentImportError {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

// undici wraps connect-time errors (like our blocked-IP lookup) in a generic "fetch failed".
function blockedCause(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    if (e instanceof BlockedUrlError || (e as { code?: string }).code === "EBLOCKED") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

// Rejects anything that isn't a plain public http(s) URL on a standard port.
export function assertFetchableUrl(url: URL): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new BlockedUrlError("Only http and https links can be imported.");
  }
  if (url.username || url.password) throw new BlockedUrlError("Links with passwords can't be imported.");
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new BlockedUrlError("Links on non-standard ports can't be imported.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedAddress(host)) throw new BlockedUrlError("That address can't be imported.");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new BlockedUrlError("That address can't be imported.");
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

type Resolver = (
  hostname: string,
  options: { all: true },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

// Refuses the connection if ANY resolved address is private, so a hostname can't mix a public
// and an internal record to slip through.
export function makeGuardedLookup(resolve: Resolver = dnsLookup as unknown as Resolver) {
  return (hostname: string, options: { all?: boolean }, callback: LookupCallback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address))) {
        const blockedErr: NodeJS.ErrnoException = new BlockedUrlError("That address can't be imported.");
        blockedErr.code = "EBLOCKED";
        return callback(blockedErr, []);
      }
      if (options.all) return callback(null, addresses);
      const first = addresses[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

// Exported for other client-supplied hosts (WooCommerce stores): the same connect-time IP check.
export const guardedAgent = new Agent({
  connect: { lookup: makeGuardedLookup() as never },
  headersTimeout: KNOWLEDGE_LIMITS.crawl.requestTimeoutMs,
  bodyTimeout: KNOWLEDGE_LIMITS.crawl.requestTimeoutMs,
});

export type FetchedPage = { url: URL; status: number; contentType: string; body: string };
export type Fetcher = (url: URL) => Promise<FetchedPage>;

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PermanentImportError("A page on this site is too large to import.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decode(bytes: Uint8Array, contentType: string): string {
  const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/["']/g, "") ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export const safeFetch: Fetcher = async (start) => {
  const { maxRedirects, requestTimeoutMs, maxBytesPerPage } = KNOWLEDGE_LIMITS.crawl;
  let url = new URL(start.href);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    assertFetchableUrl(url);
    let response: Response;
    try {
      response = (await fetch(url, {
        dispatcher: guardedAgent,
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1" },
      })) as unknown as Response;
    } catch (error) {
      if (blockedCause(error)) throw new BlockedUrlError("That address can't be imported.");
      throw error;
    }

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const bytes = await readCapped(response, maxBytesPerPage);
    return { url, status: response.status, contentType, body: decode(bytes, contentType) };
  }
  throw new PermanentImportError("The link redirects too many times.");
};

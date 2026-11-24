// Each workspace gets its own inbound forwarding address on the owner's inbound domain:
//
//   support+<token>@inbound.example.com
//
// Postmark exposes everything after the "+" as MailboxHash, so a message can be routed to a
// workspace without parsing the recipient list. The address is rebuilt from the hash and looked up
// against channel_connections.address, which is unique per channel.

const TOKEN_LENGTH = 14;
// Crockford base32 without I, L, O or U: no character that can be misread when a client reads the
// address back over the phone, and nothing that needs escaping in an address.
const TOKEN_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export function generateInboundToken(randomBytes: (n: number) => Uint8Array): string {
  const bytes = randomBytes(TOKEN_LENGTH);
  let token = "";
  for (const byte of bytes) token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
  return token;
}

export function isInboundToken(value: string): boolean {
  return value.length === TOKEN_LENGTH && [...value].every((c) => TOKEN_ALPHABET.includes(c));
}

export function buildInboundAddress(token: string, config: { localPart: string; domain: string }): string {
  return `${config.localPart}+${token}@${config.domain}`.toLowerCase();
}

// Addresses worth looking up for one inbound message, most trustworthy first. The mailbox hash is
// the provider's own parse of the recipient, so it is preferred over reading the header ourselves;
// the recipients are a fallback for a workspace pointed at a whole custom domain.
export function routingCandidates(
  mailboxHash: string | null,
  recipients: string[],
  config: { localPart: string; domain: string },
): string[] {
  const candidates: string[] = [];
  const hash = (mailboxHash ?? "").trim().toLowerCase();
  if (hash && isInboundToken(hash)) candidates.push(buildInboundAddress(hash, config));

  for (const recipient of recipients) {
    const address = recipient.trim().toLowerCase();
    if (!address.includes("@")) continue;
    candidates.push(address);
    // "support+abc@d" also matches a workspace stored without the tag.
    const [local, domain] = address.split("@") as [string, string];
    const plus = local.indexOf("+");
    if (plus > 0) {
      const tag = local.slice(plus + 1);
      if (isInboundToken(tag)) candidates.push(buildInboundAddress(tag, { localPart: local.slice(0, plus), domain }));
    }
  }

  return [...new Set(candidates)];
}

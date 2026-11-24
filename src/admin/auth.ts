import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// One admin password per client, set by the operator (scripts/set-password.ts writes the hash into
// ADMIN_PASSWORD_HASH). The session is a signed cookie carrying an expiry and a CSRF token; no
// server-side session store is needed for a single-admin page.

const SCRYPT_N = 16384;
const SESSION_HOURS = 12;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: SCRYPT_N });
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1]!, "hex");
  const expected = Buffer.from(parts[2]!, "hex");
  let actual: Buffer;
  try {
    actual = scryptSync(password, salt, expected.length, { N: SCRYPT_N });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type Session = { exp: number; csrf: string };

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sign(payload: string, secret: string): string {
  return b64url(createHmac("sha256", secret).update(payload).digest());
}

export function issueSession(secret: string, now: Date = new Date()): { session: Session; cookie: string } {
  const session: Session = { exp: now.getTime() + SESSION_HOURS * 3600_000, csrf: randomBytes(16).toString("hex") };
  const payload = b64url(Buffer.from(JSON.stringify(session), "utf8"));
  return { session, cookie: `${payload}.${sign(payload, secret)}` };
}

export function readSession(cookie: string | undefined, secret: string, now: Date = new Date()): Session | null {
  if (!cookie) return null;
  const dot = cookie.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = cookie.slice(0, dot);
  const mac = cookie.slice(dot + 1);
  const expected = sign(payload, secret);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  let session: Session;
  try {
    session = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof session.exp !== "number" || session.exp < now.getTime()) return null;
  if (typeof session.csrf !== "string" || !session.csrf) return null;
  return session;
}

// CSRF: the token lives inside the signed session, so an attacker cannot forge a matching form
// field. Every state-changing POST must echo it.
export function csrfOk(session: Session, formToken: string | undefined): boolean {
  if (!formToken) return false;
  const a = Buffer.from(session.csrf);
  const b = Buffer.from(formToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

// `npm run -s set-password -- "the password"` — prints the hash to put in ADMIN_PASSWORD_HASH.
// The plaintext is never stored; only this scrypt hash goes in the client's env.
import { hashPassword } from "../src/admin/auth.ts";

const password = process.argv[2];
if (!password || password.length < 8) {
  console.error('Usage: npm run -s set-password -- "a password of at least 8 characters"');
  process.exit(2);
}
console.log(hashPassword(password));

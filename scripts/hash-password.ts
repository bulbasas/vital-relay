// Prints DEMO_PASSWORD_HASH for the reviewers' demo account. Reads the password from stdin, so it stays out of the
// shell history:   printf %s 'the password' | npm run -s hash-password
import { hashPassword } from "../src/oauth.ts";

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
if (password.length < 12) {
  console.error("Use at least 12 characters.");
  process.exit(1);
}
console.log(hashPassword(password));

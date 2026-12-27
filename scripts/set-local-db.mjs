/**
 * After the database password was changed: put the new one in this PC's .env.local files.
 *   1. Copy the new database address (Vercel → spirit-of-santa-family → Settings → Environment Variables → MONGODB_URI)
 *   2. npm run db:set-local
 * Reads the address from the clipboard, so it never appears on the screen, in the terminal history or in a chat. Only the
 * user name and password change: each file keeps its own database name (…_dev for the apps). The clipboard is then cleared.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const fail = (m) => (console.error(m), process.exit(1));
const ps = (cmd) => execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8" });
const fromStdin = process.argv.includes("--stdin"); // for tests
const copied = (fromStdin ? readFileSync(0, "utf8") : ps("Get-Clipboard -Raw")).trim().replace(/^MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "");
// Never put the address in an error message: it holds the password.
const next = /^mongodb\+srv:\/\/([^:@/\s]+:[^@/\s]+)@([^/?\s]+)/.exec(copied);
if (!next) fail("The clipboard doesn't hold a database address (mongodb+srv://…). Copy it again, then run this again.");

const files = [".env.local", "apps/family/.env.local", "apps/store/.env.local", "apps/admin/.env.local"].filter((f) => existsSync(f));
const line = /^(MONGODB_URI\s*=\s*["']?mongodb\+srv:\/\/)([^@\s]+)@([^/?\s"']+)/m;
const texts = files.map((f) => [f, readFileSync(f, "utf8")]);
for (const [f, s] of texts) {
  const now = line.exec(s);
  if (!now) fail(`${f}: no MONGODB_URI found. Nothing was changed.`);
  if (now[3] !== next[2]) fail(`${f}: the copied address is for another database server. Nothing was changed.`);
}
// A function, not a string: "$&" inside a password would be read as a command.
for (const [f, s] of texts) writeFileSync(f, s.replace(line, (_, start, _old, host) => `${start}${next[1]}@${host}`));
if (!fromStdin) ps("Set-Clipboard -Value ' '");
console.log(`Updated: ${files.join(", ")}. Restart any dev server that is running.`);

/**
 * Builds the add-on with the repo's own TypeScript: no bundler, so what the stores review is readable code.
 *   node build.mjs            → dist/dev      loaded by hand, talks to http://localhost:3010 (fixed id, see KEY)
 *                               dist/unpacked loaded by hand, talks to the live site        (same fixed id)
 *                               dist/store    upload this one to Chrome and Edge, talks to the live site
 * Load by hand: chrome://extensions or edge://extensions → Developer mode → Load unpacked → pick the folder.
 */
import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const here = import.meta.dirname;
const dist = path.join(here, "dist");
const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
const { version } = JSON.parse(readFileSync(path.join(here, "package.json"), "utf8"));
const LIVE = "https://www.spiritofsanta.com"; // with www: the short address redirects, and a browser won't follow that here
/**
 * PUBLIC key, not a secret: it only gives the hand-loaded copy the same id on every computer (EXTENSION_IDS in
 * packages/lib/src/page-requests.ts). The stores give their copy its own id, so dist/store has no key.
 */
const KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz0nBXwJgLL8qRGmb/0PMlTdX5NgwZv3XgwDmehZSO2iYy3/FkBJ9Js6tzEKSbLI5Uyru6vceOtzR+MrMqABTB4mNw84mh+WQhb2xKLGZU4L0ivDLBYrqPjs/5LdW9HYhk3YY/sP64DZXL3ryS/+o3qdtOI1kCn5E9JdoKeefVcNP4rt2DIEkjSdtgXcSymucBIW0osYVkcY8uoPIth8EuAJFiK56MBbwqR0r7KbUcbts8N/aO8vwZwq8ZNWi5qUschLnhHmZxa31xP5ltxak1TJiJ2BhDRnyG9AgD/8Us9MRaGrOi5J7cQCZ23QbZjS+FqaqSqCgvGIx8gShBSGIBwIDAQAB";

const manifest = (site, key) => ({
  manifest_version: 3,
  name: "__MSG_name__",
  description: "__MSG_description__",
  version,
  default_locale: "en",
  minimum_chrome_version: "120",
  ...(key ? { key } : {}),
  icons: { 16: "icons/16.png", 32: "icons/32.png", 48: "icons/48.png", 128: "icons/128.png" },
  action: { default_popup: "popup.html", default_title: "__MSG_name__", default_icon: { 16: "icons/16.png", 32: "icons/32.png" } },
  // activeTab = the page that is open when the button is pressed, nothing else. No history, no "all websites".
  permissions: ["activeTab", "scripting"],
  // The add-on's own window may load only its own files and talk only to our site.
  content_security_policy: { extension_pages: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src ${site}; base-uri 'none'; form-action 'none'` },
});

rmSync(dist, { recursive: true, force: true });
for (const [name, site, key] of [["dev", "http://localhost:3010", KEY], ["unpacked", LIVE, KEY], ["store", LIVE, ""]]) {
  const out = path.join(dist, name);
  if (name === "dev") execFileSync(process.execPath, [tsc, "-p", here, "--outDir", path.join(out, "js")], { stdio: "inherit" });
  else cpSync(path.join(dist, "dev", "js"), path.join(out, "js"), { recursive: true });
  cpSync(path.join(here, "static"), out, { recursive: true });
  writeFileSync(path.join(out, "js/apps/extension/src/config.js"), `export const SITE = ${JSON.stringify(site)};\n`);
  writeFileSync(path.join(out, "manifest.json"), `${JSON.stringify(manifest(site, key), null, 2)}\n`);
}
if (process.argv.includes("--zip")) {
  // Windows' own tar writes real .zip files (Git Bash has another "tar" that can't, hence the full path).
  const tar = process.platform === "win32" ? "C:/Windows/System32/tar.exe" : "bsdtar";
  const zip = path.join(dist, `request-from-santa-${version}.zip`);
  execFileSync(tar, ["-a", "-c", "-f", zip, "-C", path.join(dist, "store"), ...readdirSync(path.join(dist, "store"))], { stdio: "inherit" });
  console.log(zip);
}
console.log(`add-on ${version} built: ${dist}`);

// Read-only comparison of Bun's locked package identities with npm's local cache index.
// No install, network, lockfile mutation or integrity claim is performed.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const cache =
  process.argv.slice(2).find((argument) => !argument.startsWith("--")) ||
  path.join(os.homedir(), "AppData/Local/npm-cache");
const index = path.join(cache, "_cacache/index-v5");
const keys = new Set();
if (fs.existsSync(index)) {
  for (const file of fs.readdirSync(index, { recursive: true })) {
    const full = path.join(index, file);
    if (!fs.statSync(full).isFile()) continue;
    for (const line of fs.readFileSync(full, "utf8").split("\n")) {
      const separator = line.indexOf("\t");
      if (separator < 0) continue;
      try {
        const entry = JSON.parse(line.slice(separator + 1));
        if (entry.integrity) keys.add(entry.key);
      } catch {
        /* truncated cache entries are ignored */
      }
    }
  }
}
// Match lock records without evaluating the lockfile as executable JavaScript.
const identities = [
  ...fs.readFileSync("bun.lock", "utf8").matchAll(/^\s*"[^"]+":\s*\["([^"\n]+)"/gm),
].map((match) => match[1]);
const missing = identities.filter((identity) => {
  const split = identity.lastIndexOf("@");
  const name = identity.slice(0, split);
  const version = identity.slice(split + 1);
  const basename = name.slice(name.lastIndexOf("/") + 1);
  return ![...keys].some((key) => key.endsWith(`/${name}/-/${basename}-${version}.tgz`));
});
console.log(
  JSON.stringify(
    {
      lockedRecords: identities.length,
      cachedTarballMatches: identities.length - missing.length,
      missingRecords: missing.length,
      ...(process.argv.includes("--all-missing")
        ? { missing }
        : { missingSample: missing.slice(0, 12) }),
    },
    null,
    2,
  ),
);

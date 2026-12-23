import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const files = [];
async function scan(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await scan(target);
    else if (entry.isFile() && /\.(ts|tsx|js|mjs|ps1|css|svg|json|sql)$/.test(entry.name))
      files.push(target.replaceAll("\\", "/"));
  }
}
for (const directory of ["src", "test", "tools", "database"]) await scan(directory);
files.push(
  "package.json",
  "bun.lock",
  "AGENTS.md",
  "vite.config.ts",
  "vitest.config.ts",
  "tsconfig.json",
  "eslint.config.js",
);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const records = await Promise.all(
  [...new Set(files)]
    .sort()
    .map(async (file) => ({ path: file, sha256: hash(await readFile(file)) })),
);
const revision = hash(JSON.stringify(records));
await writeFile(
  "docs/evidence/current-source.json",
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      revision,
      git: "metadata unavailable; content fingerprint only",
      files: records,
    },
    null,
    2,
  ) + "\n",
);
console.log(`Source fingerprint ${revision} (${records.length} files; environment files excluded)`);

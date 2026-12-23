import { rolldown } from "rolldown";
import { mkdir, writeFile, readFile } from "node:fs/promises";
const base = process.argv[2] || "dist/staging-mail";
await mkdir(base + "/api", { recursive: true });
const build = await rolldown({
  input: "tools/staging-mail.mjs",
  platform: "node",
  external: ["pg", "zod", "standardwebhooks"],
});
await build.write({ format: "esm", file: base + "/api/mail.mjs" });
await build.close();
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const dependencies = Object.fromEntries(
  ["pg", "zod", "standardwebhooks"].map((k) => [k, lock.packages["node_modules/" + k].version]),
);
await writeFile(
  base + "/package.json",
  JSON.stringify({ private: true, type: "module", engines: { node: "24.x" }, dependencies }),
);
await writeFile(
  base + "/vercel.json",
  JSON.stringify({ regions: ["cdg1"], functions: { "api/mail.mjs": { maxDuration: 25 } } }),
);
await writeFile(
  base + "/index.html",
  "<!doctype html><title>Bookslot</title><meta name=robots content=noindex>",
);
await writeFile(base + "/package-lock.json", await readFile("tools/staging-mail-lock.json"));

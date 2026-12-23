// Read-only check. Does not install packages, contact registries or change proxy settings.
import fs from "node:fs";
import path from "node:path";
const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lockedText = fs.readFileSync("bun.lock", "utf8");
const locked = new Map(
  [...lockedText.matchAll(/^\s*"([^"]+)":\s*\["([^"\n]+)"/gm)].map((match) => [match[1], match[2]]),
);
const missing = [];
const mismatched = [];
for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
  const file = path.join("node_modules", name, "package.json");
  if (!fs.existsSync(file)) {
    missing.push(name);
    continue;
  }
  const installed = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = locked.get(name);
  if (expected && `${name}@${installed.version}` !== expected)
    mismatched.push({ name, installed: installed.version, locked: expected });
}
const offline = /^(true|1)$/i.test(process.env["NPM_CONFIG_OFFLINE"] || "");
const blockedProxyVariables = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].filter((name) => {
  try {
    const url = new URL(process.env[name] || "");
    return ["127.0.0.1", "localhost"].includes(url.hostname) && url.port === "9";
  } catch {
    return false;
  }
});
console.log(
  JSON.stringify(
    {
      node: process.version,
      offline,
      blockedProxyVariables,
      lockfile: "bun.lock (preserved)",
      missingDirectDependencies: missing,
      mismatchedDirectDependencies: mismatched,
      installReady: !offline && blockedProxyVariables.length === 0,
      sourceReady: missing.length === 0 && mismatched.length === 0,
      next:
        offline || blockedProxyVariables.length
          ? "Use a normal owner-controlled terminal with permitted registry access; do not disable sandbox restrictions."
          : "bun install --frozen-lockfile",
    },
    null,
    2,
  ),
);
process.exitCode =
  missing.length || mismatched.length || offline || blockedProxyVariables.length ? 1 : 0;

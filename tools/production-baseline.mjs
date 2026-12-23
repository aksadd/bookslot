import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Read-only checks: never migrates, installs packages, deploys, or loads .env.
const directory = resolve("docs/evidence", new Date().toISOString().replaceAll(/[:.]/g, "-"));
await mkdir(directory, { recursive: true });
const manifest = JSON.parse(await readFile("package.json", "utf8"));
const script = (name, command) => [name, manifest.scripts[command].split(" ").slice(1)];
const checks = [
  ["typecheck", ["node_modules/typescript/bin/tsc", "--noEmit"]],
  ["lint", ["node_modules/eslint/bin/eslint.js", "."]],
  [
    "unit",
    ["node_modules/vitest/vitest.mjs", "run", "--configLoader", "native", "--pool", "threads"],
  ],
  script("server", "test:server"),
  script("security", "test:security"),
  script("booking-client", "test:booking-client"),
  ["worker", ["--test", "test/staging-worker.test.mjs"]],
  script("database", "test:integration"),
  ["build", ["node_modules/vite/bin/vite.js", "build", "--configLoader", "native"]],
];
const hash = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const summary = {
  startedAt: new Date().toISOString(),
  environment: process.platform,
  node: process.version,
  revision: "source export; Git metadata unavailable",
  specificationSha256: await hash("docs/Bookslot-Production-Implementation-Spec.txt").catch(
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  ),
  lockfileSha256: await hash("package-lock.json"),
  checks: [],
};
for (const [name, args] of checks) {
  const start = Date.now();
  const result = await new Promise((done) => {
    let output = "";
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(PATH|Path|HOME|USERPROFILE|SYSTEMROOT|SystemRoot|WINDIR|TEMP|TMP|TMPDIR|CI|LANG|LC_ALL)$/i.test(
              key,
            ),
          ),
        ),
        windowsHide: true,
      });
    } catch (error) {
      done({ code: null, signal: null, output: `Process could not start: ${error.code}\n` });
      return;
    }
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    child.on("error", (error) => {
      output += `\nProcess error: ${error.code}\n`;
    });
    const timer = setTimeout(() => {
      child.kill();
    }, 180_000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, output });
    });
  });
  const skipped = /# skipped [1-9]|\b[1-9]\d* skipped\b/.test(result.output);
  const status = result.code === 0 ? (skipped ? "INCOMPLETE" : "PASS") : "FAIL";
  await writeFile(resolve(directory, `${name}.log`), result.output);
  summary.checks.push({
    name,
    command: `node ${args.join(" ")}`,
    status,
    exitCode: result.code,
    signal: result.signal,
    durationMs: Date.now() - start,
    log: `${name}.log`,
  });
  await writeFile(resolve(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(`${name}: ${status} (exit ${result.code}, ${Date.now() - start}ms)`);
}
summary.finishedAt = new Date().toISOString();
await writeFile(resolve(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(`Evidence: ${directory}`);
process.exitCode = summary.checks.every((check) => check.status === "PASS") ? 0 : 1;

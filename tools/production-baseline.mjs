import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Read-only checks: never migrates, installs packages, deploys, or loads .env.
const directory = resolve("docs/evidence", new Date().toISOString().replaceAll(/[:.]/g, "-"));
await mkdir(directory, { recursive: true });
const checks = [
  ["typecheck", ["node_modules/typescript/bin/tsc", "--noEmit"]],
  ["lint", ["node_modules/eslint/bin/eslint.js", "."]],
  [
    "unit",
    ["node_modules/vitest/vitest.mjs", "run", "--configLoader", "native", "--pool", "threads"],
  ],
  [
    "server",
    [
      "--test",
      "--test-isolation=none",
      "test/server-foundations.test.mjs",
      "test/auth-workflows.test.mjs",
      "test/auth-mail.test.mjs",
      "test/account-lifecycle.test.mjs",
      "test/account-data.test.mjs",
      "test/publication-commands.test.mjs",
      "test/outbox-worker.test.mjs",
      "test/session-return.test.mjs",
    ],
  ],
  ["security", ["--test", "--test-isolation=none", "test/security-regression.test.mjs"]],
  [
    "booking-client",
    [
      "--conditions=development",
      "--import",
      "./tools/tsx-test-loader.mjs",
      "--test",
      "--test-isolation=none",
      "test/public-booking-client.test.mjs",
      "test/workspace-client.test.mjs",
      "test/account-controls-client.test.mjs",
      "test/platform-admin-client.test.mjs",
    ],
  ],
  [
    "database",
    [
      "--test",
      "--test-concurrency=1",
      "test/postgres.integration.mjs",
      "test/postgres-rls.integration.mjs",
      "test/appointment-commands.integration.mjs",
      "test/resource-commands.integration.mjs",
      "test/customer-model.integration.mjs",
      "test/customer-management.integration.mjs",
      "test/auth-workflows.integration.mjs",
      "test/auth-two-factor.integration.mjs",
      "test/session-policy.integration.mjs",
      "test/account-lifecycle.integration.mjs",
      "test/account-data.integration.mjs",
      "test/publication-commands.integration.mjs",
      "test/workspace-creation.integration.mjs",
      "test/workspace-onboarding.integration.mjs",
      "test/workspace-invitations.integration.mjs",
      "test/workspace-security.integration.mjs",
      "test/workspace-members.integration.mjs",
      "test/platform-admin-security.integration.mjs",
      "test/outbox-worker.integration.mjs",
      "test/auth-mail.integration.mjs",
    ],
  ],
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
  specificationSha256: await hash("docs/Bookslot-Production-Implementation-Spec.txt"),
  lockfileSha256: await hash("bun.lock"),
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
        env: process.env,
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

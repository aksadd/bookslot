import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

// Fail closed: integration tests may create data and must use disposable local roles.
const keys = [
  "BOOKSLOT_TEST_ADMIN_URL",
  "DATABASE_TEST_URL",
  "DATABASE_TEST_MIGRATOR_URL",
  "BOOKSLOT_TEST_MAIL_WORKER_URL",
  "BOOKSLOT_TEST_JOB_WORKER_URL",
];
const urls = keys.map((key) => {
  let url;
  try {
    url = new URL(process.env[key]);
  } catch {
    throw new Error(`Missing or invalid ${key}`);
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port ||
    url.port === "5432" ||
    url.search ||
    url.hash
  ) {
    throw new Error(`Unsafe disposable database configuration: ${key}`);
  }
  return url;
});
const [, runtime] = urls;
if (!/^\/bookslot_disposable_[a-f0-9]+_test$/.test(runtime.pathname)) {
  throw new Error("Expected a generated disposable test database");
}
if (
  urls.some((url, i) => url.host !== runtime.host || (i > 0 && url.pathname !== runtime.pathname))
) {
  throw new Error("Test roles must use the same disposable local server and database");
}
const rolePatterns = [
  /^bookslot_runtime_[a-f0-9]+$/,
  /^bookslot_migrate_[a-f0-9]+$/,
  /^bookslot_mail_[a-f0-9]+$/,
  /^bookslot_jobs_[a-f0-9]+$/,
];
if (urls.slice(1).some((url, i) => !rolePatterns[i].test(url.username))) {
  throw new Error("Expected generated restricted test roles");
}
if (new Set(urls.map((url) => url.username)).size !== urls.length) {
  throw new Error("Test roles must be distinct");
}
const files = readdirSync("test")
  .filter((name) => name.endsWith(".integration.mjs"))
  .sort();
if (!files.length) throw new Error("No integration tests found");
const result = spawnSync(
  process.execPath,
  ["--test", "--test-concurrency=1", "--test-reporter=tap", ...files.map((name) => `test/${name}`)],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
);
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
const tests = [...(result.stdout ?? "").matchAll(/^# tests (\d+)\s*$/gm)].at(-1);
const skipped = [...(result.stdout ?? "").matchAll(/^# skipped (\d+)\s*$/gm)].at(-1);
if (
  result.status !== 0 ||
  !tests ||
  Number(tests[1]) === 0 ||
  !skipped ||
  Number(skipped[1]) !== 0
) {
  console.error("Integration gate failed: unsuccessful, empty, skipped or incomplete test run.");
  process.exitCode = 1;
}

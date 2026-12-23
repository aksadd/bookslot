// Offline configuration check. Never prints values or opens a network connection.
const env = process.env;
const checks = [];
const check = (name, ok) => checks.push({ name, status: ok ? "OK" : "MISSING OR INVALID" });
check("BOOKSLOT_BACKEND", env.BOOKSLOT_BACKEND === "true");
try {
  const url = new URL(env.DATABASE_URL || "");
  check(
    "DATABASE_URL",
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      !!url.hostname &&
      !!url.username &&
      !!url.password,
  );
} catch {
  check("DATABASE_URL", false);
}
try {
  const url = new URL(env.BETTER_AUTH_URL || "");
  check("BETTER_AUTH_URL", url.protocol === "https:" && url.origin === env.BETTER_AUTH_URL);
} catch {
  check("BETTER_AUTH_URL", false);
}
check("BETTER_AUTH_SECRET", /^[a-f0-9]{64}$/i.test(env.BETTER_AUTH_SECRET || ""));
for (const item of checks) console.log(item.name + ": " + item.status);
if (checks.some((item) => item.status !== "OK")) process.exitCode = 1;
console.log("This check covers basic settings only. It does not test connections or delivery.");

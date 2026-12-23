// Creates local-only secrets without printing them. Never overwrites an existing environment.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
const password = randomBytes(32).toString("hex");
const secret = randomBytes(48).toString("hex");
writeFileSync(
  ".env",
  [
    "# Local development only. Generated secrets; never commit this file.",
    `POSTGRES_PASSWORD=${password}`,
    `DATABASE_URL=postgresql://bookslot:${password}@127.0.0.1:5432/bookslot`,
    "BETTER_AUTH_URL=http://localhost:3100",
    `BETTER_AUTH_SECRET=${secret}`,
    "BOOKSLOT_BACKEND=true",
    "",
  ].join("\n"),
  { flag: "wx", mode: 0o600 },
);
console.log("Created .env for local development. Existing files are never overwritten.");

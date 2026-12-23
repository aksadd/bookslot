import { readFile, writeFile } from "node:fs/promises";

// Render the editable assessment data; fail if any master requirement is missing.
const specification = await readFile("docs/Bookslot-Production-Implementation-Spec.txt", "utf8");
const tracker = JSON.parse(await readFile("docs/production-requirements.json", "utf8"));
const expected = [...specification.matchAll(/^(\d+\.\d+) \[ \] (.+)$/gm)];
const statuses = [
  "DONE AND VERIFIED",
  "PARTIAL",
  "NOT IMPLEMENTED",
  "BLOCKED EXTERNALLY",
  "NOT APPLICABLE",
];
const ids = new Set();
for (const item of tracker.requirements) {
  if (ids.has(item.id) || !statuses.includes(item.status))
    throw new Error(`Invalid tracker entry: ${item.id}`);
  ids.add(item.id);
  if (
    item.status === "DONE AND VERIFIED" &&
    (!item.evidence.length || !item.verifiedAt || !item.environment)
  )
    throw new Error(`Missing verification: ${item.id}`);
}
if (expected.length !== ids.size || expected.some((match) => !ids.has(match[1])))
  throw new Error("Master specification coverage mismatch");
const cell = (value) =>
  String(Array.isArray(value) ? value.join("; ") : (value ?? ""))
    .replaceAll("|", "\\|")
    .replaceAll(/\r?\n/g, " ");
const rows = tracker.requirements.map(
  (item) =>
    `| ${[item.id, item.priority, item.requirement, item.status, item.files, item.tests, item.environment, item.evidence, item.dependencies, item.owner, item.verifiedAt || "Unverified", item.nextAction].map(cell).join(" | ")} |`,
);
const counts = Object.fromEntries(
  statuses.map((status) => [
    status,
    tracker.requirements.filter((item) => item.status === status).length,
  ]),
);
await writeFile(
  "docs/PRODUCTION_REQUIREMENTS_TRACKER.md",
  `# Bookslot production requirements tracker\n\nMaster: [implementation specification](Bookslot-Production-Implementation-Spec.txt). Editable assessments: [production-requirements.json](production-requirements.json). Render with \`node tools/requirements-tracker.mjs\`.\n\n${tracker.context}\n\n${expected.length} numbered requirements, ${Object.entries(
    counts,
  )
    .map(([status, count]) => `${count} ${status}`)
    .join(
      ", ",
    )}. Partial local evidence does not satisfy full acceptance. No release gate has passed.\n\nSee [baseline audit](PRODUCTION_BASELINE_AUDIT.md) for commands, source checkpoint, architecture contracts, all 40 cases, gate dependencies and action inventory. Exact implementation and ACCEPT text remains in the master; titles below are summaries.\n\n| ID | Priority | Requirement | Status | Files / migration | Tests / commands | Environment + revision | Actual evidence / missing acceptance | Risk / dependency | Owner / decision | Verification date | Next action |\n|---|---|---|---|---|---|---|---|---|---|---|---|\n${rows.join("\n")}\n`,
);
console.log(
  `Validated and rendered ${expected.length} requirements; ${counts["DONE AND VERIFIED"]} verified complete.`,
);

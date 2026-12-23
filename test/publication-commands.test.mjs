import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import {
  requirePublicationReadiness,
  validatePublicationCommand,
} from "../src/server/publication-commands.ts";

const prefs = {
  ...defaultPreferences,
  verification: false,
  notice: 0,
  advance: 14,
  weekly: Object.fromEntries(
    Array.from({ length: 7 }, (_, i) => [
      String(i),
      { enabled: true, start: "09:00", end: "17:00" },
    ]),
  ),
};
const business = {
  name: "Synthetic business",
  slug: "synthetic-business",
  timezone: "UTC",
  preferences: prefs,
};
const service = {
  name: "Consultation",
  duration: 30,
  buffer: 0,
  capacity: 1,
  enabled: true,
  price: 20,
  description: "",
  location: "In person",
};
const staff = {
  name: "Alex",
  active: true,
  daysOff: [],
  timeOff: [],
  role: "Owner",
  color: "mint",
};
const now = Date.parse("2026-12-21T08:00:00Z");
test("publication command requires exact optimistic scope and rejects unknown authority fields", () => {
  const command = {
    kind: "business.publication",
    operationId: randomUUID(),
    expectedVersion: 1,
    expectedEventCursor: randomUUID(),
    published: true,
  };
  validatePublicationCommand(command);
  for (const invalid of [
    { ...command, role: "owner" },
    { ...command, published: "true" },
    { ...command, expectedVersion: 0 },
    { ...command, expectedEventCursor: "bad" },
    { ...command, operationId: null },
  ])
    assert.throws(
      () => validatePublicationCommand(invalid),
      (e) => e.code === "INVALID",
    );
});
test("publication requires a deliverable service/staff/working-hours combination, not independent existence", () => {
  requirePublicationReadiness(business, [service], [staff], now);
  for (const [services, team] of [
    [[], [staff]],
    [[service], []],
    [[{ ...service, staff: ["Other specialist"] }], [staff]],
    [[service], [{ ...staff, active: false }]],
    [[service], [{ ...staff, daysOff: [0, 1, 2, 3, 4, 5, 6] }]],
  ])
    assert.throws(
      () => requirePublicationReadiness(business, services, team, now),
      (e) => e.code === "RULE_REJECTED",
    );
  assert.throws(
    () =>
      requirePublicationReadiness(
        {
          ...business,
          preferences: {
            ...prefs,
            weekly: Object.fromEntries(
              Object.entries(prefs.weekly).map(([day, hours]) => [
                day,
                { ...hours, enabled: false },
              ]),
            ),
          },
        },
        [service],
        [staff],
        now,
      ),
    (e) => e.code === "RULE_REJECTED",
  );
});
test("publication fails closed for unsupported verification/capacity and invalid enabled service data", () => {
  assert.throws(
    () =>
      requirePublicationReadiness(
        { ...business, preferences: { ...prefs, verification: true } },
        [service],
        [staff],
        now,
      ),
    (e) => e.code === "INTEGRATION_REQUIRED",
  );
  assert.throws(
    () =>
      requirePublicationReadiness(
        business,
        [service, { ...service, name: "Group", capacity: 2 }],
        [staff],
        now,
      ),
    (e) => e.code === "INTEGRATION_REQUIRED",
  );
  assert.throws(
    () =>
      requirePublicationReadiness(
        business,
        [service, { ...service, name: "Invalid", duration: -1 }],
        [staff],
        now,
      ),
    (e) => e.code === "INVALID",
  );
});
test("publication respects real notice horizon, holidays and DST ambiguity through the shared slot rules", () => {
  assert.throws(
    () =>
      requirePublicationReadiness(
        { ...business, preferences: { ...prefs, advance: 1, notice: 72 } },
        [service],
        [staff],
        now,
      ),
    (e) => e.code === "RULE_REJECTED",
  );
  const fold = {
    ...business,
    timezone: "Europe/Paris",
    preferences: {
      ...prefs,
      advance: 1,
      weekly: Object.fromEntries(
        Array.from({ length: 7 }, (_, day) => [
          String(day),
          { enabled: day === 0, start: "02:00", end: "03:00" },
        ]),
      ),
    },
  };
  assert.throws(
    () => requirePublicationReadiness(fold, [service], [staff], Date.parse("2026-10-25T00:00:00Z")),
    (e) => e.code === "RULE_REJECTED",
  );
  requirePublicationReadiness(
    {
      ...fold,
      preferences: {
        ...fold.preferences,
        weekly: { ...fold.preferences.weekly, 0: { enabled: true, start: "01:00", end: "04:00" } },
      },
    },
    [service],
    [staff],
    Date.parse("2026-10-25T00:00:00Z"),
  );
});

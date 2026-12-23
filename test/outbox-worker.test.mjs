import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  outboxReference,
  processOutboxBatch,
  scheduleOutboxReference,
  OutboxUnavailable,
} from "../src/server/outbox-worker.ts";
const organizationId = randomUUID(),
  workerId = randomUUID(),
  id = randomUUID(),
  aggregateId = randomUUID(),
  operationId = randomUUID();
const source = (payload = {}) => ({
  id,
  aggregate_id: aggregateId,
  kind: "appointment.created",
  created_at: new Date(),
  payload,
});
const options = { organizationId, workerId, approvedTenants: [organizationId] };
const fail = () => assert.fail("Rejected worker input performed database/provider work");
const processor = {
  ready: true,
  supportsIdempotency: true,
  consumer: "validated-probe",
  eventKinds: ["appointment.created"],
  validate: fail,
  execute: fail,
  reconcile: fail,
};
test("outbox references expose only immutable event identifiers and normalize UUIDs", () => {
  const event = outboxReference(organizationId.toUpperCase(), {
    ...source({ version: 2147483647, operationId: operationId.toUpperCase() }),
    id: id.toUpperCase(),
    aggregate_id: aggregateId.toUpperCase(),
  });
  assert.equal(event.organizationId, organizationId);
  assert.equal(event.outboxId, id);
  assert.equal(event.aggregateId, aggregateId);
  assert.equal(event.operationId, operationId);
  assert.equal(event.version, 2147483647);
  assert.ok(Object.isFrozen(event));
  assert.deepEqual(
    Object.keys(event).sort(),
    [
      "organizationId",
      "outboxId",
      "aggregateId",
      "kind",
      "createdAt",
      "version",
      "operationId",
    ].sort(),
  );
});
test("malformed private payloads and overflowing versions cannot poison or enter a job reference", () => {
  for (const payload of [
    { notes: "PRIVATE APPOINTMENT NOTE" },
    { version: 2147483648 },
    { version: Infinity },
    { version: 0 },
    { version: 1.5 },
    { operationId: "raw capability" },
    [],
    null,
    "untrusted",
  ])
    assert.throws(() => outboxReference(organizationId, source(payload)), OutboxUnavailable);
  assert.throws(() => outboxReference("not-a-tenant", source()), OutboxUnavailable);
  assert.throws(
    () => outboxReference(organizationId, { ...source(), created_at: new Date(NaN) }),
    OutboxUnavailable,
  );
});
test("unconfigured, non-idempotent, unapproved and unbounded workers fail before database access", async () => {
  const pool = { connect: fail };
  for (const override of [
    { ready: false },
    { supportsIdempotency: false },
    { consumer: "../command" },
    { eventKinds: [] },
    { eventKinds: ["same", "same"] },
    { execute: null },
  ])
    await assert.rejects(
      processOutboxBatch(pool, { ...processor, ...override }, options),
      OutboxUnavailable,
    );
  for (const override of [
    { approvedTenants: [] },
    { approvedTenants: [randomUUID()] },
    { batchSize: 5 },
    { concurrency: 0 },
    { timeoutMs: 20001 },
    { workerId: "bad" },
  ])
    await assert.rejects(
      processOutboxBatch(pool, processor, { ...options, ...override }),
      OutboxUnavailable,
    );
});
test("invalid scheduled job dates, excessive lifetime and forged version cannot reach SQL", async () => {
  const connection = { query: fail, release: fail },
    event = outboxReference(organizationId, source()),
    now = Date.now();
  for (const values of [
    { dueAt: now, expiresAt: now },
    { dueAt: NaN, expiresAt: now + 1 },
    { dueAt: now, expiresAt: now + 8 * 86400000 },
  ])
    await assert.rejects(
      scheduleOutboxReference(connection, event, "scheduled-probe", values),
      OutboxUnavailable,
    );
  await assert.rejects(
    scheduleOutboxReference(connection, { ...event, version: 2147483648 }, "scheduled-probe", {
      dueAt: now,
      expiresAt: now + 1,
    }),
    OutboxUnavailable,
  );
});
test("already stopped workers neither claim nor falsely publish a heartbeat", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await processOutboxBatch({ connect: fail }, processor, {
    ...options,
    signal: controller.signal,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.heartbeat, false);
  assert.equal(result.claimed, 0);
  assert.equal(result.completed, 0);
});

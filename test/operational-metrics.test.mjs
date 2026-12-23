import { test } from "node:test";
import assert from "node:assert/strict";
import { OperationalMetrics } from "../src/server/operational-metrics.ts";

test("operational metrics keep bounded, redacted process and booking measurements", () => {
  const metrics = new OperationalMetrics();
  for (const [path, status] of [
    ["/api/public/booking", 201],
    ["/api/public/booking", 409],
    ["/api/public/booking", 429],
    ["/api/public/booking", 503],
    ["/api/platform-admin/jobs?organizationId=secret", 403],
  ]) {
    const start = metrics.start();
    metrics.finish(start, path, status);
  }
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.scope, "this process");
  assert.equal(snapshot.requestCount, 5);
  assert.equal(snapshot.latencySampleCount, 5);
  assert.equal(snapshot.responses.success, 1);
  assert.equal(snapshot.responses.clientError, 3);
  assert.equal(snapshot.responses.serverError, 1);
  assert.deepEqual(snapshot.booking, { success: 1, conflicts: 1, rejected: 1, errors: 1 });
  assert.ok(snapshot.latencyMs.p50 >= 0);
  assert.ok(snapshot.latencyMs.p95 >= snapshot.latencyMs.p50);
  assert.equal(JSON.stringify(snapshot).includes("organizationId"), false);
  for (let index = 0; index < 2050; index++) {
    const start = metrics.start();
    metrics.finish(start, "/api/health/live", 200);
  }
  assert.equal(metrics.snapshot().latencySampleCount, 2048);
});
